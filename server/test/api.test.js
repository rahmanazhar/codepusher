import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp, ensureAccessKey } from '../src/app.js';
import { openDb } from '../src/db.js';

let server, base, key, dir, db;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codepusher-test-'));
  db = openDb(path.join(dir, 'test.db'));
  key = ensureAccessKey(db);
  server = createServer(createApp({ db, dataDir: dir, maxUploadBytes: 64 * 1024 }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method, url, body, { auth = key } = {}) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(url.startsWith('http') ? url : base + url, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(body && !raw ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ? body : body && JSON.stringify(body),
  });
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: data };
}

// The server only checks the zip signature, so a signature plus some bytes is enough here.
const zip = (text) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(text)]);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const check = (deploymentKey, params = {}) =>
  call('GET', `/v1/update-check?${new URLSearchParams({ deploymentKey, appVersion: '1.0.0', clientId: 'd1', ...params })}`, null, { auth: null });
const release = (dep, body, params = {}) =>
  call('POST', `/v1/apps/demo/deployments/${dep}/releases?${new URLSearchParams({ appVersion: '1.0.0', ...params })}`, body);

test('management routes need a valid access key', async () => {
  assert.equal((await call('GET', '/v1/apps', null, { auth: null })).status, 401);
  assert.equal((await call('GET', '/v1/apps', null, { auth: 'cpk_wrong' })).status, 401);
  assert.equal((await call('GET', '/v1/apps')).status, 200);
  assert.equal((await call('GET', '/health', null, { auth: null })).status, 200);
});

test('release, check, download, report, promote, roll back, delete', async () => {
  const created = await call('POST', '/v1/apps', { name: 'demo' });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.deployments.map((d) => d.name), ['Staging', 'Production']);
  const [staging, production] = created.body.deployments.map((d) => d.key);
  assert.equal((await call('POST', '/v1/apps', { name: 'demo' })).status, 409);
  assert.equal((await call('POST', '/v1/apps', { name: 'bad name!' })).status, 400);

  // First release
  const one = zip('first');
  const v1 = await release('Staging', one, { description: 'First', mandatory: 'true' });
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.equal(v1.body.label, 'v1');
  assert.equal(v1.body.packageHash, sha256(one));
  assert.equal(v1.body.mandatory, true);
  assert.equal((await release('Staging', one)).status, 409);
  assert.equal((await release('Staging', Buffer.from('not a zip'))).status, 400);
  assert.equal((await release('Staging', zip('x'), { appVersion: 'nope' })).status, 400);
  assert.equal((await release('Staging', zip('x'.repeat(70 * 1024)))).status, 413);

  // A device on the binary sees it. "1.0" is coerced to 1.0.0.
  const update = await check(staging, { appVersion: '1.0' });
  assert.equal(update.status, 200);
  assert.equal(update.body.updateAvailable, true);
  assert.equal(update.body.label, 'v1');
  assert.equal(update.body.mandatory, true);
  assert.equal(update.body.description, 'First');

  const download = await call('GET', update.body.downloadUrl, null, { auth: null });
  assert.equal(download.status, 200);
  assert.equal(sha256(download.body), update.body.packageHash);

  for (const status of ['downloaded', 'installed', 'installed']) {
    const r = await call('POST', '/v1/report', { deploymentKey: staging, label: 'v1', status }, { auth: null });
    assert.equal(r.status, 204);
  }
  assert.equal((await call('POST', '/v1/report', { deploymentKey: staging, label: 'v1', status: 'constructor' }, { auth: null })).status, 400);
  const historyAfterReports = await call('GET', '/v1/apps/demo/deployments/Staging/releases');
  assert.deepEqual(historyAfterReports.body[0].metrics, { downloads: 1, installs: 2, failures: 0 });

  assert.deepEqual((await check(staging, { packageHash: sha256(one) })).body, { updateAvailable: false });
  assert.equal((await check('wrong-key')).status, 404);
  assert.equal((await check(staging, { appVersion: 'banana' })).status, 400);

  // Partial rollout blocks new releases until it finishes
  const two = zip('second');
  assert.equal((await release('Staging', two, { rollout: '50' })).body.rollout, 50);
  assert.equal((await release('Staging', zip('third'))).status, 409);
  assert.equal((await call('PATCH', '/v1/apps/demo/deployments/Staging/releases/latest', { rollout: 30 })).status, 409);
  assert.equal((await call('PATCH', '/v1/apps/demo/deployments/Staging/releases/latest', { mandatory: 'yes' })).status, 400);
  const patched = await call('PATCH', '/v1/apps/demo/deployments/Staging/releases/v2', { rollout: 100, description: 'Second' });
  assert.equal(patched.body.rollout, 100);
  assert.equal(patched.body.description, 'Second');

  // Promote copies the package to another deployment
  const promoted = await call('POST', '/v1/apps/demo/deployments/Staging/promote', { to: 'Production' });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.label, 'v1');
  assert.equal(promoted.body.packageHash, sha256(two));
  assert.equal(promoted.body.source, 'promoted from Staging v2');
  assert.equal((await call('POST', '/v1/apps/demo/deployments/Staging/promote', { to: 'Production' })).status, 409);
  assert.equal((await check(production)).body.label, 'v1');

  // Rollback disables v2 and re-releases v1's package as v3
  const rolled = await call('POST', '/v1/apps/demo/deployments/Staging/rollback', {});
  assert.equal(rolled.status, 200);
  assert.equal(rolled.body.label, 'v3');
  assert.equal(rolled.body.packageHash, sha256(one));
  assert.equal(rolled.body.source, 'rollback to v1');
  const history = (await call('GET', '/v1/apps/demo/deployments/Staging/releases')).body;
  assert.deepEqual(history.map((r) => [r.label, r.disabled]), [['v1', false], ['v2', true], ['v3', false]]);
  const back = await check(staging, { packageHash: sha256(two) });
  assert.equal(back.body.label, 'v3');
  assert.equal(back.body.packageHash, sha256(one));

  // Deleting the app removes packages nothing else uses
  assert.equal((await call('DELETE', '/v1/apps/demo')).status, 204);
  assert.equal((await call('GET', update.body.downloadUrl, null, { auth: null })).status, 404);
  assert.equal((await call('GET', '/v1/apps/demo/deployments')).status, 404);
});

test('access keys can be added and removed, but not the last one', async () => {
  const created = await call('POST', '/v1/access-keys', { name: 'ci' });
  assert.equal(created.status, 200);
  assert.match(created.body.key, /^cpk_/);
  assert.equal((await call('GET', '/v1/apps', null, { auth: created.body.key })).status, 200);
  assert.deepEqual((await call('GET', '/v1/access-keys')).body.map((k) => k.name).sort(), ['admin', 'ci']);
  assert.equal((await call('DELETE', '/v1/access-keys/ci')).status, 204);
  assert.equal((await call('GET', '/v1/apps', null, { auth: created.body.key })).status, 401);
  assert.equal((await call('DELETE', '/v1/access-keys/admin')).status, 409);
});
