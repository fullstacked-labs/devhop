import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CLOUDFLARED_VERSION, downloadCloudflared } from './cloudflared.js';
import { API_TOKEN_ENV, namedTunnelResources } from './cloudflare.js';

export function cloudflaredEnv(token) {
  const { [API_TOKEN_ENV]: _apiToken, ...env } = process.env;
  // The account credential is only for API requests. cloudflared gets the connector credential.
  return token ? { ...env, TUNNEL_TOKEN: token } : env;
}

export function getBinPath() {
  if (process.env.DEVHOP_CLOUDFLARED) return process.env.DEVHOP_CLOUDFLARED;
  const isWin = process.platform === 'win32';
  const binName = isWin ? 'cloudflared.exe' : 'cloudflared';

  const cacheDir = process.env.XDG_CACHE_HOME
    ? path.join(process.env.XDG_CACHE_HOME, 'devhop', 'bin')
    : path.join(os.homedir(), '.cache', 'devhop', 'bin');

  // Versioned so bumping the pin fetches the new binary instead of reusing an old one.
  return path.join(cacheDir, CLOUDFLARED_VERSION, binName);
}

export async function ensureBinary(onProgress) {
  const binPath = getBinPath();

  if (process.env.DEVHOP_CLOUDFLARED) {
    if (!fs.existsSync(binPath)) {
      throw new Error(`DEVHOP_CLOUDFLARED points to ${binPath}, which does not exist.`);
    }
    return binPath;
  }

  // If binary exists and is valid (> 1MB), reuse it
  if (fs.existsSync(binPath)) {
    try {
      const stat = fs.statSync(binPath);
      if (stat.size > 1024 * 1024) {
        return binPath;
      }
      // If corrupted / 0-byte, remove and redownload
      fs.unlinkSync(binPath);
    } catch (_) {}
  }

  const dir = path.dirname(binPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Atomic download to .tmp file to prevent corrupt cache on interrupt
  const tempPath = `${binPath}.tmp-${Date.now()}`;
  if (onProgress) onProgress('Downloading cloudflared binary (one-time setup)...');

  try {
    await downloadCloudflared(tempPath);
    fs.renameSync(tempPath, binPath);
    try { fs.chmodSync(binPath, '755'); } catch (_) {}
    removeOldVersions(path.dirname(dir));
    return binPath;
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw new Error(`Failed to install cloudflared: ${err.message}`);
  }
}

// Older pins sit next to the current one as <version>/ directories; releases
// before 0.2 cached an unversioned binary directly in the cache root.
//
// Best-effort: a stale directory we cannot delete must not fail an install that
// already succeeded.
export function removeOldVersions(cacheRoot) {
  for (const legacy of ['cloudflared', 'cloudflared.exe']) {
    try { fs.unlinkSync(path.join(cacheRoot, legacy)); } catch (_) {}
  }
  try {
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d{4}\.\d+\.\d+$/.test(entry.name) && entry.name !== CLOUDFLARED_VERSION) {
        fs.rmSync(path.join(cacheRoot, entry.name), { recursive: true, force: true });
      }
    }
  } catch (_) {}
}

// Quick-tunnel creation fails intermittently; one retry fixes most first-run failures.
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 2000;
// How long cloudflared gets to exit after SIGTERM before it is killed.
const KILL_GRACE_MS = 500;

export function startTunnel({ localPort, binPath, protocol, onUrl, onLocation, onError, onClose, onRetry, named }) {
  const tunnelArgs = ['tunnel', '--no-autoupdate'];
  if (!named) tunnelArgs.push('--url', `http://127.0.0.1:${localPort}`);
  if (protocol === 'http2') {
    tunnelArgs.push('--protocol', 'http2');
  }
  if (named) tunnelArgs.push('run');

  let attempt = 0;
  let current = null;
  let manualClose = false;
  let lastLocation = null;

  function launch() {
    attempt += 1;
    const child = spawn(binPath, tunnelArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cloudflaredEnv(named?.token),
    });

    let urlFound = Boolean(named);
    const recentOutput = [];
    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line || manualClose) return;
      if (named) {
        // A named connector may log credentials. Only consume its edge location.
        if (line.includes(named.token) || !line.includes('Registered tunnel connection')) return;
      } else {
        recentOutput.push(line);
        if (recentOutput.length > 10) recentOutput.shift();
      }
      const locMatch = line.match(named ? /\blocation=([A-Z]{3}(?:\d{2})?)\b/i : /location=([A-Z0-9]+)/i);
      if (locMatch && onLocation) {
        const loc = locMatch[1].toUpperCase();
        if (loc !== lastLocation) {
          lastLocation = loc;
          onLocation(loc);
        }
      }
      if (!urlFound) {
        const urlMatch = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (urlMatch) {
          urlFound = true;
          if (onUrl) onUrl(urlMatch[0]);
        }
      }
    };

    // A pipe read can end mid-line, so match on complete lines only.
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', handleLine);
    }

    if (named) child.once('spawn', () => { if (!manualClose) onUrl?.(named.url); });
    child.on('error', (err) => {
      if (!manualClose && onError) {
        const error = named ? new Error('Could not launch the named tunnel connector. Check cloudflared with npx devhop --doctor.') : err;
        onError(error, { recentOutput: recentOutput.join('\n'), urlFound });
      }
    });

    child.on('close', (code, signal) => {
      if (manualClose) return;
      if (!urlFound && attempt < MAX_ATTEMPTS) {
        if (onRetry) onRetry(attempt);
        setTimeout(() => { if (!manualClose) launch(); }, RETRY_DELAY_MS);
        return;
      }
      if (onClose) onClose(code, { recentOutput: recentOutput.join('\n'), urlFound, signal });
    });

    current = child;
  }

  launch();

  return {
    // Resolves once cloudflared has exited. A caller that exits right after
    // close() would cancel a SIGKILL timer, so it has to wait for this.
    close: () => new Promise((resolve) => {
      manualClose = true;
      const child = current;
      // No pid means the spawn itself failed, so no 'exit' event will come.
      if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) {}
      }, KILL_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch (_) {}
    })
  };
}

export function startNamedTunnel({ hostname, apiToken, ...options }) {
  const stop = new AbortController();
  const resources = namedTunnelResources({
    hostname, apiToken, localUrl: `http://127.0.0.1:${options.localPort}`, signal: stop.signal,
  });
  let connector;
  let closing;
  const setup = resources.provision().then((token) => {
    if (!stop.signal.aborted) {
      connector = startTunnel({ ...options, named: { url: `https://${hostname}`, token } });
    }
  }).catch((err) => {
    if (!stop.signal.aborted) {
      const error = typeof err.code === 'string' && err.code.startsWith('CLOUDFLARE_') ? err
        : new Error('Could not provision a named tunnel. Check the Cloudflare zone and rerun devhop.');
      options.onError?.(error);
    }
  });
  return {
    close() {
      stop.abort();
      // Wait for the current API call so cleanup can use the ID it returns.
      closing ??= setup.then(async () => {
        await connector?.close();
        await resources.remove(Boolean(connector));
      });
      return closing;
    },
  };
}
