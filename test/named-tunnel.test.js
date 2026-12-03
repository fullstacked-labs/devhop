import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API_TOKEN = 'fake-api-token-for-output-test';
const CONNECTOR_TOKEN = 'fake-connector-token-for-output-test';
const HOSTNAME = 'demo.dev.example.com';
const API = '/client/v4';
const TUNNELS = `${API}/accounts/child-account/cfd_tunnel`;
const TUNNEL_ID = '17a6053d-bd1f-48d0-bec5-12273703bacd';
const RECORDS = `${API}/zones/child-zone/dns_records`;
const CLI = fileURLToPath(new URL('../bin/devhop.js', import.meta.url));
const cliOptions = { skip: process.platform === 'win32', timeout: 10000 };

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}

async function harness(t, { dnsDenied = false, connectorExit = false, stopDuringCreate = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-named-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const childState = path.join(dir, 'child.json');
  const bin = path.join(dir, 'cloudflared');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (args.includes('--version')) { console.log(process.env.DEVHOP_CLOUDFLARE_API_TOKEN || 'cloudflared test stub'); process.exit(0); }",
    "const fs = require('node:fs');",
    `const state = ${JSON.stringify(childState)};`,
    "fs.writeFileSync(state + '.tmp', JSON.stringify({ args, apiToken: 'DEVHOP_CLOUDFLARE_API_TOKEN' in process.env, connectorToken: Boolean(process.env.TUNNEL_TOKEN) }));",
    "fs.renameSync(state + '.tmp', state);",
    "console.log('connector: ' + process.env.TUNNEL_TOKEN);",
    "console.error('Registered tunnel connection location=' + process.env.TUNNEL_TOKEN);",
    "console.error('Registered tunnel connection location=CPH');",
    connectorExit ? 'process.exitCode = 7;' : 'setInterval(() => {}, 1000);',
  ].join('\n'), { mode: 0o755 });

  const requests = [];
  let origin;
  const previewBodies = [];
  let child;
  let finishCreate;
  const apiPort = await listen(t, async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/stopping') {
      finishCreate();
      res.end();
      return;
    }
    if (url.pathname === '/preview') {
      if (!fs.existsSync(childState)) {
        res.writeHead(503).end();
        return;
      }
      try {
        const preview = await fetch(origin);
        const body = await preview.text();
        previewBodies.push(body);
        res.writeHead(preview.status).end(body);
      } catch {
        res.writeHead(502).end();
      }
      return;
    }
    const { method } = req;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const endpoint = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const authorized = req.headers.authorization === `Bearer ${API_TOKEN}`;
    requests.push({ method, endpoint, query, body, authorized });
    const reply = (result) => res.writeHead(200).end(JSON.stringify({ success: true, result }));
    if (endpoint === `${API}/zones`) {
      const zone = [
        { name: 'example.com', id: 'parent-zone', account: { id: 'parent-account' }, status: 'active' },
        { name: 'dev.example.com', id: 'child-zone', account: { id: 'child-account' }, status: 'active' },
      ].filter(({ name }) => name === query.name);
      reply(zone);
    } else if (method === 'POST' && endpoint === TUNNELS) {
      finishCreate = () => reply({ id: TUNNEL_ID, token: CONNECTOR_TOKEN });
      if (stopDuringCreate) child.kill('SIGTERM');
      else finishCreate();
    } else if (method === 'PUT' && endpoint === `${TUNNELS}/${TUNNEL_ID}/configurations`) {
      origin = body.config.ingress[0].service;
      reply({});
    } else if (method === 'POST' && endpoint === RECORDS) {
      if (dnsDenied) {
        res.writeHead(403).end(JSON.stringify({ success: false, errors: [{ code: 10000, message: `${API_TOKEN} ${CONNECTOR_TOKEN}` }] }));
      } else {
        reply({ id: 'created-record' });
      }
    } else if (method === 'DELETE') {
      reply({});
    } else {
      res.writeHead(404).end();
    }
  });

  const preload = path.join(dir, 'fetch.mjs');
  fs.writeFileSync(preload, `
    const original = globalThis.fetch;
    if (${stopDuringCreate}) process.once('SIGTERM', () => {
      void original('http://127.0.0.1:${apiPort}/stopping');
    });
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (url.hostname === 'api.cloudflare.com') {
        return original('http://127.0.0.1:${apiPort}' + url.pathname + url.search, options);
      }
      if (url.hostname === ${JSON.stringify(HOSTNAME)}) {
        return original('http://127.0.0.1:${apiPort}/preview', options);
      }
      throw new Error('Unexpected request in test');
    };
  `);

  const port = await listen(t, (_req, res) => res.end('local preview'));
  async function run(args, { stopAtReady = false, token = API_TOKEN, nodeDebug = '' } = {}) {
    const processHandle = spawn(process.execPath, ['--import', pathToFileURL(preload).href, CLI, ...args], {
      env: { ...process.env, DEVHOP_CLOUDFLARED: bin, DEVHOP_CLOUDFLARE_API_TOKEN: token, NODE_DEBUG: nodeDebug },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = processHandle;
    t.after(() => processHandle.kill('SIGTERM'));
    const exited = once(processHandle, 'close');
    let stderr = '';
    processHandle.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    const lines = [];
    for await (const line of createInterface({ input: processHandle.stdout })) {
      lines.push(line);
      if (stopAtReady && JSON.parse(line).event === 'ready') processHandle.kill('SIGTERM');
    }
    const [exit] = await exited;
    const stdout = lines.join('\n');
    for (const secret of [API_TOKEN, CONNECTOR_TOKEN]) {
      assert.ok(!stdout.includes(secret), 'stdout must not contain a token');
      assert.ok(!stderr.includes(secret), 'stderr must not contain a token');
    }
    return { exit, stdout, stderr, lines };
  }
  return { port, run, requests, previewBodies, childState };
}

test('named tunnel uses the most specific visible zone, serves the proxy, and cleans up', cliOptions, async (t) => {
  const { port, run, requests, previewBodies, childState } = await harness(t);
  const result = await run([String(port), '--hostname', HOSTNAME, '--json', '--http2'], { stopAtReady: true });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.stderr, '');
  const events = result.lines.map(JSON.parse);
  const ready = events.find((event) => event.event === 'ready');
  assert.equal(ready?.url, `https://${HOSTNAME}`);
  assert.equal(ready.hostnameSource, 'custom');
  assert.equal(ready.edgeReady, true);
  assert.equal(events.at(-1).event, 'closed');
  assert.deepEqual(previewBodies, ['local preview']);
  assert.deepEqual(JSON.parse(fs.readFileSync(childState, 'utf8')), {
    args: ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run'], apiToken: false, connectorToken: true,
  });
  assert.ok(requests.every(({ authorized }) => authorized));
  assert.deepEqual(requests.filter(({ method }) => method === 'GET').map(({ query }) => query.name), [
    HOSTNAME, 'dev.example.com',
  ]);
  assert.deepEqual(requests.filter(({ method }) => method !== 'GET').map(({ method, endpoint }) => `${method} ${endpoint}`), [
    `POST ${TUNNELS}`, `PUT ${TUNNELS}/${TUNNEL_ID}/configurations`, `POST ${RECORDS}`,
    `DELETE ${RECORDS}/created-record`, `DELETE ${TUNNELS}/${TUNNEL_ID}/connections`, `DELETE ${TUNNELS}/${TUNNEL_ID}`,
  ]);
  const [route, fallback] = requests.find(({ method }) => method === 'PUT').body.config.ingress;
  assert.equal(route.hostname, HOSTNAME);
  assert.match(route.service, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(route.service, ready.target);
  assert.deepEqual(fallback, { service: 'http_status:404' });
  assert.deepEqual(requests.find(({ endpoint }) => endpoint === RECORDS).body, {
    type: 'CNAME', name: HOSTNAME, content: `${TUNNEL_ID}.cfargotunnel.com`, proxied: true, ttl: 1,
  });
});

test('denied DNS writes produce one permission error and remove the partial tunnel', cliOptions, async (t) => {
  const { port, run, requests, childState } = await harness(t, { dnsDenied: true });
  const result = await run([String(port), '--hostname', HOSTNAME, '--json']);
  assert.equal(result.exit, 1);
  assert.equal(result.lines.length, 1);
  const event = JSON.parse(result.lines[0]);
  assert.equal(event.code, 'CLOUDFLARE_PERMISSIONS');
  assert.match(event.message, /zone DNS Write/);
  assert.match(result.stderr, /zone DNS Write/);
  assert.deepEqual(requests.filter(({ method }) => method === 'DELETE').map(({ endpoint }) => endpoint), [
    `${TUNNELS}/${TUNNEL_ID}`,
  ]);
  assert.equal(fs.existsSync(childState), false);
});

test('named connector failure cleans up without forwarding its logs', cliOptions, async (t) => {
  const { port, run, requests } = await harness(t, { connectorExit: true });
  const result = await run([String(port), '--hostname', HOSTNAME, '--no-qr']);
  assert.equal(result.exit, 7);
  assert.match(result.stderr, /exited unexpectedly \(code 7\)/);
  assert.match(result.stdout, /Tunnel disconnected. Cleaned up./);
  assert.ok(requests.some(({ method, endpoint }) => method === 'DELETE' && endpoint === `${RECORDS}/created-record`));
  assert.ok(requests.some(({ method, endpoint }) => method === 'DELETE' && endpoint === `${TUNNELS}/${TUNNEL_ID}`));
});

test('SIGTERM waits for an in-flight create and removes the returned tunnel', cliOptions, async (t) => {
  const { port, run, requests, childState } = await harness(t, { stopDuringCreate: true });
  const result = await run([String(port), '--hostname', HOSTNAME, '--json']);
  assert.equal(result.exit, 0, result.stderr);
  assert.deepEqual(result.lines.map(JSON.parse), [{ event: 'closed' }]);
  assert.deepEqual(requests.filter(({ method }) => method !== 'GET').map(({ method, endpoint }) => `${method} ${endpoint}`), [
    `POST ${TUNNELS}`, `DELETE ${TUNNELS}/${TUNNEL_ID}`,
  ]);
  assert.equal(fs.existsSync(childState), false);
});

test('a missing token stops before contacting Cloudflare and doctor keeps both outputs clean', cliOptions, async (t) => {
  const { port, run, requests } = await harness(t);
  const missing = await run([String(port), '--hostname', HOSTNAME, '--json'], { token: '' });
  assert.equal(missing.exit, 1);
  assert.equal(missing.lines.length, 1);
  const event = JSON.parse(missing.lines[0]);
  assert.equal(event.code, 'CLOUDFLARE_TOKEN_REQUIRED');
  assert.match(event.message, /Cloudflare Tunnel Write, zone Zone Read, and zone DNS Write/);
  const doctor = await run(['--doctor']);
  assert.equal(doctor.exit, 0);
  assert.match(doctor.stdout, /cloudflared test stub/);
  const doctorJson = await run(['--doctor', '--json'], { nodeDebug: 'child_process' });
  assert.equal(doctorJson.exit, 0);
  assert.equal(JSON.parse(doctorJson.stdout).cloudflared.version, 'cloudflared test stub');
  assert.deepEqual(requests, []);
});

test('named mode refuses a Node debug setting that prints the connector environment', cliOptions, async (t) => {
  const { port, run, requests } = await harness(t);
  const result = await run([String(port), '--hostname', HOSTNAME, '--json'], { nodeDebug: 'child_process' });
  assert.equal(result.exit, 1);
  assert.match(JSON.parse(result.stdout).message, /Remove child_process from NODE_DEBUG/);
  assert.deepEqual(requests, []);
});
