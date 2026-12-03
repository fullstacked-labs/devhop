import { randomUUID } from 'node:crypto';

export const API_TOKEN_ENV = 'DEVHOP_CLOUDFLARE_API_TOKEN';
export const REQUIRED_PERMISSIONS = 'account Cloudflare Tunnel Write, zone Zone Read, and zone DNS Write';
const API = 'https://api.cloudflare.com/client/v4';
const API_TIMEOUT_MS = 8000;
const PERMISSION_ERRORS = new Set([10000, 10001, 9109]);

function cloudflareError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function namedTunnelResources({ hostname, apiToken, localUrl, signal }) {
  let recordsPath;
  let tunnelPath;
  let recordId;

  async function request(method, endpoint, operation, body, hint = '') {
    const permission = endpoint.startsWith('/zones?') ? 'zone Zone Read'
      : endpoint.startsWith('/zones/') ? 'zone DNS Write' : 'account Cloudflare Tunnel Write';
    const failed = () => cloudflareError('CLOUDFLARE_SETUP_FAILED', `Cloudflare could not ${operation}.${hint}`);
    const denied = () => cloudflareError('CLOUDFLARE_PERMISSIONS',
      `Cloudflare denied access to ${operation}. Check that ${API_TOKEN_ENV} is valid and grants ${permission}.`);
    let response;
    try {
      response = await fetch(API + endpoint, {
        method,
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw failed();
    }
    if (method === 'DELETE' && response.status === 404) {
      await response.body?.cancel();
      return;
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      // Some HTTP failures arrive as HTML rather than the API's JSON envelope.
    }
    if (response.status === 401 || response.status === 403
      || payload?.errors?.some(({ code }) => PERMISSION_ERRORS.has(code))) {
      throw denied();
    }
    if (!response.ok || !payload?.success) throw failed();
    return payload.result;
  }

  async function findZone() {
    const labels = hostname.split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      signal.throwIfAborted();
      const name = labels.slice(i).join('.');
      const params = new URLSearchParams({ name, status: 'active' });
      const zones = await request('GET', `/zones?${params}`, 'look up the DNS zone');
      const matching = zones.filter((zone) => zone.name === name && zone.status === 'active');
      if (matching.length > 1) {
        throw cloudflareError('CLOUDFLARE_SETUP_FAILED',
          'More than one active Cloudflare zone matched. Scope the API token to the intended account.');
      }
      if (matching.length === 1) return matching[0];
    }
    throw cloudflareError('CLOUDFLARE_PERMISSIONS',
      `No active Cloudflare zone is visible for this hostname. Check the hostname and grant ${API_TOKEN_ENV} zone Zone Read.`);
  }

  return {
    async provision() {
      const zone = await findZone();
      signal.throwIfAborted();
      const tunnels = `/accounts/${encodeURIComponent(zone.account.id)}/cfd_tunnel`;
      const tunnel = await request('POST', tunnels, 'create the tunnel', {
        name: `devhop-${randomUUID()}`, config_src: 'cloudflare',
      });
      tunnelPath = `${tunnels}/${encodeURIComponent(tunnel.id)}`;
      signal.throwIfAborted();
      const token = tunnel.token ?? await request('GET', `${tunnelPath}/token`, 'get the connector token');
      if (typeof token !== 'string' || !token.trim()) {
        throw cloudflareError('CLOUDFLARE_SETUP_FAILED', 'Cloudflare returned no connector token for the new tunnel.');
      }
      signal.throwIfAborted();
      await request('PUT', `${tunnelPath}/configurations`, 'configure the tunnel', {
        config: { ingress: [{ hostname, service: localUrl }, { service: 'http_status:404' }] },
      });
      signal.throwIfAborted();
      recordsPath = `/zones/${encodeURIComponent(zone.id)}/dns_records`;
      const record = await request('POST', recordsPath, 'create the DNS record', {
        type: 'CNAME', name: hostname, content: `${tunnel.id}.cfargotunnel.com`, proxied: true, ttl: 1,
      }, ' Use a hostname without an existing address or CNAME record and try again.');
      recordId = record.id;
      return token;
    },
    async remove(connectorStarted) {
      const deleteRecord = recordId && request('DELETE', `${recordsPath}/${encodeURIComponent(recordId)}`, 'remove the DNS record');
      const deleteTunnel = tunnelPath && (async () => {
        if (connectorStarted) {
          // Cloudflare can retain stale connections after a forced local stop.
          try { await request('DELETE', `${tunnelPath}/connections`, 'remove tunnel connections'); } catch {
            // Still try to delete the tunnel, which may have no active connections.
          }
        }
        await request('DELETE', tunnelPath, 'remove the tunnel');
      })();
      const removed = await Promise.allSettled([deleteRecord, deleteTunnel]);
      if (removed.some(({ status }) => status === 'rejected')) {
        throw cloudflareError('CLOUDFLARE_CLEANUP_FAILED',
          'Cloudflare cleanup failed. Check the hostname’s DNS record and the devhop tunnel in Cloudflare.');
      }
    },
  };
}
