import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMasqueradeProxy } from '../src/proxy.js';
import { startTunnel, removeOldVersions } from '../src/tunnel.js';
import { isPortOpen, detectDevPorts, findFreePort, parseTarget, urlHost } from '../src/port.js';

test('Inspector page is served by devhop while app responses stay byte-identical', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const payload = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);

  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(payload);
  });
  await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve));

  const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort });
  await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const inspectResponse = await fetch(`http://127.0.0.1:${proxyPort}/__devhop/inspect`);
  assert.strictEqual(inspectResponse.status, 200);
  assert.match(inspectResponse.headers.get('content-type'), /^text\/html/);
  const inspectHtml = await inspectResponse.text();
  assert.match(inspectHtml, /Eruda/);
  assert.match(inspectHtml, /<iframe[^>]+src="\/"/);

  const appResponse = await fetch(`http://127.0.0.1:${proxyPort}/`);
  assert.strictEqual(appResponse.status, 200);
  assert.deepStrictEqual(Buffer.from(await appResponse.arrayBuffer()), payload);
});

test('Proxy rewrites request headers (Host, Origin, Referer, x-forwarded-proto, sec-fetch-site)', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  let capturedHeaders = null;

  // 1. Mock dev server
  const backend = http.createServer((req, res) => {
    capturedHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  // 2. DevHop masquerade proxy
  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => 'https://mock.trycloudflare.com'
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  // 3. Client sends request mimicking external Cloudflare tunnel
  await fetch(`http://127.0.0.1:${proxyPort}/api/test`, {
    headers: {
      Host: 'mock.trycloudflare.com',
      Origin: 'https://mock.trycloudflare.com',
      Referer: 'https://mock.trycloudflare.com/settings',
      'Sec-Fetch-Site': 'cross-site'
    }
  });

  assert.ok(capturedHeaders, 'Backend should have received request');
  assert.strictEqual(capturedHeaders.host, `localhost:${backendPort}`, 'Host must be masqueraded to localhost:<port>');
  assert.strictEqual(capturedHeaders.origin, `https://localhost:${backendPort}`, 'Origin must match https protocol');
  assert.strictEqual(capturedHeaders.referer, `https://localhost:${backendPort}/`, 'Referer must be masqueraded to https://localhost:<port>/');
  assert.strictEqual(capturedHeaders['sec-fetch-site'], 'same-origin', 'sec-fetch-site must be normalized to same-origin');
  assert.strictEqual(capturedHeaders['x-forwarded-proto'], 'https', 'x-forwarded-proto must be https');
  assert.strictEqual(capturedHeaders['x-forwarded-ssl'], 'on', 'x-forwarded-ssl must be on');
  assert.strictEqual(capturedHeaders['x-forwarded-host'], `localhost:${backendPort}`, 'x-forwarded-host must be localhost:<port>');
});

test('Proxy rewrites both http:// and https:// Location headers in redirects', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const publicTunnelUrl = 'https://cool-tunnel-name.trycloudflare.com';

  // 1. Mock backend returning both http and https redirects
  let redirectCount = 0;
  const backend = http.createServer((req, res) => {
    redirectCount++;
    const scheme = redirectCount === 1 ? 'http' : 'https';
    const suffix = scheme === 'http' ? '?param=test#section' : '#section';
    res.writeHead(302, { Location: `${scheme}://localhost:${backendPort}${suffix}` });
    res.end();
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  // 2. DevHop masquerade proxy
  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => publicTunnelUrl
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  // Test 1: http redirect rewrite
  let res = await fetch(`http://127.0.0.1:${proxyPort}/login`, { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(
    res.headers.get('location'),
    `${publicTunnelUrl}?param=test#section`,
    'http:// redirect must be rewritten to public tunnel URL'
  );

  // Test 2: https redirect rewrite
  res = await fetch(`http://127.0.0.1:${proxyPort}/login`, { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(
    res.headers.get('location'),
    `${publicTunnelUrl}#section`,
    'https:// redirect must be rewritten to public tunnel URL'
  );
});

test('Proxy rewrites Access-Control-Allow-Origin response header to public tunnel URL', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const publicTunnelUrl = 'https://cors-test.trycloudflare.com';

  const backend = http.createServer((req, res) => {
    res.writeHead(200, {
      'Access-Control-Allow-Origin': req.url === '/external' ? 'https://localhost.example.com' : `https://localhost:${backendPort}`,
      'Access-Control-Allow-Credentials': 'true'
    });
    res.end('ok');
  });
  // 2. DevHop masquerade proxy
  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => publicTunnelUrl
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const res = await fetch(`http://127.0.0.1:${proxyPort}/api/data`);
  assert.strictEqual(
    res.headers.get('access-control-allow-origin'),
    publicTunnelUrl,
    'Access-Control-Allow-Origin must be rewritten to the public tunnel URL'
  );
  const external = await fetch(`http://127.0.0.1:${proxyPort}/external`);
  assert.strictEqual(external.headers.get('access-control-allow-origin'), 'https://localhost.example.com');
});

test('Proxy strips Domain=localhost and Domain=.localhost from response Set-Cookie headers', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  const backend = http.createServer((req, res) => {
    res.setHeader('Set-Cookie', [
      `session_token=secret123; Domain=localhost; Path=/; HttpOnly; SameSite=Lax`,
      `dotted_cookie=abc; Domain=.localhost; Path=/`,
      `ipv6_cookie=xyz; domain=[::1]; Path=/`,
      `custom=abc; Domain=localhost.example.com; Path=/`
    ]);
    res.writeHead(200);
    res.end('ok');
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => 'https://mock.trycloudflare.com'
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const res = await fetch(`http://127.0.0.1:${proxyPort}/test`);
  const rawCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];

  assert.strictEqual(rawCookies.length, 4);
  assert.ok(!rawCookies[0].includes('Domain=localhost'), 'Domain=localhost must be stripped');
  assert.ok(!rawCookies[1].includes('Domain=.localhost'), 'Domain=.localhost must be stripped');
  assert.ok(!rawCookies[2].includes('domain=[::1]'), 'domain=[::1] must be stripped');
  assert.ok(rawCookies[0].includes('Path=/'), 'Path attribute must remain intact');
  assert.strictEqual(rawCookies[3], 'custom=abc; Domain=localhost.example.com; Path=/');
});

test('Port probing and auto-detection identifies open dev server ports', async (t) => {
  const testPort = await findFreePort();
  const unusedPort = await findFreePort();

  const beforeListen = await isPortOpen(testPort);
  assert.strictEqual(beforeListen, false, 'Port should be closed before server start');

  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => server.listen(testPort, '127.0.0.1', r));

  t.after(() => server.close());

  const afterListen = await isPortOpen(testPort);
  assert.strictEqual(afterListen, true, 'Port should be detected as open');

  const detected = await detectDevPorts([testPort, unusedPort]);
  assert.deepStrictEqual(detected, [testPort], 'Should only detect active listening port');
});

test('parseTarget dynamically handles ports, hosts, URLs, and edge cases', () => {
  assert.deepStrictEqual(parseTarget('3000'), { port: 3000, host: '127.0.0.1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('443'), { port: 443, host: '127.0.0.1', protocol: 'https:' });
  assert.deepStrictEqual(parseTarget('localhost:3000'), { port: 3000, host: 'localhost', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('127.0.0.1:8080'), { port: 8080, host: '127.0.0.1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('0.0.0.0:4321'), { port: 4321, host: '0.0.0.0', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('http://localhost:5173'), { port: 5173, host: 'localhost', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('https://127.0.0.1:8443'), { port: 8443, host: '127.0.0.1', protocol: 'https:' });
  assert.deepStrictEqual(parseTarget('https://localhost'), { port: 443, host: 'localhost', protocol: 'https:' });
  assert.deepStrictEqual(parseTarget('http://127.0.0.1:3000/some/path'), { port: 3000, host: '127.0.0.1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('[::1]:3000'), { port: 3000, host: '::1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('http://[::1]:3000'), { port: 3000, host: '::1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('https://[::1]:8443'), { port: 8443, host: '::1', protocol: 'https:' });
  // Regression: URL drops the default http port, but an explicit :80 is a target.
  assert.deepStrictEqual(parseTarget('localhost:80'), { port: 80, host: 'localhost', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('127.0.0.1:80'), { port: 80, host: '127.0.0.1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('[::1]:80'), { port: 80, host: '::1', protocol: 'http:' });
  assert.deepStrictEqual(parseTarget('http://localhost:80'), { port: 80, host: 'localhost', protocol: 'http:' });
  assert.strictEqual(parseTarget('localhost'), null, 'bare hostname without a port stays invalid');
  assert.strictEqual(parseTarget('[::1]'), null, 'bare IPv6 host without a port stays invalid');
  assert.strictEqual(urlHost('::1'), '[::1]');
  assert.strictEqual(urlHost('127.0.0.1'), '127.0.0.1');
  assert.strictEqual(urlHost('localhost'), 'localhost');

  assert.strictEqual(parseTarget(''), null);
  assert.strictEqual(parseTarget('--no-qr'), null);
  assert.strictEqual(parseTarget('-h'), null);
  assert.strictEqual(parseTarget('invalid-target'), null);
  assert.strictEqual(parseTarget('ftp://localhost:21'), null);
  assert.strictEqual(parseTarget('70000'), null);
  assert.strictEqual(parseTarget('0'), null);
});

test('Proxy handles dev server restarts: returns 502 when down and resumes when up', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => 'https://restart-test.trycloudflare.com'
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));
  t.after(() => proxyServer.close());

  // 1. Request when backend is down/restarting: should return 502 with Retry-After header
  const downRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
  assert.strictEqual(downRes.status, 502, 'Should return 502 Bad Gateway when dev server is offline');
  assert.strictEqual(downRes.headers.get('retry-after'), '1');
  const downText = await downRes.text();
  assert.ok(downText.includes(`Target server not responding on port ${backendPort}`));

  // 2. Start dev server (simulating dev server finished rebooting)
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('online');
  });
  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));
  t.after(() => backend.close());

  // 3. Request immediately succeeds without restarting devhop proxy
  const upRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
  assert.strictEqual(upRes.status, 200, 'Should resume proxying with 200 when dev server is back online');
  const upText = await upRes.text();
  assert.strictEqual(upText, 'online');
});

test('Proxy streams chunked SSE response without buffering', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  const backend = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write('event: message\ndata: part1\n\n');
    setTimeout(() => {
      res.write('event: message\ndata: part2\n\n');
      res.end();
    }, 30);
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => 'https://stream-test.trycloudflare.com'
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));
  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const res = await fetch(`http://127.0.0.1:${proxyPort}/stream`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'text/event-stream');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(decoder.decode(value));
  }

  assert.ok(chunks.length >= 1, 'Should receive streamed chunks');
  const fullBody = chunks.join('');
  assert.ok(fullBody.includes('part1') && fullBody.includes('part2'), 'Full SSE stream payload should be received');
});

test('Proxy rewrites Next.js x-action-redirect response header to public tunnel URL', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const publicUrl = 'https://shiny-tunnel-789.trycloudflare.com';

  const backend = http.createServer((req, res) => {
    res.writeHead(200, {
      'x-action-redirect': `http://localhost:${backendPort}/dashboard;push`
    });
    res.end();
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    getPublicUrl: () => publicUrl
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const res = await fetch(`http://127.0.0.1:${proxyPort}/action`, {
    method: 'POST'
  });

  assert.strictEqual(
    res.headers.get('x-action-redirect'),
    `${publicUrl}/dashboard;push`,
    'x-action-redirect must be rewritten to public tunnel URL'
  );
});

test('Proxy injects Connection: close on chunked Transfer-Encoding requests', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  let backendConnectionHeader = null;

  const backend = http.createServer((req, res) => {
    backendConnectionHeader = req.headers.connection;
    res.writeHead(200);
    res.end('ok');
  });

  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort
  });

  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));

  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  // Send a chunked POST request using native http.request
  await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: proxyPort,
        path: '/upload',
        method: 'POST',
        headers: {
          'transfer-encoding': 'chunked'
        }
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      }
    );
    req.on('error', reject);
    req.write('hello chunk');
    req.end();
  });
  assert.strictEqual(backendConnectionHeader, 'close', 'Should set Connection: close for chunked transfers');
});

