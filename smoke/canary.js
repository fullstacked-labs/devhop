import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findFreePort } from '../src/port.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = [];

function spawnChild(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'inherit'], ...options });
  children.push(child);
  return child;
}

function killAll() {
  for (const child of children) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
  }
}

async function main() {
  const port = await findFreePort();
  spawnChild('node', ['smoke/fixtures/stub/server.js', String(port)]);

  const devhop = spawnChild('node', ['bin/devhop.js', String(port), '--json']);
  const lines = [];
  const events = readline.createInterface({ input: devhop.stdout });
  const exited = new Promise((resolve) => devhop.once('exit', resolve));
  let onEvent;
  events.on('line', (line) => {
    lines.push(line);
    try { onEvent?.(JSON.parse(line)); } catch (_) {}
  });

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no "ready" event within 120 s')), 120000);
    onEvent = (event) => {
      if (event.event === 'ready') {
        clearTimeout(timer);
        resolve(event);
      } else if (event.event === 'error') {
        clearTimeout(timer);
        reject(new Error(`devhop reported ${event.code}: ${event.message}`));
      }
    };
  });

  if (typeof ready.edgeReady !== 'boolean') throw new Error('ready event has no edgeReady field');
  console.log(`edgeReady: ${ready.edgeReady}`);

  const page = await fetch(ready.url, { signal: AbortSignal.timeout(8000) });
  if (page.status !== 200 || /not allowed/i.test(await page.text())) {
    throw new Error(`GET ${ready.url} returned ${page.status}`);
  }

  const inspect = await fetch(ready.inspectUrl, { signal: AbortSignal.timeout(8000) });
  if (inspect.status !== 200 || !(await inspect.text()).includes('devhop inspector')) {
    throw new Error(`GET ${ready.inspectUrl} returned ${inspect.status} without the inspector page`);
  }

  process.kill(devhop.pid, 'SIGINT');
  await Promise.race([exited, sleep(10000)]);
  const last = lines[lines.length - 1];
  if (last !== '{"event":"closed"}') throw new Error(`expected a closed event after SIGINT, last line was: ${last}`);

  return ready.url;
}

const started = Date.now();
try {
  const url = await main();
  console.log(`canary ok: ${url} (${Date.now() - started} ms)`);
  killAll();
  process.exit(0);
} catch (err) {
  console.error(`canary FAILED: ${err.message}`);
  killAll();
  process.exit(1);
}
