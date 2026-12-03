import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isPortOpen } from '../src/port.js';

async function runStubbed(args) {
  const { run } = await import('../src/cli.js');
  const original = { log: console.log, error: console.error, exit: process.exit };
  const stdout = [];
  console.log = (...a) => stdout.push(a.join(' '));
  console.error = () => {};
  process.exit = (code) => { throw new Error(`exit:${code}`); };
  try {
    await run(args);
    assert.fail('must exit before tunnel startup');
  } catch (err) {
    assert.match(err.message, /exit:1/);
  } finally {
    Object.assign(console, { log: original.log, error: original.error });
    process.exit = original.exit;
  }
  return stdout;
}

test('--json reports an invalid target as one error event', async () => {
  const stdout = await runStubbed(['99999', '--json']);
  assert.equal(stdout.length, 1);
  const event = JSON.parse(stdout[0]);
  assert.equal(event.event, 'error');
  assert.equal(event.code, 'INVALID_TARGET');
  assert.ok(event.message.length > 0);
});

test('--json reports an unknown option as one error event', async () => {
  const stdout = await runStubbed(['3000', '--jsno', '--json']);
  assert.equal(stdout.length, 1);
  const event = JSON.parse(stdout[0]);
  assert.equal(event.code, 'INVALID_ARGUMENT');
  assert.match(event.message, /--jsno/);
});

test('--json reports two targets as one error event', async () => {
  const stdout = await runStubbed(['3000', '4000', '--json']);
  assert.equal(stdout.length, 1);
  assert.equal(JSON.parse(stdout[0]).code, 'INVALID_ARGUMENT');
});

test('--json reports the quarantined gateway flag as one error event', async () => {
  const stdout = await runStubbed(['3000', '--json', '--gateway', 'wss://relay.example.com']);
  assert.equal(stdout.length, 1);
  assert.equal(JSON.parse(stdout[0]).code, 'GATEWAY_UNAVAILABLE');
});

test('without --json the invalid-target error prints no JSON on stdout', async () => {
  const stdout = await runStubbed(['99999']);
  assert.deepEqual(stdout, []);
});