test('Proxy closes the upstream response when the client aborts mid-stream', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  let backendSawClose;
  const backendClosed = new Promise((resolve) => { backendSawClose = resolve; });
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    const timer = setInterval(() => res.write('chunk\n'), 10);
    res.on('close', () => {
      clearInterval(timer);
      backendSawClose();
    });
  });
  await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve));

  const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort });
  await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
  t.after(() => {
    backend.closeAllConnections();
    proxyServer.closeAllConnections();
    backend.close();
    proxyServer.close();
  });

  const request = http.get({ host: '127.0.0.1', port: proxyPort, path: '/stream' }, (res) => {
    res.once('data', () => request.destroy());
  });
  request.on('error', () => {});

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('backend response was still open 2 s after the client aborted')), 2000);
  });
  await Promise.race([backendClosed, deadline]);
  clearTimeout(timer);
});

test('Proxy closes a WebSocket handshake when the upstream closes without responding', { timeout: 2000 }, async (t) => {
  const backend = net.createServer((socket) => socket.once('data', () => socket.end()));
  t.after(() => backend.close());
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));

  const { server: proxy } = createMasqueradeProxy({ targetPort: backend.address().port });
  t.after(() => proxy.close());
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));

  const client = net.connect(proxy.address().port, '127.0.0.1');
  t.after(() => client.destroy());
  await new Promise((resolve, reject) => {
    client.once('end', resolve);
    client.once('error', reject);
    client.write('GET /ws HTTP/1.1\r\nHost: devhop\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    client.resume();
  });
});

