# ModelSwap

OpenCode plugin that swaps the model loaded in a remote `llama-server` (llama.cpp)
whenever you pick a model via `/models`. A tiny HTTP control service on the GPU box
owns the llama-server lifecycle; **every `.bat` file in its models directory becomes
a selectable OpenCode model** — the server is the source of truth, no static model map.

```
opencode (/models pick) ──event──► ModelSwap plugin ──POST /swap──► control service (Windows :8790)
        ▲                                                        │ taskkill old llama-server
        │                                                        ▼ run <model>.bat detached
        ├── chat + direct readiness probe ──────────────► llama-server (:8080)
        └──────────── ctx.provider.transform ◄── GET /models ◄── poll :8080/health until ready
```

## How it works

1. **Discovery.** At startup and every `refreshMs` the plugin fetches `GET /models`
   from the control service. Each entry is one `.bat` file; metadata (context size,
   output limit, vision, display alias) is parsed from the bat itself. The plugin
   publishes the list to OpenCode via `ctx.provider.transform` +
   `editor.models.set("llama.cpp", models)` and calls `ctx.provider.reload()` when
   the inventory changes. Adding/removing a `.bat` on Windows shows up in `/models`
   automatically — no config edits.
2. **Swap.** On `session.model.selected` (provider = `llama.cpp`) the plugin checks
   idempotency (`GET /status`: already active + ready + verified alias → no-op),
   otherwise `POST /swap {model}`, then polls `/status` until
   `ready && loadedModel === <the bat's --alias>` or `readyTimeoutMs`. Pushover
   notifies success, failure, and timeout.
3. **Offline safety.** If the box is unreachable, the plugin keeps the last known
   inventory (before first success: the static models in `opencode.json`) so
   `/models` is never wiped. It logs and sends one Pushover notification per outage.

## Requirements

- OpenCode (V2) with a provider id `llama.cpp` pointing at the llama-server base URL
  (e.g. `http://192.168.2.3:8080/v1`).
- Windows box: Python 3 (stdlib only — no pip deps), port `8790` reachable from the
  OpenCode machine (firewall allow-rule for TCP 8790).

## Windows side setup

1. Copy the `windows/` directory to the box, e.g. `C:\modelswap\`.
2. Put one `.bat` per model config in `C:\modelswap\models\`. The **filename (without
   `.bat`) is the OpenCode model id**. Conventions:
    - Use paths relative to the models folder (the service runs each bat with
      that folder as its working directory); different configs may use different
      llama-server versions, so each bat is self-contained.
    - Bind `--host 0.0.0.0` (recommended): the service probes `127.0.0.1:8080`,
      so a specifically-bound IP makes it report `serverUp: false`. The plugin's
      direct readiness probe copes with that, but an accurate `/status` is nicer
      (see "Direct readiness probe" below).
   - Give each bat a **unique** `--alias` — it is what `/v1/models` reports and what
     the plugin verifies after each swap. It also becomes the model's display name.
   - Files starting with `_` are ignored by the service (use for templates).
   - See `windows/models/_template.bat` and `windows/models/README.md`.
3. Copy `config.example.json` to `config.json`; set `port`, `models_dir`, and
   `token` (same token as on the OpenCode side; optional `default_model` auto-loads
   at service start).
4. Add a Windows Firewall LAN allow-rule for TCP 8790 (inbound, private/LAN scope).
5. Run `install-task.ps1` (register an *At log on* scheduled task running
   `run-loop.bat`, which restarts the service on crash).
6. Verify: `curl http://<box>:8790/health` → `{"ok": true}`.

### Control service API

| Method | Path     | Returns                                                        | Auth |
|--------|----------|----------------------------------------------------------------|------|
| GET    | `/health`| `{ok:true}`                                                    | no   |
| GET    | `/status`| `{active, ready, serverUp, loadedModel, pid, state, message}`  | yes  |
| GET    | `/models`| `[{name, bat, alias, ctxSize, output, vision}]`                | yes  |
| POST   | `/swap`   | `202 {started:true, model}` (body: `{"model":"<id>"}`)         | yes  |

Auth = `Authorization: Bearer <token>`.

## OpenCode side setup

1. Install deps (type-checking only; the plugin runs from TS source):
   ```sh
   cd /path/to/modelswap && npm install
   ```
2. Register the plugin in your global `~/.config/opencode/opencode.json`:
   ```jsonc
   {
     "model": "llama.cpp/qwen38_vision_64kt",   // any discovered id (a bat name)
     "plugins": [
       {
         "package": "/path/to/modelswap",
         "options": {
           "providerID": "llama.cpp",
           "controlUrl": "http://192.168.2.3:8790",
           "tokenFile": "/path/to/modelswap/.env",  // KEY=VALUE file with MODELSWAP_TOKEN
           "refreshMs": 60000,
           "readyTimeoutMs": 180000,
           "pollMs": 1500,
           "pushoverToken": "...",   // optional; success/failure notifications
           "pushoverUser": "..."
         }
       }
     ]
   }
   ```
