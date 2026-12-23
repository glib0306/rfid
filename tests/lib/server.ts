// Port selection and start-up checks for the test server, shared by the integration and load tests.
import http from 'node:http';
import net from 'node:net';
import type { ChildProcess } from 'node:child_process';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True if anything at all accepts connections on the port (not only our own API). */
export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * The port for the test server. TEST_PORT, if set, must be free. Otherwise 4322 is used,
 * or a free port from the operating system when another program already holds 4322.
 */
export async function choosePort(): Promise<number> {
  const wanted = process.env.TEST_PORT;
  if (wanted) {
    if (await portInUse(Number(wanted))) throw new Error(`TEST_PORT ${wanted} is already in use by another program`);
    return Number(wanted);
  }
  if (!(await portInUse(4322))) return 4322;
  const port = await freePort();
  console.log(`Port 4322 is in use by another program; using free port ${port} for the test server.`);
  return port;
}

/** True only when our API answers its health check with status "ok". */
export function healthy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    http.get(`http://127.0.0.1:${port}/api/v1/health`, (r) => {
      let s = '';
      r.on('data', (d) => { s += d; });
      r.on('end', () => {
        try { resolve(r.statusCode === 200 && JSON.parse(s).status === 'ok'); } catch { resolve(false); }
      });
    }).on('error', () => resolve(false));
  });
}

/** Waits until the server we started is healthy; fails at once if it exits, or after 30 s. */
export async function waitForServer(child: ChildProcess, port: number, log: () => string) {
  let exited: number | null | undefined;
  child.once('exit', (code) => { exited = code; });
  for (let i = 0; i < 60; i++) {
    if (exited !== undefined) throw new Error(`Test server exited (code ${exited}) before it was ready:\n${log().slice(-1500)}`);
    if (await healthy(port)) return;
    await sleep(500);
  }
  throw new Error(`Test server did not become ready on port ${port}:\n${log().slice(-1500)}`);
}
