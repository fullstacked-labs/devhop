import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

// The cloudflared stub records its argv, optionally announces a URL and ignores SIGTERM.
async function startDevhopWithStub(t, { announceUrl, nodeArgs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const stub = path.join(dir, 'fake-cloudflared');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    `require('fs').writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));`,
    ...(announceUrl ? [`process.stderr.write(${JSON.stringify(`INF |  ${announceUrl}  |\n`)});`] : []),
    "process.on('SIGTERM', () => {});",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  fs.chmodSync(stub, '755');

  const devhop = spawn(process.execPath, [...nodeArgs, new URL('../bin/devhop.js', import.meta.url).pathname, '9', '--json'], {
    env: { ...process.env, DEVHOP_CLOUDFLARED: stub },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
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
  return { devhop, state, output: () => stdout };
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
  const { devhop, state, output } = await startDevhopWithStub(t);

  const exited = new Promise((resolve) => devhop.once('close', resolve));
  devhop.kill('SIGTERM');

  assert.equal(await exited, 0);
  assert.throws(() => process.kill(state.pid, 0), { code: 'ESRCH' }, 'cloudflared must be gone when devhop exits');
  assert.equal(JSON.parse(output().trim()).event, 'closed');
});

const tunnelHost = 'devhop-grace-test.trycloudflare.com';

async function startGraceRun(t) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    const inspector = req.method === 'HEAD' && req.url === '/__devhop/inspect';
    res.writeHead(inspector && ++requests > 1 ? 200 : 404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-grace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, 'probe.cjs');
  // Keep the real CLI, timers, and socket lookup. Swap TLS for local HTTP;
  // the live canary covers the actual TLS route.
  fs.writeFileSync(preload, `
    const http = require('node:http');
    const https = require('node:https');
    const log = console.log;
    const now = () => Number(process.hrtime.bigint()) / 1e6;
    console.log = (line, ...args) => {
      if (typeof line === 'string' && line.startsWith('{"event":"allocated"')) {
        log(JSON.stringify({ trace: 'allocation-clock', ms: now() }));
      }
      log(line, ...args);
    };
    const request = https.request;
    https.request = (url, options, callback) => {
      const target = new URL(url);
      if (target.hostname !== '${tunnelHost}') return request(url, options, callback);
      return http.request({
        ...options, hostname: target.hostname, port: ${server.address().port}, path: target.pathname,
        family: 4,
        lookup(host, options, callback) {
          log(JSON.stringify({ trace: 'lookup', ms: now() }));
          callback(null, '127.0.0.1', 4);
        }
      }, (res) => {
        log(JSON.stringify({ trace: 'response', status: res.statusCode }));
        callback(res);
      });
    };
  `);
  return startDevhopWithStub(t, {
    announceUrl: `https://${tunnelHost}`,
    nodeArgs: ['--require', preload]
  });
}

const records = (run) => run.output().split('\n').slice(0, -1).map((line) => JSON.parse(line));

async function waitForEvent(run, name) {
  const end = performance.now() + 10_000;
  while (performance.now() < end) {
    const events = records(run);
    if (events.some(({ event }) => event === name)) return events;
    if (run.devhop.exitCode !== null) break;
    await delay(20);
  }
  assert.fail(`devhop did not emit ${name}:\n${run.output()}`);
}

test('devhop waits before lookup and emits ready only after a successful inspector probe', {
  skip: process.platform === 'win32',
  timeout: 15_000
}, async (t) => {
  const run = await startGraceRun(t);
  const events = await waitForEvent(run, 'ready');
  assert.deepEqual(events.filter(({ trace, event }) => trace || ['allocated', 'ready', 'preview_timeout'].includes(event))
    .map(({ trace, status, event }) => status ?? trace ?? event),
  ['allocation-clock', 'allocated', 'lookup', 404, 'lookup', 200, 'ready']);
  const started = events.find(({ trace }) => trace === 'allocation-clock').ms;
  const lookup = events.find(({ trace }) => trace === 'lookup').ms;
  assert.ok(lookup - started >= 4950, `first lookup was ${lookup - started} ms after allocation`);
});

test('SIGINT during the grace closes devhop and reaps cloudflared without a lookup', {
  skip: process.platform === 'win32',
  timeout: 15_000
}, async (t) => {
  const run = await startGraceRun(t);
  await waitForEvent(run, 'allocated');
  const exited = new Promise((resolve) => run.devhop.once('close', resolve));
  run.devhop.kill('SIGINT');

  assert.equal(await exited, 0);
  assert.deepEqual(records(run).filter(({ trace, event }) => trace || ['allocated', 'ready', 'preview_timeout', 'closed'].includes(event))
    .map(({ trace, event }) => trace ?? event), ['allocation-clock', 'allocated', 'closed']);
  assert.throws(() => process.kill(run.state.pid, 0), { code: 'ESRCH' });
});