3. The token is resolved in this order: option `token` → env var
   `MODELSWAP_TOKEN` → file pointed to by `tokenFile`.
4. Restart OpenCode. `/models` should now list the bats from the Windows box.
   Pick one → the box swaps, and Pushover confirms once the exact alias is verified.

### Options reference

| Option           | Default     | Description                                              |
|------------------|-------------|----------------------------------------------------------|
| `providerID`     | `llama.cpp` | Provider whose model list is managed                     |
| `controlUrl`     | — (required)| Control service base URL                                 |
| `providerBaseUrl` | read from opencode.json | llama-server endpoint OpenCode uses for chat (e.g. `http://192.168.2.3:8080/v1`); target of the gate's direct readiness probe |
| `token`          | env fallback| Bearer token for the control service                     |
| `tokenFile`      | —           | Path to a `KEY=VALUE` file containing `MODELSWAP_TOKEN`  |
| `refreshMs`      | `60000`     | Discovery refresh interval                               |
| `readyTimeoutMs` | `180000`    | Max wait for a swap to become ready                      |
| `pollMs`         | `1500`      | `/status` poll interval during a swap                    |
| `gateMode`       | `passthrough` | When the exact model can't be guaranteed (service unreachable, unmanaged model, failed/timed-out swap): `passthrough` warns and lets the prompt go to whatever is loaded; `strict` aborts instead |
| `staticConfigPath` | `~/.config/opencode/opencode.json` | Config whose static provider models are published as the offline rescue list until the first successful discovery |
| `pushoverToken`  | env fallback| Pushover API token (notifications disabled if absent)    |
| `pushoverUser`   | env fallback| Pushover user key                                        |

The static `provider.llama.cpp.models` list in `opencode.json` is only an **offline
fallback**: live discovery always replaces it. Keep it in sync with your bats so
`/models` still works while the box is down.

### Direct readiness probe (loopback-blind services)

The control service probes llama-server on loopback by default. If your server
binds a specific LAN IP instead of `0.0.0.0`, that probe always fails and the
service reports `serverUp: false` even though the server is perfectly reachable.
The gate handles this: whenever the service can't confirm readiness, it probes
the provider endpoint OpenCode itself uses for chat (`GET {baseURL}/models`) and
treats a matching alias as ready — no swap, no stall. Set `providerBaseUrl` to
override where that probe goes (by default it is read from
`provider.<providerID>.options.baseURL` in opencode.json).

## TUI integration

The plugin ships a TUI part (`./tui` export — `src/tui.ts`, loaded automatically
next to the server part). It talks to the same control service and adds:

- **Footer status line** — `modelswap: <active> ✓` (ready),
  `modelswap: swapping → <active>…` (in flight), `modelswap: offline`
  (service unreachable). Polls `/status` every 5 s; when the service can't
  confirm the server it falls back to a direct probe of the provider endpoint,
  so a loopback-blind service never shows a false ✗.
- **`/swap [model]`** — request a swap from the prompt. With no argument it
  opens a picker dialog listing every managed model (alias · ctx · vision).
  It waits until the exact alias is verified loaded (service `/status` or
  direct probe) and reports via toast.
- **`/ms-status`** — detailed status dialog: service state, active model,
  loaded alias, plus what llama-server reports directly.

Implementation notes (OpenCode 2.3.x hosts): the TUI part is deliberately a
plain `.ts` file with **no JSX syntax** — the host transpiles it with Bun,
whose default TSX transform resolves the `react/jsx-runtime` module, which is
not installed here, so a `.tsx` file fails to import and silently disappears.
The footer element is instead built by calling `jsx()` directly from
`@opentui/solid/jsx-runtime`. Likewise, no solid-js signals are used: slot
claims are rendered by the host realm (`createComponent` under the host's
Solid root) and only once per claim creation, so signals written by the plugin
are never tracked there — status changes dispose the previous claim and
register a fresh one whose closure captures the current text.

## CLI

`bin/modelswap-swap.sh` is a standalone bash workhorse (curl + jq) for
terminals — it works even when OpenCode is down:

```sh
modelswap-swap.sh --list              # managed models (name, alias, ctx, vision)
modelswap-swap.sh --status            # service state + what llama-server serves
modelswap-swap.sh <model-id>          # swap and wait until the alias is verified
```

Configuration via environment overrides: `MODELSWAP_CONTROL_URL`,
`MODELSWAP_TOKEN_FILE` (KEY=VALUE file with `MODELSWAP_TOKEN`),
`MODELSWAP_BASE_URL` (direct-probe target), `MODELSWAP_READY_TIMEOUT_S`.

## Development

```sh
npm run typecheck   # tsc --noEmit (checked against real @opencode/plugin types)
node test/smoke.ts  # end-to-end logic test vs a mock control service (Node >= 23.6)
```

The smoke test covers: rescue-seed publish + discovery, idempotent selection (no
redundant swap), swap with exact-alias verification, manual-start skip (loaded
alias match → no swap), unmanaged-model passthrough, inventory-change reload,
gate passthrough vs strict abort when the service is unreachable, and the
unreachable-box static rescue list.