for (const [label, bodySize] of [['small', 5], ['multi-chunk', 200_000]]) {
  test(`Proxy forwards the full body of a refused WebSocket upgrade (${label})`, async (t) => {
    const backendPort = await findFreePort();
    const proxyPort = await findFreePort();
    const body = 'n'.repeat(bodySize);

    const backend = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${bodySize}\r\nConnection: close\r\n\r\n`);
        // The body trails the headers, so it is not in the first upstream read.
        setTimeout(() => socket.end(body), 50);
      });
    });
    await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve));

    const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort });
    await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
    t.after(() => {
      backend.close();
      proxyServer.close();
    });

    const response = await new Promise((resolve, reject) => {
      const client = net.connect(proxyPort, '127.0.0.1', () => {
        client.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
      });
      const chunks = [];
      client.on('data', (chunk) => chunks.push(chunk));
      client.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
      client.on('error', reject);
    });

    assert.match(response, /^HTTP\/1\.1 404 /);
    assert.strictEqual(response.slice(response.indexOf('\r\n\r\n') + 4), body);
  });
}

test('Proxy suggests http:// when an https: target is really plain HTTP', async (t) => {
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const backend = http.createServer((req, res) => res.end('plain'));
  await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve));
  const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort, targetProtocol: 'https:' });
  await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const response = await fetch(`http://127.0.0.1:${proxyPort}/`);
  assert.strictEqual(response.status, 502);
  assert.match(await response.text(), new RegExp(`Try: npx devhop http://127\\.0\\.0\\.1:${backendPort}`));
});

test('Proxy suggests https:// when an http: target is really TLS', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-scheme-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();
  const backend = https.createServer(
    { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) },
    (req, res) => res.end('secure')
  );
  await new Promise((resolve) => backend.listen(backendPort, '127.0.0.1', resolve));
  const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort, targetProtocol: 'http:' });
  await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
  t.after(() => {
    backend.close();
    proxyServer.close();
  });

  const response = await fetch(`http://127.0.0.1:${proxyPort}/`);
  assert.strictEqual(response.status, 502);
  assert.match(await response.text(), new RegExp(`try: npx devhop https://127\\.0\\.0\\.1:${backendPort}`));
});

