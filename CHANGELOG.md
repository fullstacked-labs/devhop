# Changelog

## Unreleased

### Breaking
- `--json` now emits `allocated` as soon as cloudflared prints the tunnel URL, and `ready` only after devhop confirms the route from this machine. Before, `ready` also meant the URL was allocated, and it could fire while the hostname still failed to resolve. Scripts that need the URL immediately should read `allocated`; scripts that waited for `ready` keep its readiness meaning but must handle `preview_timeout`. `ready` keeps its fields and now always carries `edgeReady: true`; when the route is not verified within 75 seconds, `preview_timeout` carries `url` and `reason` (`dns`, `http` or `network`) and the tunnel stays open on the same URL. No flags were added.

### Fixed
- The readiness probe uses the system resolver and requires HTTP 200 from `HEAD /__devhop/inspect`, without transferring the inspector page. It no longer bypasses local DNS by querying public resolvers.
- `localhost:80`, `[::1]:80` and other explicit port-80 hosts parse as port 80 instead of being rejected. The URL parser drops an explicit default port, so the target looked like a bare hostname.
- Fatal exits from an uncaught exception or a tunnel start failure now wait for cloudflared to exit, including the SIGKILL fallback, as signal shutdown already did. A repeated signal during shutdown no longer runs cleanup twice.
- If cloudflared exits unexpectedly after allocating a URL, devhop reports `TUNNEL_EXITED` and returns a nonzero status even when the child exits with status 0.
- A WebSocket handshake closes promptly if the dev server disconnects before sending headers.
- Proxy redirects preserve query strings and fragments even without a path. Cookie and CORS rewrites leave non-loopback hostnames such as `localhost.example.com` alone.

### Changed
- After printing the URL, devhop waits five seconds before its first readiness probe to avoid looking up a newly allocated hostname too early. The delay is part of the existing 75-second budget; readiness still requires HTTP 200 through the system resolver.
- The dashboard shows the URL immediately and keeps the QR code hidden while the route is checked from this machine, saying DNS can take about a minute and the URL will not change. It reports the Cloudflare edge connection separately. On a pass, the QR code prints with a message scoped to this machine — the dev server app and the phone's DNS are not verified. If the check still fails after 75 seconds, it says whether DNS, the HTTP response or the connection failed, keeps the tunnel open on the same URL, and prints the QR code unless `--no-qr` was passed, telling the user their phone can try because it may use a different resolver and to reopen the same URL if the first try fails.

## 0.3.0

### Fixed
- The tunnel URL and edge location are recognised when cloudflared's output is split mid-line; before, devhop could stay connected without ever showing the URL.
- When a phone disconnects mid-response (SSE, HMR, a large download), devhop now closes its request to the dev server instead of leaving the stream open.
- A refused WebSocket upgrade now forwards the dev server's response body, not just its headers.
- A wrong target scheme now gets the promised hint: `https:` pointing at a plain-HTTP server suggests `http://`, and `http:` pointing at a TLS server suggests `https://`.
- IPv6 targets such as `[::1]:3000` connect; the brackets were being kept in the host name. `::` is treated like `0.0.0.0`.
- The cloudflared download gives up after 30 seconds without data and says what to check, instead of hanging.
- `--doctor` reports a missing `DEVHOP_CLOUDFLARED` path instead of saying cloudflared "isn't downloaded yet".
- Failing to delete an old cloudflared version no longer fails an install that succeeded.
- The README demo images load on the npm page.
- When devhop is stopped by a signal it now waits for cloudflared to exit, and kills it after half a second if it ignores SIGTERM. Before, it exited at once and a cloudflared that ignored SIGTERM kept running. The `closed` JSON event is now emitted after cloudflared has exited.
- The local proxy now takes its port from the OS instead of probing for a free one first, which removes a window where another process could grab the port. If the proxy cannot start, devhop reports `PROXY_START_FAILED`.

### Changed
- Unknown options and more than one target are now an `INVALID_ARGUMENT` error instead of being ignored. `npx devhop 3000 --jsno` used to run as `npx devhop 3000`, and `npx devhop 3000 4000` silently used 3000.
- The README and `llms.txt` now say that upstream HTTPS certificates are not verified for any host, so self-signed certificates work; point devhop only at servers you trust.

### Removed
- The hidden `--gateway` transport. It was experimental, and its relay dropped
  request bodies and refused phone WebSocket upgrades (`REFACTOR.md` G1–G2).
  The code and tests are quarantined under `experimental/gateway/`; the flag now
  exits with a `GATEWAY_UNAVAILABLE` error.

## 0.2.0

### Breaking
- Requires Node.js 20 or newer.

### Added
- `--json` now emits structured events (`ready`, `reconnecting`, `error` with stable codes, `closed`) for agents and scripts. The existing `ready` fields are unchanged; it gains `inspectUrl` and `edgeReady`.
- `--doctor` prints paste-able diagnostics for bug reports (`--doctor --json` for a machine-readable version).
- Agent Skills `SKILL.md` at `skills/devhop/SKILL.md`.
- Dashboard warns that the tunnel URL is public.
- Nightly framework smoke matrix: Next.js 16, Vite, Nuxt, SvelteKit and Astro, plus a real-tunnel canary.

### Changed
- devhop waits until Cloudflare answers through the tunnel before showing the URL and QR code. A fresh quick tunnel can return HTTP 530 for several seconds, so a scan right away used to land on an error page. If Cloudflare still hasn't answered after 20 seconds, the URL is shown with a warning.
- cloudflared is pinned and its SHA-256 is checked on download, and the `cloudflared` npm dependency is gone (no install scripts). `DEVHOP_CLOUDFLARED` points at your own binary.
- Auto-detect checks port 4200 (Angular) and no longer checks 30178.

### Fixed
- The "Quick-tunnel setup failed — retrying once" message now prints instead of the generic reconnect message.

### Removed
- Keyboard shortcuts and clipboard copy.
