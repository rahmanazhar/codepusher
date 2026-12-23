import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';

// fflate writes zip timestamps from local time, so a date built from local
// parts comes out the same in every timezone.
const FIXED_MTIME = new Date(2000, 0, 1);

// Same input, same bytes: entries are sorted and timestamps fixed, so
// releasing unchanged content twice produces the same package hash.
export function zipPath(target) {
  const files = [];
  if (statSync(target).isDirectory()) {
    for (const rel of readdirSync(target, { recursive: true })) {
      const full = path.join(target, rel);
      if (statSync(full).isFile()) files.push([rel.split(path.sep).join('/'), full]);
    }
  } else {
    files.push([path.basename(target), target]);
  }
  if (files.length === 0) throw new Error(`${target} has no files in it`);

  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const entries = Object.fromEntries(files.map(([name, full]) => [name, [readFileSync(full), { mtime: FIXED_MTIME }]]));
  return Buffer.from(zipSync(entries, { level: 9 }));
}
