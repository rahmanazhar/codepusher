import { createHash } from 'node:crypto';
import semver from 'semver';

// A device lands in the same bucket for a given release every time it checks,
// so raising the rollout only ever adds devices.
export function inRollout(clientId, label, rollout) {
  if (rollout >= 100) return true;
  if (!clientId) return false;
  const digest = createHash('sha256').update(`${clientId}:${label}`).digest('hex');
  return parseInt(digest.slice(0, 8), 16) % 100 < rollout;
}

// `releases` is the deployment history, oldest first. Only the newest release
// can be partway through a rollout, because the server refuses new releases
// until a rollout finishes.
export function pickUpdate(releases, { appVersion, packageHash, clientId }) {
  const eligible = releases.filter((r) => !r.disabled && semver.satisfies(appVersion, r.app_version));

  let target = eligible.at(-1);
  if (target && target.package_hash !== packageHash && !inRollout(clientId, target.label, target.rollout)) {
    target = eligible.at(-2);
  }

  // Nothing applies to this binary. A device running an update should drop it
  // and go back to the code it shipped with.
  if (!target) return { updateAvailable: false, runBinaryVersion: Boolean(packageHash) };
  if (target.package_hash === packageHash) return { updateAvailable: false };

  // The update is mandatory if any release the device skips over is mandatory.
  const from = eligible.findLastIndex((r) => r.package_hash === packageHash);
  const to = eligible.indexOf(target);
  const mandatory = eligible.slice(from + 1, to + 1).some((r) => r.mandatory);
  return { updateAvailable: true, release: target, mandatory };
}
