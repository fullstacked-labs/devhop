import { setTimeout as sleep } from 'node:timers/promises';

const PROBE_TIMEOUT_MS = 5000;
const DNS_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA']);

async function probePreview(url, timeoutMs, signal, fetchImpl) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    // Use the system resolver and stop at redirects, which can point outside the preview.
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'manual' });
    await response.body?.cancel();
    if (response.status < 500) return { status: 'ready' };
    return { reason: 'http', httpStatus: response.status };
  } catch (err) {
    return { reason: DNS_ERRORS.has((err.cause ?? err).code) ? 'dns' : 'connection' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function* watchPreview(url, {
  timeoutMs = 60000,
  intervalMs = 1000,
  lateIntervalMs = 5000,
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  const deadline = performance.now() + timeoutMs;
  let previous;
  let late = false;
  while (!signal?.aborted) {
    const remaining = Math.max(1, deadline - performance.now());
    const probeTimeout = late ? PROBE_TIMEOUT_MS : Math.min(PROBE_TIMEOUT_MS, remaining);
    const result = await probePreview(url, probeTimeout, signal, fetchImpl);
    if (signal?.aborted) return;
    if (result.status === 'ready') {
      yield result;
      return;
    }

    late = performance.now() >= deadline;
    const status = late ? 'timeout' : 'checking';
    const update = `${status}:${result.reason}:${result.httpStatus ?? ''}`;
    if (update !== previous) {
      previous = update;
      yield { status, ...result };
    }

    const delay = late ? lateIntervalMs : Math.min(intervalMs, deadline - performance.now());
    try {
      await sleep(delay, undefined, { signal });
    } catch (err) {
      if (!signal?.aborted) throw err;
    }
  }
}
