import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { createApp, ensureAccessKey } from '../../server/src/app.js';
import { openDb } from '../../server/src/db.js';
import { zipPath } from '../src/zip.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
let server, base, key, dir, db, config;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'codepusher-cli-'));
  config = path.join(dir, 'login.json');
  db = openDb(path.join(dir, 'test.db'));
  key = ensureAccessKey(db);
  server = createServer(createApp({ db, dataDir: path.join(dir, 'data') }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function cli(...args) {
  const env = { ...process.env, CODEPUSHER_CONFIG: config };
  delete env.CODEPUSHER_SERVER;
  delete env.CODEPUSHER_ACCESS_KEY;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], { env });
    return { code: 0, out: stdout };
  } catch (err) {
    return { code: err.code, out: `${err.stdout}${err.stderr}` };
  }
}

function folder(name, files) {
  const root = path.join(dir, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
}

test('zips are byte for byte the same for the same input', () => {
  const root = folder('same', { 'b.txt': 'b', 'a/c.txt': 'c' });
  assert.deepEqual(zipPath(root), zipPath(root));
  assert.deepEqual(Object.keys(unzipSync(zipPath(root))), ['a/c.txt', 'b.txt']);
});

test('the whole release workflow from the command line', async () => {
  assert.match((await cli('app', 'ls')).out, /Not logged in/);
  assert.match((await cli('login', base, '--key', 'cpk_wrong')).out, /invalid access key/);
  assert.match((await cli('login', base, '--key', key)).out, /Logged in/);

  const added = await cli('app', 'add', 'demo');
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /Staging/);
  assert.match(added.out, /Production/);

  const v1 = folder('v1', { 'index.html': '<h1>one</h1>', 'nested/data.json': '{"n":1}' });
  const released = await cli('release', 'demo', v1, '-t', '1.0.0', '-m', 'hello');
  assert.equal(released.code, 0, released.out);
  assert.match(released.out, /Released v1/);
  assert.match((await cli('release', 'demo', v1, '-t', '1.0.0')).out, /already the latest release \(v1\)/);
  assert.match((await cli('release', 'demo', v1)).out, /--target/);

  // What a device would download
  const deployments = await (await fetch(`${base}/v1/apps/demo/deployments`, { headers: { authorization: `Bearer ${key}` } })).json();
  const stagingKey = deployments.find((d) => d.name === 'Staging').key;
  const update = await (await fetch(`${base}/v1/update-check?deploymentKey=${stagingKey}&appVersion=1.0.0&clientId=x`)).json();
  assert.equal(update.description, 'hello');
  const files = unzipSync(new Uint8Array(await (await fetch(update.downloadUrl)).arrayBuffer()));
  assert.equal(Buffer.from(files['index.html']).toString(), '<h1>one</h1>');
  assert.equal(Buffer.from(files['nested/data.json']).toString(), '{"n":1}');

  const v2 = folder('v2', { 'index.html': '<h1>two</h1>' });
  assert.match((await cli('release', 'demo', v2, '-t', '^1.0.0', '-r', '20')).out, /Released v2 \(\^1\.0\.0, 20% rollout\)/);
  const patched = await cli('patch', 'demo', 'Staging', '-r', '100', '--mandatory');
  assert.equal(patched.code, 0, patched.out);
  const history = await cli('deployment', 'history', 'demo', 'Staging');
  assert.match(history.out, /v2\s+\^1\.0\.0\s+100%\s+yes/);

  assert.match((await cli('promote', 'demo', 'Staging', 'Production')).out, /Promoted to Production as v1 \(promoted from Staging v2\)/);
  assert.match((await cli('rollback', 'demo', 'Staging')).out, /v3 is a copy of v1/);
  assert.match((await cli('deployment', 'ls', 'demo')).out, /Staging\s+\S+\s+v3/);

  const single = path.join(dir, 'main.jsbundle');
  writeFileSync(single, 'console.log(1)');
  assert.match((await cli('release', 'demo', single, '-t', '1.0.0', '-d', 'Production')).out, /Released v2/);

  const newKey = await cli('key', 'add', 'ci');
  assert.match(newKey.out, /cpk_/);
  assert.match((await cli('key', 'ls')).out, /ci/);
  assert.match((await cli('key', 'rm', 'ci')).out, /Deleted key ci/);
  assert.match((await cli('app', 'nope')).out, /Unknown command/);

  assert.match((await cli('logout')).out, /Logged out/);
  assert.equal(existsSync(config), false);
});
