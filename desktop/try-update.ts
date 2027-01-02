// Proves that one packaged build updates to the next, with the app itself: it serves a folder holding the newer build
// and its latest*.yml on this machine (D2S_UPDATE_URL), runs the older one and waits for what its system should do:
//   Windows   installs the older one silently, runs it, quits it once the newer is downloaded, and waits for the
//             installed app to be the newer one
//   Linux     the same with a copy of the AppImage, which the update replaces
//   Mac       an unsigned app can't replace itself: it only has to find the newer one and download nothing
//   node desktop/try-update.ts <the older .exe, .AppImage or the .app's executable> <the newer build's folder>
// .github/workflows/installers.yml runs it on a pull request. Needs no Diablo II: the updater runs beside the setup screen.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const [older, newer] = process.argv.slice(2).map((path) => resolve(path));
if (!older || !newer) throw new Error('Usage: node desktop/try-update.ts <the older package> <the newer build\'s folder>');
const work = mkdtempSync(join(tmpdir(), 'd2s-update-'));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
async function until(what: string, ms: number, ready: () => boolean) {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`Not in ${ms / 1000} s: ${what}`);
    await sleep(500);
  }
  console.log(`ok   ${what}`);
}

/** The packages asked for, whole or by a range. */
const asked: string[] = [];
const server = createServer((request, response) => {
  const name = basename(decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname));
  const file = join(newer, name);
  if (!name || !existsSync(file) || !statSync(file).isFile()) return void response.writeHead(404).end();
  if (!name.endsWith('.yml')) asked.push(name);
  response.writeHead(200, { 'content-length': statSync(file).size });
  createReadStream(file).pipe(response);
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

let app = older;
if (process.platform === 'win32') {
  const dir = join(work, 'app');
  // NSIS takes /D last and unquoted.
  spawnSync(older, ['/S', `/D=${dir}`], { stdio: 'inherit', windowsVerbatimArguments: true });
  app = join(dir, 'D2 Survivors.exe');
  await until('the older build is installed', 120_000, () => existsSync(app));
} else if (process.platform === 'linux') {
  app = join(work, basename(older));
  copyFileSync(older, app);
  chmodSync(app, 0o755);
}

/** What the app on disk is now: its version on Windows, the file itself on Linux. */
const installed = () => {
  if (process.platform !== 'win32') return sha(app);
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${app}').VersionInfo.ProductVersion`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
const before = process.platform === 'darwin' ? '' : installed();

let log = '';
const child = spawn(app, process.platform === 'linux' ? ['--no-sandbox'] : [], {
  env: { ...process.env, D2S_UPDATE_URL: url, D2S_USER_DATA: join(work, 'data'), D2S_NO_DETECT: '1' },
});
for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => void (log += text));
try {
  await until('the app finds the newer build', 90_000, () => /\[update\] build \S+ found/.test(log));
  if (process.platform === 'darwin') {
    await sleep(10_000);
    if (asked.length) throw new Error(`The Mac app downloaded ${asked.join(', ')}`);
    if (child.exitCode !== null) throw new Error('The Mac app went');
    console.log('ok   and downloads nothing');
  } else {
    await until('and downloads it', 180_000, () => /\[update\] build \S+ downloaded/.test(log));
    // As a player's quit: the update goes in then.
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'inherit' });
    else process.kill(child.pid!, 'SIGTERM');
    await until('the app quits', 30_000, () => child.exitCode !== null || child.signalCode !== null);
    if (process.platform === 'linux') {
      const next = readdirSync(newer).find((name) => name.endsWith('.AppImage'))!;
      // The updated AppImage takes the new build's name, unless the old name carries no version (dist.ts).
      await until('the AppImage is the newer one', 60_000, () => readdirSync(work).some((name) => name.endsWith('.AppImage') && sha(join(work, name)) === sha(join(newer, next))));
    } else await until(`the installed app is another version than ${before}`, 180_000, () => !['', before].includes(installed()));
    console.log(process.platform === 'win32' ? `     ${before} -> ${installed()}` : '');
  }
} finally {
  console.log(log.split('\n').filter((line) => line.includes('[update]')).join('\n'));
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  server.close();
}
process.exit(0);