// The cloudflared stub records its argv, can announce a URL, and ignores SIGTERM.
async function startDevhopWithStub(t, { announceUrl, nodeArgs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const stub = path.join(dir, 'fake-cloudflared');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    "process.on('SIGTERM', () => {});",
    `require('fs').writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));`,
    ...(announceUrl ? [`console.log(${JSON.stringify(announceUrl)});`] : []),
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  fs.chmodSync(stub, '755');

  const devhop = spawn(process.execPath, [...nodeArgs, new URL('../bin/devhop.js', import.meta.url).pathname, '9', '--json'], {
    env: { ...process.env, DEVHOP_CLOUDFLARED: stub },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(devhop, 'close');
  devhop.stderr.resume();
  t.after(() => devhop.kill('SIGKILL'));
  let stdout = '';
  devhop.stdout.on('data', (chunk) => { stdout += chunk; });
  const state = await new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = setInterval(() => {
      const raw = fs.existsSync(stateFile) && fs.readFileSync(stateFile, 'utf8');
      if (raw) { clearInterval(poll); resolve(JSON.parse(raw)); }
      else if (Date.now() - started > 5000) { clearInterval(poll); reject(new Error('cloudflared stub never started')); }
    }, 20);
  });
  t.after(() => { try { process.kill(state.pid, 'SIGKILL'); } catch (_) {} });
  return { devhop, exited, state, output: () => stdout };
}

test('devhop hands cloudflared the port its proxy is listening on', async (t) => {
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const { state } = await startDevhopWithStub(t);

  const url = new URL(state.argv[state.argv.indexOf('--url') + 1]);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(await isPortOpen(Number(url.port)), true);
});

test('SIGTERM leaves no cloudflared behind, even one that ignores SIGTERM', async (t) => {
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const { devhop, exited, state, output } = await startDevhopWithStub(t);
  devhop.kill('SIGTERM');

  assert.deepEqual(await exited, [0, null]);
  assert.throws(() => process.kill(state.pid, 0), { code: 'ESRCH' }, 'cloudflared must be gone when devhop exits');
  assert.equal(JSON.parse(output().trim()).event, 'closed');
});

test('a fatal error during a preview probe reaps cloudflared before exiting', {
  skip: process.platform === 'win32',
  timeout: 10000,
}, async (t) => {
  const preload = `
    globalThis.fetch = () => {
      queueMicrotask(() => { throw new Error('test preview failure'); });
      return new Promise(() => {});
    };
  `;
  const { exited, state, output } = await startDevhopWithStub(t, {
    announceUrl: 'https://preview-crash.trycloudflare.com',
    nodeArgs: ['--import', `data:text/javascript,${encodeURIComponent(preload)}`],
  });
  assert.deepEqual(await exited, [1, null]);
  const events = output().trim().split('\n').map(JSON.parse);
  assert.equal(events[0].event, 'allocated');
  assert.equal(events.at(-1).code, 'UNCAUGHT');
  assert.throws(() => process.kill(state.pid, 0), { code: 'ESRCH' });
});

test('devhop reports allocation and edge connection before DNS recovers on the same tunnel', {
  skip: process.platform === 'win32',
  timeout: 10000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const backend = http.createServer((req, res) => res.end('dev server'));
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => backend.close());
  const port = backend.address().port;

  const url = 'https://preview.trycloudflare.com';
  const stub = path.join(dir, 'cloudflared');
  const state = path.join(dir, 'state');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    `require('node:fs').appendFileSync(${JSON.stringify(state)}, process.argv[5] + '\\n');`,
    "console.log('INF Registered tunnel connection location=CPH');",
    `console.log(${JSON.stringify(url)});`,
    'setInterval(() => {}, 1000);',
  ].join('\n'), { mode: 0o755 });

  const preload = path.join(dir, 'preview.mjs');
  fs.writeFileSync(preload, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const fetchPreview = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async (target, options) => {
      assert.equal(target, ${JSON.stringify(url)});
      if (++probes <= 2) {
        process.stderr.write('DNS probe ' + probes + '\\n');
        throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
      }
      const local = readFileSync(${JSON.stringify(state)}, 'utf8').trim();
      const response = await fetchPreview(local, options);
      assert.equal(await response.clone().text(), 'dev server');
      return response;
    };
  `);

  const child = spawn(process.execPath, [
    '--import', pathToFileURL(preload).href, new URL('../bin/devhop.js', import.meta.url).pathname,
    String(port), '--json',
  ], {
    env: { ...process.env, DEVHOP_CLOUDFLARED: stub },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));
  const exited = once(child, 'close');
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostics += chunk; });
  const events = [];
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    events.push(event);
    if (event.event === 'ready') child.kill('SIGTERM');
  }
  assert.deepEqual(await exited, [0, null], diagnostics);
  assert.deepEqual(diagnostics.trim().split('\n'), ['DNS probe 1', 'DNS probe 2']);
  assert.equal(fs.readFileSync(state, 'utf8').trim().split('\n').length, 1, 'cloudflared launched once');
  const metadata = {
    url, inspectUrl: `${url}/__devhop/inspect`,
    target: `http://127.0.0.1:${port}`, port, host: '127.0.0.1', protocol: 'http:',
  };
  assert.deepEqual(events.filter((event) => event.event !== 'edge_connected'), [
    { event: 'allocated', ...metadata },
    { event: 'preview_status', url, status: 'checking', reason: 'dns' },
    { event: 'ready', ...metadata, edgeReady: true, hostnameSource: 'quick' },
    { event: 'closed' },
  ]);
  const edgeIndex = events.findIndex((event) => event.event === 'edge_connected');
  assert.ok(edgeIndex >= 0 && edgeIndex < events.findIndex((event) => event.event === 'preview_status'));
  assert.equal(events[edgeIndex].location, 'CPH');
});
