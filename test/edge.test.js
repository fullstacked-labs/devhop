import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchPreview } from '../src/edge.js';

const url = 'https://example.trycloudflare.com';

async function updates(options) {
  const results = [];
  for await (const update of watchPreview(url, options)) results.push(update);
  return results;
}

test('reports local DNS failures separately from HTTP failures and keeps checking the URL', async () => {
  const probes = [];
  const results = await updates({
    intervalMs: 1,
    fetchImpl: async (target, options) => {
      probes.push([target, options.redirect]);
      if (probes.length <= 2) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
      return { status: probes.length === 3 ? 502 : 200 };
    },
  });
  assert.deepEqual(probes, Array.from({ length: 4 }, () => [url, 'manual']));
  assert.deepEqual(results, [
    { status: 'checking', reason: 'dns' },
    { status: 'checking', reason: 'http', httpStatus: 502 },
    { status: 'ready' },
  ]);
});

test('times out a stuck request and can recover after the startup deadline', async () => {
  let probes = 0;
  const results = await updates({
    timeoutMs: 0,
    intervalMs: 1,
    lateIntervalMs: 1,
    fetchImpl: async (_target, { signal }) => {
      if (++probes === 1) {
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return { status: 200 };
    },
  });
  assert.equal(probes, 2);
  assert.deepEqual(results.at(-2), { status: 'timeout', reason: 'connection' });
  assert.deepEqual(results.at(-1), { status: 'ready' });
});

test('aborting the readiness watcher cancels its next probe', async () => {
  let probes = 0;
  const controller = new AbortController();
  for await (const update of watchPreview(url, {
    signal: controller.signal,
    fetchImpl: async () => { probes++; return { status: 530 }; },
  })) {
    assert.deepEqual(update, { status: 'checking', reason: 'http', httpStatus: 530 });
    controller.abort();
  }
  assert.equal(probes, 1);
});
