import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { inRollout, pickUpdate } from '../src/update-check.js';

const rel = (label, hash, extra = {}) => ({
  label,
  package_hash: hash,
  app_version: '1.0.0',
  disabled: 0,
  mandatory: 0,
  rollout: 100,
  ...extra,
});
const device = (packageHash = null, appVersion = '1.0.0', clientId = 'device-1') => ({ appVersion, packageHash, clientId });

test('no releases means no update', () => {
  assert.deepEqual(pickUpdate([], device()), { updateAvailable: false, runBinaryVersion: false });
});

test('a fresh install gets the newest release', () => {
  const r = pickUpdate([rel('v1', 'A'), rel('v2', 'B')], device());
  assert.equal(r.release.label, 'v2');
  assert.equal(r.mandatory, false);
});

test('a device already on the newest release gets nothing', () => {
  assert.deepEqual(pickUpdate([rel('v1', 'A'), rel('v2', 'B')], device('B')), { updateAvailable: false });
});

test('releases only reach the binary versions they target', () => {
  const releases = [rel('v1', 'A', { app_version: '1.0.0' }), rel('v2', 'B', { app_version: '2.0.0' })];
  assert.equal(pickUpdate(releases, device(null, '1.0.0')).release.label, 'v1');
  assert.equal(pickUpdate(releases, device(null, '2.0.0')).release.label, 'v2');
  assert.deepEqual(pickUpdate(releases, device(null, '3.0.0')), { updateAvailable: false, runBinaryVersion: false });
});

test('semver ranges work as targets', () => {
  const releases = [rel('v1', 'A', { app_version: '^1.2.0' })];
  assert.equal(pickUpdate(releases, device(null, '1.4.1')).release.label, 'v1');
  assert.equal(pickUpdate(releases, device(null, '1.1.9')).updateAvailable, false);
});

test('a device running an update with nothing left to apply goes back to its binary', () => {
  const releases = [rel('v1', 'A', { disabled: 1 })];
  assert.deepEqual(pickUpdate(releases, device('A')), { updateAvailable: false, runBinaryVersion: true });
});

test('disabling the newest release moves devices back to the one before it', () => {
  const r = pickUpdate([rel('v1', 'A'), rel('v2', 'B', { disabled: 1 })], device('B'));
  assert.equal(r.release.label, 'v1');
});

test('an update is mandatory when any skipped release is mandatory', () => {
  const releases = [rel('v1', 'A'), rel('v2', 'B', { mandatory: 1 }), rel('v3', 'C')];
  assert.equal(pickUpdate(releases, device('A')).mandatory, true);
  assert.equal(pickUpdate(releases, device('B')).mandatory, false);
  assert.equal(pickUpdate(releases, device()).mandatory, true);
});

test('a rollback release with old content still counts as new for devices on the bad one', () => {
  const releases = [rel('v1', 'A'), rel('v2', 'B', { disabled: 1 }), rel('v3', 'A', { mandatory: 1 })];
  const r = pickUpdate(releases, device('B'));
  assert.equal(r.release.label, 'v3');
  assert.equal(r.mandatory, true);
  assert.deepEqual(pickUpdate(releases, device('A')), { updateAvailable: false });
});

test('devices outside a partial rollout get the previous release', () => {
  const ids = Array.from({ length: 200 }, (_, i) => `device-${i}`);
  const inside = ids.find((id) => inRollout(id, 'v2', 50));
  const outside = ids.find((id) => !inRollout(id, 'v2', 50));
  const releases = [rel('v1', 'A'), rel('v2', 'B', { rollout: 50 })];

  assert.equal(pickUpdate(releases, device(null, '1.0.0', inside)).release.label, 'v2');
  assert.equal(pickUpdate(releases, device(null, '1.0.0', outside)).release.label, 'v1');
  assert.deepEqual(pickUpdate(releases, device('A', '1.0.0', outside)), { updateAvailable: false });
  // If the only release is partial, devices outside it see no update at all.
  assert.deepEqual(pickUpdate([rel('v2', 'B', { rollout: 50 })], device(null, '1.0.0', outside)), {
    updateAvailable: false,
    runBinaryVersion: false,
  });
});

test('rollout buckets are stable and roughly match the percentage', () => {
  const ids = Array.from({ length: 10_000 }, () => randomUUID());
  const share = ids.filter((id) => inRollout(id, 'v7', 30)).length / ids.length;
  assert.ok(share > 0.27 && share < 0.33, `got ${share}`);
  for (const id of ids.slice(0, 100)) assert.equal(inRollout(id, 'v7', 30), inRollout(id, 'v7', 30));
  // Every device inside 30% is still inside at 60%.
  assert.ok(ids.every((id) => !inRollout(id, 'v7', 30) || inRollout(id, 'v7', 60)));
});

test('a device without an id never joins a partial rollout', () => {
  assert.equal(inRollout(null, 'v1', 99), false);
  assert.equal(inRollout(null, 'v1', 100), true);
});