test('Proxy keeps the generic 502 when nothing is listening on the target', async (t) => {
  const deadPort = await findFreePort();
  const proxyPort = await findFreePort();
  const { server: proxyServer } = createMasqueradeProxy({ targetPort: deadPort });
  await new Promise((resolve) => proxyServer.listen(proxyPort, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());

  const response = await fetch(`http://127.0.0.1:${proxyPort}/`);
  assert.strictEqual(response.status, 502);
  assert.match(await response.text(), /Target server not responding/);
});

for (const alias of ['::1', '::']) {
  test(`Proxy reaches a dev server bound to IPv6 loopback through target host ${alias}`, async (t) => {
    const backend = http.createServer((req, res) => res.end('over ipv6'));
    const bound = await new Promise((resolve) => {
      backend.once('error', () => resolve(false));
      backend.listen(0, '::1', () => resolve(true));
    });
    if (!bound) { t.skip('IPv6 loopback unavailable on this host'); return; }
    const backendPort = backend.address().port;

    const { server: proxyServer } = createMasqueradeProxy({ targetPort: backendPort, targetHost: alias });
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      backend.close();
      proxyServer.close();
    });

    const response = await fetch(`http://127.0.0.1:${proxyServer.address().port}/`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'over ipv6');
  });
}

test('Cache cleanup removes older cloudflared versions and keeps the current one', async (t) => {
  const { CLOUDFLARED_VERSION } = await import('../src/cloudflared.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const version of ['2020.1.1', CLOUDFLARED_VERSION, 'not-a-version']) {
    fs.mkdirSync(path.join(root, version));
  }
  fs.writeFileSync(path.join(root, 'cloudflared'), 'legacy unversioned binary');

  removeOldVersions(root);

  assert.deepStrictEqual(fs.readdirSync(root).sort(), [CLOUDFLARED_VERSION, 'not-a-version'].sort());
});

