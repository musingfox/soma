# jobs-window

A native macOS window that lists soma's jobs live: one NSWindow whose content is a LoomView showing `jobs.loom`, compiled at launch, fed by soma's web WebSocket (`/socket`, `src/adapters/web/index.ts`). It reads the `job {card, state, fingerprint?}` messages soma sends for every job on connect and on each change, and sends nothing: it has no buttons. First milestone of the card `loom-host-surface`; see ARCHITECTURE.md, "Decided 2026-12-04".

Loom comes from the checkout at `/Users/nickhuang/workspace/Loom` (a SwiftPM path dependency on LoomCore, LoomCompiler and LoomUI).

## Build and run

```sh
swift build
SOMA_JOBS_LOGIN=dev@jobs-window "$(swift build --show-bin-path)/JobsWindow"
```

- `SOMA_JOBS_URL`: the WebSocket, `ws://127.0.0.1:8797/socket` by default.
- `SOMA_JOBS_LOGIN`: sent as `Tailscale-User-Login`. A serve-mode soma requires that header; `tailscale serve` sets it in front of prod, so only a dev soma is reached with the client setting it itself.
- `SOMA_JOBS_SHOT`: a PNG path; on `kill -USR1 <pid>` the app writes its own window there, which works from a shell without Screen Recording access (the display must be awake).

The window shows the last list while it reconnects, retrying after 1 s and doubling up to 30 s, and starts the list afresh on each connection.

## A dev soma it can reach

soma's web page has two modes ("Configuration", `web`, in ARCHITECTURE.md). The tailnet-IP mode refuses loopback, so a dev soma on this Mac runs serve mode with its own loopback address as the origin, which makes the Host a plain client sends the one soma checks:

```json
"web": { "port": 8797, "origin": "https://127.0.0.1:8797", "login": "dev@jobs-window" }
```

Never point it at prod's port 8790 with a forged login.

## The document

`Sources/JobsWindow/Resources/jobs.loom` is the window; its slots are the contract: `jobs` (`[{card, state, fingerprint?}]`), `connection` (`connecting`, `open` or `closed`) and `server`. The app runs it at trust `user`, so check and test it there:

```sh
cd Sources/JobsWindow/Resources
loomc check . --trust user
loomc test jobs.loom --trust user
```

`npm test` does not run these.
