import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/client.js';

function fakeNative(update) {
  const calls = [];
  const native = {
    notifyAppReady: async () => calls.push('notifyAppReady'),
    checkForUpdate: async () => (calls.push('checkForUpdate'), update),
    download: async (u) => calls.push(`download ${u.label}`),
    restart: () => calls.push('restart'),
  };
  return { calls, client: createClient(() => native) };
}

test('sync confirms the bundle and stops when there is nothing new', async () => {
  const { calls, client } = fakeNative(null);
  assert.equal(await client.sync(), 'upToDate');
  assert.deepEqual(calls, ['notifyAppReady', 'checkForUpdate']);
});

test('sync waits for the next launch for normal updates', async () => {
  const { calls, client } = fakeNative({ label: 'v2', mandatory: false });
  assert.equal(await client.sync(), 'installed');
  assert.deepEqual(calls, ['notifyAppReady', 'checkForUpdate', 'download v2']);
});

test('sync restarts right away for mandatory updates unless told otherwise', async () => {
  const mandatory = { label: 'v3', mandatory: true };
  const first = fakeNative(mandatory);
  await first.client.sync();
  assert.equal(first.calls.at(-1), 'restart');

  const second = fakeNative(mandatory);
  await second.client.sync({ mandatoryInstallMode: 'nextLaunch' });
  assert.equal(second.calls.at(-1), 'download v3');

  const third = fakeNative({ label: 'v4', mandatory: false });
  await third.client.sync({ installMode: 'immediate' });
  assert.equal(third.calls.at(-1), 'restart');
});