test('Cache cleanup does not throw when an old version cannot be deleted', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('needs POSIX permissions that apply to the current user');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-cache-'));
  t.after(() => {
    fs.chmodSync(root, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, '2020.1.1'));
  fs.chmodSync(root, 0o555); // entries can no longer be removed

  assert.doesNotThrow(() => removeOldVersions(root));
  assert.ok(fs.existsSync(path.join(root, '2020.1.1')));
});

test('Tunnel close() resolves only after a cloudflared that ignores SIGTERM is killed', async (t) => {
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-term-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'pid');
  const stub = path.join(dir, 'fake-cloudflared');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "process.on('SIGTERM', () => {});",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  fs.chmodSync(stub, '755');

  const handle = startTunnel({ localPort: 3000, binPath: stub, onClose: () => {} });
  const started = Date.now();
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) {
    assert.ok(Date.now() - started < 5000, 'stub never started');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch (_) {} });

  await handle.close();

  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'cloudflared must be gone when close() resolves');
});

test('Tunnel close() resolves when cloudflared could not be started', async (t) => {
  let reportSpawnError;
  const spawnFailed = new Promise((resolve) => { reportSpawnError = resolve; });
  const handle = startTunnel({
    localPort: 3000,
    binPath: path.join(os.tmpdir(), 'devhop-no-such-cloudflared'),
    onError: reportSpawnError,
    onClose: () => {},
  });
  t.after(() => handle.close());
  const startError = await Promise.race([
    spawnFailed,
    new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
  ]);
  assert.ok(startError, 'expected a spawn error');

  await Promise.race([
    handle.close(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('close() did not resolve after a failed spawn')), 2000)),
  ]);
});

