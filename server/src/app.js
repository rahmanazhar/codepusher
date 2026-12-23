import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import semver from 'semver';
import { pickUpdate } from './update-check.js';

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const COUNTERS = { downloaded: 'downloads', installed: 'installs', failed: 'failures' };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new HttpError(status, message);
}

const hashKey = (key) => createHash('sha256').update(key).digest('hex');
const newSecret = () => randomBytes(24).toString('base64url');

// Creates the first access key when the database has none. Returns the key
// only when it was generated here, so the caller can print it once.
export function ensureAccessKey(db, presetKey) {
  if (db.prepare('SELECT 1 FROM access_keys LIMIT 1').get()) return null;
  const key = presetKey || `cpk_${newSecret()}`;
  db.prepare('INSERT INTO access_keys (name, key_hash) VALUES (?, ?)').run('admin', hashKey(key));
  return presetKey ? null : key;
}

function validName(value, what) {
  if (typeof value !== 'string' || !NAME.test(value)) {
    fail(400, `${what} must be 1 to 64 letters, digits, dots, dashes or underscores`);
  }
  return value;
}

function validRange(value) {
  if (typeof value !== 'string' || !semver.validRange(value)) {
    fail(400, 'Target version must be a semver version or range, like 1.2.3 or ^1.2.0');
  }
  return value;
}

function validRollout(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) fail(400, 'Rollout must be a whole number from 1 to 100');
  return n;
}

function validBool(value, what) {
  if (typeof value !== 'boolean') fail(400, `${what} must be true or false`);
  return value;
}

function releaseView(r) {
  return {
    label: r.label,
    appVersion: r.app_version,
    packageHash: r.package_hash,
    size: r.size,
    description: r.description,
    mandatory: Boolean(r.mandatory),
    disabled: Boolean(r.disabled),
    rollout: r.rollout,
    source: r.source,
    createdAt: r.created_at,
    metrics: { downloads: r.downloads, installs: r.installs, failures: r.failures },
  };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) fail(413, 'Request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body && typeof body === 'object' ? body : fail(400, 'Request body must be a JSON object');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    fail(400, 'Request body must be valid JSON');
  }
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

