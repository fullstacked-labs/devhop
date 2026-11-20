import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const INSPECT_PATH = '/__devhop/inspect';
const MAX_WAIT_MS = 75_000;
const PROBE_TIMEOUT_MS = 10_000;
const RETRY_INTERVAL_MS = 1000;
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'EAI_NONAME']);
const ABORTED = { aborted: true };
const TIMED_OUT = { reason: 'network' };

// A tunnel URL exists before the name resolves through the local resolver.
// Asking public DNS can answer while the machine — and the phone's network —
// still cannot, so this probe deliberately uses the system resolver.
// Only the proxy's inspect page is requested, so the app is not hit, and a
// non-200 response means the edge has no usable route yet.
function probe(url, { signal }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'HEAD', signal, agent: false }, (res) => {
      resolve({ status: res.statusCode });
      res.destroy();
    });
    req.once('error', reject);
    req.end();
  });
}

async function attempt(fetchImpl, target, signal, timeoutMs) {
  const controller = new AbortController();
  let cancel;
  const cancellation = new Promise((resolve) => { cancel = resolve; });
  const onAbort = () => {
    cancel(ABORTED);
    controller.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  // Start before the request so DNS lookup, TLS and response headers all count.
  const timer = setTimeout(() => {
    cancel(TIMED_OUT);
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([cancellation, fetchImpl(target, { signal: controller.signal })]);
  } catch (err) {
    return { reason: DNS_CODES.has(err?.code) ? 'dns' : 'network' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Resolves `{ ready: true, ms }` once this machine reaches the preview URL, or
// `{ ready: false, ms, reason }` when the deadline passes; `reason` is the
// last failure class. An aborted wait resolves `{ ready: false, ms, aborted:
// true }` instead of throwing, so callers can drop it without reporting a
// timeout.
export async function waitForEdge(url, {
  timeoutMs = MAX_WAIT_MS,
  initialDelayMs = 0,
  intervalMs = RETRY_INTERVAL_MS,
  attemptTimeoutMs = PROBE_TIMEOUT_MS,
  signal,
  fetchImpl = probe
} = {}) {
  const started = performance.now();
  const target = `${url.replace(/\/$/, '')}${INSPECT_PATH}`;
  let reason = 'network';
  let nextProbeAt = initialDelayMs;

  for (;;) {
    const elapsed = performance.now() - started;
    if (signal?.aborted) return { ready: false, ms: elapsed, aborted: true };
    const remaining = timeoutMs - elapsed;
    if (remaining <= 0) return { ready: false, ms: elapsed, reason };
    if (elapsed < nextProbeAt) {
      try {
        await delay(Math.ceil(Math.min(nextProbeAt - elapsed, remaining)), undefined, { signal });
      } catch (err) {
        if (!signal?.aborted) throw err;
      }
      continue;
    }

    const outcome = await attempt(fetchImpl, target, signal, Math.min(remaining, attemptTimeoutMs));
    const ms = performance.now() - started;
    if (outcome === ABORTED || signal?.aborted) return { ready: false, ms, aborted: true };
    const left = timeoutMs - ms;
    if (outcome.status === 200 && left > 0) return { ready: true, ms };
    reason = outcome.reason ?? (outcome.status === 200 ? 'network' : 'http');
    if (left <= 0) return { ready: false, ms, reason };
    nextProbeAt = ms + intervalMs;
  }
}