test('Tunnel parses Cloudflare Edge location from log output', async (t) => {
  const { startTunnel } = await import('../src/tunnel.js');
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-loc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fake-cloudflared.sh');
  fs.writeFileSync(stub, '#!/bin/sh\necho "2026-01-01 INF Registered tunnel connection connIndex=0 location=arn" >&2\nsleep 0.2\n');
  fs.chmodSync(stub, '755');

  const locations = [];
  await new Promise((resolve) => {
    startTunnel({
      localPort: 3000,
      binPath: stub,
      onLocation: (loc) => locations.push(loc),
      onClose: () => resolve(),
    });
  });

  assert.deepStrictEqual(locations, ['ARN']);
});

test('Tunnel recognises the URL and edge location when a line arrives in two writes', async (t) => {
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fake-cloudflared.sh');
  fs.writeFileSync(stub, [
    '#!/bin/sh',
    'printf "INF https://split-test.try"',
    'sleep 0.15',
    'printf "cloudflare.com\\n"',
    'printf "INF Registered tunnel connection loca"',
    'sleep 0.15',
    'printf "tion=lhr connIndex=0\\n"',
    'sleep 0.15',
  ].join('\n'));
  fs.chmodSync(stub, '755');

  const urls = [];
  const locations = [];
  await new Promise((resolve) => {
    startTunnel({
      localPort: 3000,
      binPath: stub,
      onUrl: (url) => urls.push(url),
      onLocation: (loc) => locations.push(loc),
      onClose: () => resolve(),
    });
  });

  assert.deepStrictEqual(urls, ['https://split-test.trycloudflare.com']);
  assert.deepStrictEqual(locations, ['LHR']);
});

test('Tunnel parses a final line that has no trailing newline', async (t) => {
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-nonl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fake-cloudflared.sh');
  fs.writeFileSync(stub, '#!/bin/sh\nprintf "https://no-newline.trycloudflare.com"\n');
  fs.chmodSync(stub, '755');

  const urls = [];
  await new Promise((resolve) => {
    startTunnel({ localPort: 3000, binPath: stub, onUrl: (url) => urls.push(url), onClose: () => resolve() });
  });
  assert.deepStrictEqual(urls, ['https://no-newline.trycloudflare.com']);
});

test('Tunnel keeps 10-line ring buffer of recent output on premature exit', async (t) => {
  const { startTunnel } = await import('../src/tunnel.js');
  const fs = await import('node:fs');
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const os = await import('node:os');
  const path = await import('node:path');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-ring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fake-cloudflared.sh');
  const lines = Array.from({ length: 15 }, (_, i) => `echo "log line ${i + 1}" >&2`).join('\n');
  fs.writeFileSync(stub, `#!/bin/sh\n${lines}\nexit 1\n`);
  fs.chmodSync(stub, '755');

  const details = await new Promise((resolve) => {
    startTunnel({
      localPort: 3000,
      binPath: stub,
      onClose: (_code, d) => resolve(d),
    });
  });

  const kept = details.recentOutput.split('\n');
  assert.strictEqual(kept.length, 10, 'Ring buffer should cap at 10 lines');
  assert.deepStrictEqual(kept, Array.from({ length: 10 }, (_, i) => `log line ${i + 6}`));
});

