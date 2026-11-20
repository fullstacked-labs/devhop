import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { waitForEdge } from '../src/edge.js';

const url = 'https://example.trycloudflare.com';
const inspectUrl = `${url}/__devhop/inspect`;
const dnsError = (code) => Object.assign(new Error(code), { code });

describe('waitForEdge', () => {
  it('does not probe if the readiness budget expires during the initial grace period', async () => {
    let calls = 0;
    const result = await waitForEdge(url, {
      initialDelayMs: 5000,
      timeoutMs: 25,
      fetchImpl: async () => {
        calls += 1;
        return { status: 200 };
      }
    });

    assert.equal(result.ready, false);
    assert.equal(calls, 0);
    assert.ok(result.ms < 500);
  });

  it('aborts during the initial grace period without resolving the hostname', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = waitForEdge(url, {
      initialDelayMs: 5000,
      signal: controller.signal,
      fetchImpl: async () => {
        calls += 1;
        return { status: 200 };
      }
    });
    controller.abort();

    const settled = await result;
    assert.equal(settled.aborted, true);
    assert.equal(calls, 0);
    assert.ok(settled.ms < 500);
  });

  it('keeps polling through DNS failures and becomes ready only on HTTP 200', async () => {
    const failures = [dnsError('ENOTFOUND'), dnsError('EAI_AGAIN')];
    const seen = [];
    let calls = 0;
    const result = await waitForEdge(url, {
      timeoutMs: 2000,
      intervalMs: 5,
      fetchImpl: async (target) => {
        seen.push(target);
        if (calls < failures.length) throw failures[calls++];
        return { status: 200 };
      }
    });

    assert.equal(result.ready, true);
    assert.equal(result.reason, undefined);
    assert.equal(typeof result.ms, 'number');
    assert.deepEqual(seen, [inspectUrl, inspectUrl, inspectUrl]);
  });

  it('treats 530 as transient and a later 200 as ready', async () => {
    const statuses = [530, 530, 200];
    const result = await waitForEdge(url, {
      timeoutMs: 2000,
      intervalMs: 5,
      fetchImpl: async () => ({ status: statuses.shift() })
    });

    assert.equal(result.ready, true);
    assert.equal(statuses.length, 0);
  });

  it('does not accept a 404 as ready', async () => {
    let calls = 0;
    const result = await waitForEdge(url, {
      timeoutMs: 70,
      intervalMs: 10,
      fetchImpl: async () => {
        calls += 1;
        return { status: 404 };
      }
    });

    assert.equal(result.ready, false);
    assert.equal(result.reason, 'http');
    assert.ok(calls > 1);
    assert.ok(result.ms >= 50);
  });

  it('reports dns when the last failure was resolution', async () => {
    const result = await waitForEdge(url, {
      timeoutMs: 60,
      intervalMs: 10,
      fetchImpl: async () => {
        throw dnsError('ENOTFOUND');
      }
    });

    assert.equal(result.ready, false);
    assert.equal(result.reason, 'dns');
    assert.ok(result.ms >= 50);
    assert.ok(result.ms < 500);
  });

  it('reports network for transport failures', async () => {
    const result = await waitForEdge(url, {
      timeoutMs: 60,
      intervalMs: 10,
      fetchImpl: async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
    });

    assert.equal(result.ready, false);
    assert.equal(result.reason, 'network');
  });

  it('keeps retrying immediately failing probes until the deadline', async () => {
    let calls = 0;
    const result = await waitForEdge(url, {
      timeoutMs: 80,
      intervalMs: 20,
      fetchImpl: async () => {
        calls += 1;
        return { status: 530 };
      }
    });

    assert.equal(result.ready, false);
    assert.equal(result.reason, 'http');
    assert.ok(calls >= 3);
    assert.ok(result.ms >= 70);
    assert.ok(result.ms < 500);
  });

  it('bounds the whole wait even when a probe ignores its timeout', async () => {
    const started = Date.now();
    const result = await waitForEdge(url, {
      timeoutMs: 60,
      attemptTimeoutMs: 20,
      intervalMs: 5,
      fetchImpl: () => new Promise(() => {})
    });

    assert.equal(result.ready, false);
    assert.equal(result.reason, 'network');
    assert.ok(Date.now() - started < 500);
    assert.ok(result.ms >= 50);
  });

  it('aborts promptly while a probe is in flight', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const result = waitForEdge(url, {
      timeoutMs: 5000,
      intervalMs: 1000,
      signal: controller.signal,
      fetchImpl: () => new Promise(() => {})
    });
    setTimeout(() => controller.abort(), 25);

    const settled = await result;
    assert.equal(settled.ready, false);
    assert.equal(settled.aborted, true);
    assert.equal(settled.reason, undefined);
    assert.ok(Date.now() - started < 500);
  });

  it('aborts promptly while waiting between attempts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const result = waitForEdge(url, {
      timeoutMs: 10_000,
      intervalMs: 5000,
      signal: controller.signal,
      fetchImpl: async () => ({ status: 530 })
    });
    setTimeout(() => controller.abort(), 25);

    const settled = await result;
    assert.equal(settled.aborted, true);
    assert.ok(Date.now() - started < 500);
  });

  it('does not probe when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const result = await waitForEdge(url, {
      signal: controller.signal,
      fetchImpl: async () => {
        calls += 1;
        return { status: 200 };
      }
    });

    assert.equal(result.ready, false);
    assert.equal(result.aborted, true);
    assert.equal(calls, 0);
  });
});