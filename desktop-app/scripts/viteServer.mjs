import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const answers = async url => {
  try { return (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; }
};

/** Uses the caller's APP_URL, or starts a Vite server of its own on a free port. Always await stop(). */
export const openTestApp = async (appUrl = process.env.APP_URL, timeoutMs = 60000) => {
  let child;
  let logs = '';
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    if (process.platform !== 'win32') { child.kill(); return; }
    await new Promise(resolve => {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
  };
  if (!appUrl) {
    const port = await new Promise((resolve, reject) => {
      const listener = net.createServer();
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        const { port: free } = listener.address();
        listener.close(() => resolve(free));
      });
    });
    appUrl = `http://127.0.0.1:${port}/`;
    child = spawn('corepack', ['pnpm', 'exec', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--configLoader', 'runner'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, BROWSER: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32',
    });
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
  }
  const deadline = Date.now() + timeoutMs;
  while (!await answers(appUrl)) {
    if (Date.now() > deadline || (child && child.exitCode !== null)) {
      await stop();
      throw new Error(`The app did not answer at ${appUrl}: ${logs}`);
    }
    await sleep(300);
  }
  return { url: appUrl, stop };
};
