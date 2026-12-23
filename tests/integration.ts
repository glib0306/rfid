// Integration test harness: seeds a separate test database, starts the server on a test port,
// runs integration.cases.ts against it and stops the server. Never touches the main database.
//   npm test               (unit + integration)
//   npm run test:integration
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './lib/t.js';
import { choosePort, waitForServer } from './lib/server.js';

// Compiled to tests/dist/tests/integration.js, three levels below the repository root.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TEST_DB = process.env.TEST_DB_NAME || 'smartcampus_rfid_test';
if (TEST_DB === (process.env.DB_NAME || 'smartcampus_rfid')) {
  console.error(`Refusing to run: TEST_DB_NAME (${TEST_DB}) is the main database.`);
  process.exit(2);
}

function node(args: string[], env: NodeJS.ProcessEnv, opts: { quiet?: boolean } = {}): ChildProcess {
  return spawn(process.execPath, ['-r', 'dotenv/config', ...args], { cwd: ROOT, env, stdio: opts.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
}

async function main() {
  const PORT = await choosePort();
  // integration.cases.js (and lib/http.js) are imported below, after this is set.
  process.env.TEST_API = `http://127.0.0.1:${PORT}`;
  const env = {
    ...process.env, DB_NAME: TEST_DB, API_PORT: String(PORT),
    BACKUP_DIR: path.join(process.env.BACKUP_DIR || path.join(ROOT, 'backups'), 'test'),
  };

  console.log(`Seeding ${TEST_DB} (300 students, 14 days of history) ...`);
  const seed = node(['server/dist/seed.js', '--reset', '--students', '300', '--history-days', '14'], env, { quiet: true });
  let seedErr = '';
  seed.stderr!.on('data', (d) => { seedErr += d; });
  const code = await new Promise<number>((r) => seed.on('close', (c) => r(c ?? 1)));
  if (code !== 0) throw new Error(`Seed failed: ${seedErr.slice(-800)}`);

  const server = node(['server/dist/index.js'], env, { quiet: true });
  let log = '';
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  try {
    await waitForServer(server, PORT, () => log);
    await import('./integration.cases.js');
    const failed = await run(`Integration tests (${TEST_DB} on port ${PORT})`);
    if (failed && process.env.TEST_SHOW_LOG) console.log(log.slice(-4000));
    return failed;
  } finally {
    server.kill();
  }
}

main().then((f) => process.exit(f ? 1 : 0)).catch((e) => { console.error(e); process.exit(1); });
