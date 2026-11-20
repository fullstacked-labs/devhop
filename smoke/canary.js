import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findFreePort } from '../src/port.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = [];

// devhop probes the preview route for up to 75 s after it allocates the URL.
// Keep the readiness budget separate from startup, which may download
// cloudflared before the URL exists.
const STARTUP_TIMEOUT_MS = 120000;
const READINESS_TIMEOUT_MS = 90000;
const REQUEST_TIMEOUT_MS = 15000;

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

function createEventStream(child) {
  const lines = [];
  const events = [];
  let cursor = 0;
  let notify = null;
  const receivedAt = new Map();
  let exit = null;

  const reader = readline.createInterface({ input: child.stdout });
  reader.on('line', (line) => {
    lines.push(line);
    try {
      const event = JSON.parse(line);
      events.push(event);
      receivedAt.set(event, performance.now());
    } catch (_) {}
    notify?.();
  });

  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      notify?.();
      resolve(exit);
    });
  });

  function waitForEvent({ accept, failMessage, timeoutMs, label }) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (notify === check) notify = null;
      };
      const check = () => {
        while (cursor < events.length) {
          const event = events[cursor];
          if (accept(event)) {
            cursor += 1;
            cleanup();
            resolve(event);
            return;
          }
          const message = failMessage?.(event);
          if (message) {
            cursor += 1;
            cleanup();
            reject(new Error(message));
            return;
          }
          cursor += 1;
        }
        if (exit) {
          const how = exit.code !== null ? `code ${exit.code}` : `signal ${exit.signal}`;
          cleanup();
          reject(new Error(`${label}; devhop exited (${how}); last line: ${lines.at(-1) ?? 'none'}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${label}; last line: ${lines.at(-1) ?? 'none'}`));
      }, timeoutMs);
      notify = check;
      check();
    });
  }

  return { events, lines, receivedAt, waitForEvent, exited, get exit() { return exit; } };
}

const errorMessage = (event) => (
  event.event === 'error' ? `devhop reported ${event.code}: ${event.message}` : null
);

// One request, no retries: after `ready` the same route already returned 200,
// so a failure here is a regression rather than edge settling.
async function fetchOnce(url, label) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${label} GET ${url} failed: ${err.message}`);
  }
  return { status: res.status, body: await res.text() };
}

async function waitForLocal(url) {
  const deadline = Date.now() + 5000;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        await res.text();
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err.message;
    }
    await sleep(100);
  }
  throw new Error(`stub server did not start at ${url}: ${last}`);
}

function assertMetadata(event) {
  for (const key of ['url', 'inspectUrl', 'target', 'port', 'host', 'protocol']) {
    if (event[key] === undefined) throw new Error(`${event.event} event has no ${key} field`);
  }
  if (event.inspectUrl !== `${event.url}/__devhop/inspect`) {
    throw new Error(`${event.event} inspectUrl ${event.inspectUrl} does not match ${event.url}`);
  }
}

async function main() {
  const port = await findFreePort();
  spawnChild('node', ['smoke/fixtures/stub/server.js', String(port)]);
  // Start devhop only once the stub answers, so a slow stub cannot be mistaken
  // for a tunnel failure.
  await waitForLocal(`http://127.0.0.1:${port}/`);

  const devhop = spawnChild('node', ['bin/devhop.js', String(port), '--json']);
  const stream = createEventStream(devhop);

  const allocated = await stream.waitForEvent({
    accept: (event) => event.event === 'allocated',
    failMessage: errorMessage,
    timeoutMs: STARTUP_TIMEOUT_MS,
    label: `no allocated event within ${STARTUP_TIMEOUT_MS / 1000} s of starting devhop`
  });
  assertMetadata(allocated);
  console.log(`allocated: ${allocated.url}`);

  const outcome = await stream.waitForEvent({
    accept: (event) => event.event === 'ready' || event.event === 'preview_timeout',
    failMessage: errorMessage,
    timeoutMs: READINESS_TIMEOUT_MS,
    label: `no ready or preview_timeout within ${READINESS_TIMEOUT_MS / 1000} s of allocated (probe budget is 75 s)`
  });
  const elapsed = Math.round(stream.receivedAt.get(outcome) - stream.receivedAt.get(allocated));

  if (outcome.event === 'preview_timeout') {
    if (outcome.url !== allocated.url) {
      throw new Error(`preview_timeout URL ${outcome.url} differs from allocated ${allocated.url}`);
    }
    if (!['dns', 'http', 'network'].includes(outcome.reason)) {
      throw new Error(`preview_timeout has unknown reason ${JSON.stringify(outcome.reason)}`);
    }
    console.log(`preview_timeout: reason=${outcome.reason} url=${outcome.url} (${elapsed} ms after allocated)`);
    await sleep(500);
    if (stream.exit) {
      const how = stream.exit.code !== null ? `code ${stream.exit.code}` : `signal ${stream.exit.signal}`;
      throw new Error(`preview_timeout was not followed by an open tunnel; devhop exited (${how})`);
    }
    throw new Error(
      `preview did not become reachable (${outcome.reason}) within 75 s; ` +
      `the tunnel stayed open on the same URL ${outcome.url}`
    );
  }

  const readyIndex = stream.events.indexOf(outcome);
  const allocatedIndex = stream.events.indexOf(allocated);
  if (allocatedIndex === -1 || readyIndex === -1 || allocatedIndex > readyIndex) {
    throw new Error('ready did not follow allocated in the event stream');
  }
  if (outcome.url !== allocated.url) {
    throw new Error(`ready URL ${outcome.url} differs from allocated ${allocated.url}`);
  }
  for (const key of ['inspectUrl', 'target', 'port', 'host', 'protocol']) {
    if (outcome[key] !== allocated[key]) {
      throw new Error(`ready ${key} ${JSON.stringify(outcome[key])} differs from allocated ${JSON.stringify(allocated[key])}`);
    }
  }
  if (outcome.edgeReady !== true) {
    throw new Error(`ready edgeReady is ${JSON.stringify(outcome.edgeReady)}, expected true`);
  }
  console.log(`ready: ${outcome.url} (${elapsed} ms after allocated, edgeReady true)`);

  const inspect = await fetchOnce(outcome.inspectUrl, 'inspector');
  if (inspect.status !== 200) {
    throw new Error(`inspector GET ${outcome.inspectUrl} returned ${inspect.status} on the first request after ready`);
  }
  if (!inspect.body.includes('devhop inspector')) {
    throw new Error(`inspector GET ${outcome.inspectUrl} returned 200 without the inspector page`);
  }
  console.log('inspector: 200 on the first request after ready');

  const page = await fetchOnce(outcome.url, 'app');
  if (page.status !== 200 || /not allowed/i.test(page.body)) {
    throw new Error(`app GET ${outcome.url} returned ${page.status}`);
  }
  console.log('app: 200 through the tunnel');

  process.kill(devhop.pid, 'SIGINT');
  await Promise.race([stream.exited, sleep(10000)]);
  const last = stream.lines.at(-1);
  if (last !== '{"event":"closed"}') throw new Error(`expected a closed event after SIGINT, last line was: ${last}`);

  return outcome.url;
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