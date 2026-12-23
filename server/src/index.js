import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createApp, ensureAccessKey } from './app.js';
import { openDb } from './db.js';

const dataDir = path.resolve(process.env.CODEPUSHER_DATA_DIR ?? 'data');
const port = Number(process.env.PORT ?? 3000);
mkdirSync(dataDir, { recursive: true });

const db = openDb(path.join(dataDir, 'codepusher.db'));
const firstKey = ensureAccessKey(db, process.env.CODEPUSHER_ACCESS_KEY);
if (firstKey) {
  console.log(`Created the first access key. Copy it now, because it won't be shown again:\n\n  ${firstKey}\n`);
}

const server = createServer(
  createApp({
    db,
    dataDir,
    publicUrl: process.env.CODEPUSHER_PUBLIC_URL,
    maxUploadBytes: Number(process.env.CODEPUSHER_MAX_UPLOAD_MB ?? 200) * 2 ** 20,
  }),
);
server.listen(port, () => console.log(`codepusher server listening on port ${port}`));

// Docker sends SIGTERM on stop. Node ignores it by default when it runs as PID 1.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => {
    db.close();
    process.exit(0);
  }));
}