export function createApp({ db, dataDir, publicUrl, maxUploadBytes = 200 * 2 ** 20 }) {
  const blobDir = path.join(dataDir, 'blobs');
  const tmpDir = path.join(dataDir, 'tmp');
  mkdirSync(blobDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  const blobPath = (hash) => path.join(blobDir, `${hash}.zip`);
  const baseUrl = (req) => (publicUrl ?? `http://${req.headers.host}`).replace(/\/+$/, '');

  const getApp = (name) =>
    db.prepare('SELECT * FROM apps WHERE name = ?').get(name) ?? fail(404, `App "${name}" not found`);
  const getDeployment = (app, name) =>
    db.prepare('SELECT * FROM deployments WHERE app_id = ? AND name = ?').get(app.id, name) ??
    fail(404, `Deployment "${name}" not found in app "${app.name}"`);
  const history = (deploymentId) =>
    db.prepare('SELECT * FROM releases WHERE deployment_id = ? ORDER BY id').all(deploymentId);

  function findRelease(deployment, label) {
    const rows = history(deployment.id);
    const release = label === 'latest' ? rows.at(-1) : rows.find((r) => r.label === label);
    return release ?? fail(404, label === 'latest' ? `"${deployment.name}" has no releases` : `Release ${label} not found`);
  }

  function createDeployment(appId, name) {
    db.prepare('INSERT INTO deployments (app_id, name, key) VALUES (?, ?, ?)').run(appId, name, newSecret());
  }

  function listDeployments(app) {
    return db.prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY id').all(app.id).map((d) => {
      const latest = history(d.id).at(-1);
      return { name: d.name, key: d.key, latestRelease: latest ? releaseView(latest) : null };
    });
  }

  // Shared by upload, promote and rollback. Everything from here to the insert
  // is synchronous, so two releases to the same deployment can't race for a label.
  function checkCanRelease(deployment, packageHash, { duringRollout = false } = {}) {
    const latest = history(deployment.id).at(-1);
    if (!latest) return;
    if (latest.package_hash === packageHash) fail(409, `This package is already the latest release (${latest.label})`);
    if (!duringRollout && !latest.disabled && latest.rollout < 100) {
      fail(409, `${latest.label} is at ${latest.rollout}% rollout. Raise it to 100 or disable it first.`);
    }
  }

  function insertRelease(deployment, r) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM releases WHERE deployment_id = ?').get(deployment.id);
    const label = `v${n + 1}`;
    db.prepare(
      `INSERT INTO releases (deployment_id, label, app_version, package_hash, size, description, mandatory, rollout, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(deployment.id, label, r.appVersion, r.packageHash, r.size, r.description, r.mandatory ? 1 : 0, r.rollout, r.source);
    return releaseView(findRelease(deployment, label));
  }

  // Blobs are shared by every release with the same hash, so only delete the
  // ones nothing points at any more.
  async function pruneBlobs(hashes) {
    for (const hash of hashes) {
      if (!db.prepare('SELECT 1 FROM releases WHERE package_hash = ? LIMIT 1').get(hash)) {
        await rm(blobPath(hash), { force: true });
      }
    }
  }

  async function receivePackage(req) {
    if (Number(req.headers['content-length']) > maxUploadBytes) {
      fail(413, `Package is larger than the ${maxUploadBytes} byte limit`);
    }
    const tmp = path.join(tmpDir, newSecret());
    const hash = createHash('sha256');
    let size = 0;
    let head;
    try {
      await pipeline(
        req,
        async function* (source) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > maxUploadBytes) fail(413, `Package is larger than the ${maxUploadBytes} byte limit`);
            head ??= chunk;
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(tmp),
      );
      if (!head || !head.subarray(0, 4).equals(ZIP_MAGIC)) fail(400, 'Package must be a zip file');
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    return { tmp, size, packageHash: hash.digest('hex') };
  }

  const routes = [];
  function route(method, pattern, handler, { auth = true } = {}) {
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`);
    routes.push({ method, re, handler, auth });
  }

  route('GET', '/health', () => ({ ok: true }), { auth: false });

  // Device-facing routes. The deployment key is the only credential a device has.

  route('GET', '/v1/update-check', ({ req, query }) => {
    const deployment =
      db.prepare('SELECT * FROM deployments WHERE key = ?').get(query.get('deploymentKey') ?? '') ??
      fail(404, 'Unknown deployment key');
    const raw = query.get('appVersion');
    // iOS apps often report "1.0", which isn't valid semver, so coerce it to 1.0.0.
    const appVersion = semver.valid(raw) ?? semver.valid(semver.coerce(raw));
    if (!appVersion) fail(400, 'appVersion must be a version number like 1.2.3');

    const result = pickUpdate(history(deployment.id), {
      appVersion,
      packageHash: query.get('packageHash') || null,
      clientId: query.get('clientId'),
    });
    if (!result.updateAvailable) return result;
    const r = result.release;
    return {
      updateAvailable: true,
      label: r.label,
      packageHash: r.package_hash,
      size: r.size,
      description: r.description,
      mandatory: result.mandatory,
      downloadUrl: `${baseUrl(req)}/v1/packages/${r.package_hash}`,
    };
  }, { auth: false });

  route('GET', '/v1/packages/:hash', async ({ res, params }) => {
    if (!/^[a-f0-9]{64}$/.test(params.hash)) fail(404, 'Package not found');
    const file = blobPath(params.hash);
    const { size } = await stat(file).catch(() => fail(404, 'Package not found'));
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': size,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    await pipeline(createReadStream(file), res);
  }, { auth: false });

  route('POST', '/v1/report', async ({ req }) => {
    const { deploymentKey, label, status } = await readJson(req);
    if (!Object.hasOwn(COUNTERS, status)) fail(400, 'status must be downloaded, installed or failed');
    const column = COUNTERS[status];
    db.prepare(
      `UPDATE releases SET ${column} = ${column} + 1
       WHERE label = ? AND deployment_id = (SELECT id FROM deployments WHERE key = ?)`,
    ).run(String(label), String(deploymentKey));
    return null;
  }, { auth: false });

  // Management routes. These need an access key.

  route('GET', '/v1/access-keys', () =>
    db.prepare('SELECT name, created_at AS createdAt FROM access_keys ORDER BY created_at, name').all());

  route('POST', '/v1/access-keys', async ({ req }) => {
    const name = validName((await readJson(req)).name, 'Key name');
    if (db.prepare('SELECT 1 FROM access_keys WHERE name = ?').get(name)) fail(409, `Key "${name}" already exists`);
    const key = `cpk_${newSecret()}`;
    db.prepare('INSERT INTO access_keys (name, key_hash) VALUES (?, ?)').run(name, hashKey(key));
    return { name, key };
  });

  route('DELETE', '/v1/access-keys/:name', ({ params }) => {
    if (!db.prepare('SELECT 1 FROM access_keys WHERE name = ?').get(params.name)) fail(404, `Key "${params.name}" not found`);
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM access_keys').get();
    if (n === 1) fail(409, 'You can\'t delete the last access key');
    db.prepare('DELETE FROM access_keys WHERE name = ?').run(params.name);
    return null;
  });

  route('GET', '/v1/apps', () => db.prepare('SELECT name, created_at AS createdAt FROM apps ORDER BY name').all());

  route('POST', '/v1/apps', async ({ req }) => {
    const name = validName((await readJson(req)).name, 'App name');
    if (db.prepare('SELECT 1 FROM apps WHERE name = ?').get(name)) fail(409, `App "${name}" already exists`);
    const { lastInsertRowid } = db.prepare('INSERT INTO apps (name) VALUES (?)').run(name);
    createDeployment(lastInsertRowid, 'Staging');
    createDeployment(lastInsertRowid, 'Production');
    return { name, deployments: listDeployments(getApp(name)) };
  });

  route('DELETE', '/v1/apps/:app', async ({ params }) => {
    const app = getApp(params.app);
    const hashes = db.prepare(
      'SELECT DISTINCT package_hash AS h FROM releases JOIN deployments d ON d.id = deployment_id WHERE d.app_id = ?',
    ).all(app.id).map((r) => r.h);
    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);
    await pruneBlobs(hashes);
    return null;
  });

  route('GET', '/v1/apps/:app/deployments', ({ params }) => listDeployments(getApp(params.app)));

  route('POST', '/v1/apps/:app/deployments', async ({ req, params }) => {
    const app = getApp(params.app);
    const name = validName((await readJson(req)).name, 'Deployment name');
    if (db.prepare('SELECT 1 FROM deployments WHERE app_id = ? AND name = ?').get(app.id, name)) {
      fail(409, `Deployment "${name}" already exists`);
    }
    createDeployment(app.id, name);
    return listDeployments(app).find((d) => d.name === name);
  });

  route('DELETE', '/v1/apps/:app/deployments/:deployment', async ({ params }) => {
    const deployment = getDeployment(getApp(params.app), params.deployment);
    const hashes = [...new Set(history(deployment.id).map((r) => r.package_hash))];
    db.prepare('DELETE FROM deployments WHERE id = ?').run(deployment.id);
    await pruneBlobs(hashes);
    return null;
  });

  route('GET', '/v1/apps/:app/deployments/:deployment/releases', ({ params }) => {
    const deployment = getDeployment(getApp(params.app), params.deployment);
    return history(deployment.id).map(releaseView);
  });

  route('POST', '/v1/apps/:app/deployments/:deployment/releases', async ({ req, params, query }) => {
    const deployment = getDeployment(getApp(params.app), params.deployment);
    const appVersion = validRange(query.get('appVersion'));
    const rollout = validRollout(query.get('rollout') ?? 100);
    const { tmp, size, packageHash } = await receivePackage(req);
    try {
      checkCanRelease(deployment, packageHash);
      if (!existsSync(blobPath(packageHash))) renameSync(tmp, blobPath(packageHash));
      return insertRelease(deployment, {
        appVersion,
        packageHash,
        size,
        rollout,
        description: query.get('description') ?? '',
        mandatory: query.get('mandatory') === 'true',
        source: 'upload',
      });
    } finally {
      await rm(tmp, { force: true });
    }
  });

  route('PATCH', '/v1/apps/:app/deployments/:deployment/releases/:label', async ({ req, params }) => {
    const deployment = getDeployment(getApp(params.app), params.deployment);
    const release = findRelease(deployment, params.label);
    const body = await readJson(req);
    const changes = {};
    if (body.description !== undefined) changes.description = String(body.description);
    if (body.mandatory !== undefined) changes.mandatory = validBool(body.mandatory, 'mandatory') ? 1 : 0;
    if (body.disabled !== undefined) changes.disabled = validBool(body.disabled, 'disabled') ? 1 : 0;
    if (body.appVersion !== undefined) changes.app_version = validRange(body.appVersion);
    if (body.rollout !== undefined) {
      changes.rollout = validRollout(body.rollout);
      // Lowering it would pull the update back from devices that already have it.
      if (changes.rollout < release.rollout) fail(409, `Rollout can only go up (it is ${release.rollout}% now)`);
    }
    const columns = Object.keys(changes);
    if (columns.length === 0) fail(400, 'Nothing to change');
    db.prepare(`UPDATE releases SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...Object.values(changes), release.id);
    return releaseView(findRelease(deployment, release.label));
  });

  route('POST', '/v1/apps/:app/deployments/:deployment/promote', async ({ req, params }) => {
    const app = getApp(params.app);
    const from = getDeployment(app, params.deployment);
    const body = await readJson(req);
    const to = getDeployment(app, String(body.to ?? ''));
    if (to.id === from.id) fail(400, 'Pick a different deployment to promote to');
    const source = findRelease(from, body.label ?? 'latest');
    if (source.disabled) fail(409, `${source.label} is disabled, so it can't be promoted`);
    checkCanRelease(to, source.package_hash);
    return insertRelease(to, {
      appVersion: body.appVersion === undefined ? source.app_version : validRange(body.appVersion),
      packageHash: source.package_hash,
      size: source.size,
      rollout: validRollout(body.rollout ?? 100),
      description: body.description === undefined ? source.description : String(body.description),
      mandatory: body.mandatory === undefined ? Boolean(source.mandatory) : validBool(body.mandatory, 'mandatory'),
      source: `promoted from ${from.name} ${source.label}`,
    });
  });

  // Disables the latest release and re-releases an older one on top of it.
  // Disabling matters when the bad release targeted a different binary version
  // than the one being restored: those devices go back to their built-in code.
  route('POST', '/v1/apps/:app/deployments/:deployment/rollback', async ({ req, params }) => {
    const deployment = getDeployment(getApp(params.app), params.deployment);
    const body = await readJson(req);
    const rows = history(deployment.id);
    const latest = rows.at(-1) ?? fail(409, `"${deployment.name}" has no releases`);
    const target = body.label === undefined
      ? rows.at(-2) ?? fail(409, `${latest.label} is the only release, so there is nothing to roll back to`)
      : rows.find((r) => r.label === body.label) ?? fail(404, `Release ${body.label} not found`);
    if (target.package_hash === latest.package_hash) fail(409, `${target.label} has the same package as ${latest.label}`);
    checkCanRelease(deployment, target.package_hash, { duringRollout: true });
    db.prepare('UPDATE releases SET disabled = 1 WHERE id = ?').run(latest.id);
    return insertRelease(deployment, {
      appVersion: target.app_version,
      packageHash: target.package_hash,
      size: target.size,
      rollout: 100,
      description: target.description,
      mandatory: Boolean(target.mandatory),
      source: `rollback to ${target.label}`,
    });
  });

  return async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      let match;
      const found = routes.find((r) => r.method === req.method && (match = r.re.exec(url.pathname)));
      if (!found) fail(404, 'Not found');
      if (found.auth) {
        const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
        if (!key || !db.prepare('SELECT 1 FROM access_keys WHERE key_hash = ?').get(hashKey(key))) {
          fail(401, 'Missing or invalid access key');
        }
      }
      const params = {};
      for (const [k, v] of Object.entries(match.groups ?? {})) {
        try {
          params[k] = decodeURIComponent(v);
        } catch {
          fail(400, 'Malformed URL');
        }
      }
      const result = await found.handler({ req, res, params, query: url.searchParams });
      if (result === undefined) return;
      if (result === null) res.writeHead(204).end();
      else send(res, 200, result);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) return res.destroy();
      send(res, status, { error: status === 500 ? 'Internal server error' : err.message });
    }
  };
}