test('Tunnel passes --protocol http2 to cloudflared when requested', async (t) => {
  const { startTunnel } = await import('../src/tunnel.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  if (process.platform === 'win32') { t.skip('Shell script stub test skipped on Windows'); return; }
  const path = await import('node:path');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-proto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'fake-cloudflared.sh');
  fs.writeFileSync(stub, '#!/bin/sh\necho "ARGS:$@"\n');
  fs.chmodSync(stub, '755');

  const withHttp2 = await new Promise((resolve) => {
    startTunnel({ localPort: 3000, binPath: stub, protocol: 'http2', onClose: (_c, d) => resolve(d) });
  });
  assert.match(withHttp2.recentOutput, /--protocol http2/, 'http2 protocol must add --protocol http2 args');

  const without = await new Promise((resolve) => {
    startTunnel({ localPort: 3000, binPath: stub, onClose: (_c, d) => resolve(d) });
  });
  assert.doesNotMatch(without.recentOutput, /--protocol/, 'Default tunnel must not pass --protocol');
});

test('Proxy reaches self-signed HTTPS upstream when protocol is https:', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-https-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const backendPort = await findFreePort();
  const proxyPort = await findFreePort();

  const backend = https.createServer({
    key: fs.readFileSync(path.join(dir, 'key.pem')),
    cert: fs.readFileSync(path.join(dir, 'cert.pem'))
  }, (req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('secure-backend'); });
  await new Promise((r) => backend.listen(backendPort, '127.0.0.1', r));
  t.after(() => new Promise((r) => backend.close(r)));

  const { server: proxyServer } = createMasqueradeProxy({
    targetPort: backendPort,
    targetProtocol: 'https:',
    getPublicUrl: () => 'https://mock.trycloudflare.com'
  });
  await new Promise((r) => proxyServer.listen(proxyPort, '127.0.0.1', r));
  t.after(() => new Promise((r) => proxyServer.close(r)));

  const body = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${proxyPort}/`, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
  assert.equal(body.status, 200);
  assert.equal(body.data, 'secure-backend');
});

test('Tunnel retries once with backoff when cloudflared exits before a URL is found', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devhop-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'cloudflared-stub');
  // First run exits empty (quick-tunnel failure); second run prints a URL then exits.
  fs.writeFileSync(stub, `#!/bin/sh
if [ -f ${dir}/second ]; then
  echo "https://retry-test.trycloudflare.com"
else
  touch ${dir}/second
  echo "failed to request quick tunnel" >&2
  exit 1
fi
`);
  fs.chmodSync(stub, '755');

  const events = [];
  const handle = startTunnel({
    localPort: 3000,
    binPath: stub,
    onRetry: () => events.push('retry'),
    onUrl: (url) => events.push(`url:${url}`),
    onClose: (code, details) => events.push(`close:${code}:${details.urlFound}`)
  });
  t.after(() => handle.close());
  const result = await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (events.some((e) => e.startsWith('close:'))) { clearInterval(poll); resolve(events); }
    }, 100);
  });
  assert.ok(events.some((e) => e === 'retry'), 'must fire onRetry after first failure');
  assert.ok(events.some((e) => e.startsWith('url:https://retry-test.trycloudflare.com')), 'second attempt must surface a URL');
  assert.ok(events.some((e) => e.startsWith('close:0:true')), 'must close cleanly after successful retry');
});

test('Invalid explicit target errors instead of silently auto-detecting', async () => {
  const { run } = await import('../src/cli.js');
  const originalError = console.error;
  const originalExit = process.exit;
  const output = [];
  console.error = (...a) => output.push(a.join(' '));
  process.exit = (code) => { throw new Error(`exit:${code}`); };
  try {
    await run(['99999']);
    assert.fail('must not reach tunnel startup');
  } catch (err) {
    assert.match(err.message, /exit:1/);
  } finally {
    console.error = originalError;
    process.exit = originalExit;
  }
  assert.match(output.join('\n'), /Invalid target: "99999"/);
});
