# Framework smoke tests

Each fixture is a minimal app. `run.js` starts its dev server and checks it twice with
the headers cloudflared delivers (`Host`, `Origin`, `Referer` on a `*.trycloudflare.com`
name): straight to the dev server, then through devhop's proxy.

```bash
cd smoke/fixtures/vite-react && npm install   # one-time; the stub fixture needs no install
node smoke/run.js vite-react                  # from the repo root
```

Results land in `smoke-results/<fixture>.json`. Exit code 0 means every proxied check passed
and at least one direct check failed.

| Check | Passes when |
| --- | --- |
| `page` | `GET /` returns 200 and no "not allowed" / "Blocked request" text |
| `hmr` | the HMR WebSocket upgrade returns `101` |
| `update` | (proxied only) editing the source file sends a message matching `updatePattern` within 30 s |

`smoke.json` may list `warm` paths: requested once before the edit, so Vite has served the module that changes.

The control: if both direct checks pass, the framework does not need devhop and the claim
would be false, so the run fails. `"updatePatternVerified": false` in a `smoke.json` means
the pattern has not been confirmed against a real run yet.

## Canary

`node smoke/canary.js` runs the real thing end to end: it starts the stub server, runs
`bin/devhop.js <port> --json`, requires `allocated` first, then `ready` (75 s probe budget;
90 s allowed for the event), and asserts both carry the same URL and metadata, with
`edgeReady: true`. The first request after `ready` is the inspector page: it must return
200 immediately, with no retry, because `ready` already proved that route. A separate
single request checks the app through the tunnel. A `preview_timeout` is reported with
its `reason` and URL and fails the canary; the tunnel must still be running. The run
then sends SIGINT and expects `closed`.
The canary logs the time from `allocated` to `ready` or `preview_timeout`
separately from the total run time.

Startup, including a first-run cloudflared download, gets 120 s before the `allocated`
event. It needs network access.

trycloudflare has no SLA, so one red night is noise and two in a row are a signal. Don't make the
canary a required check.
