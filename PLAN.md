# ModelSwap — Plan & Progress Tracker

> **Purpose:** Remotely swap the model loaded in `llama-server` on a Windows 11 box
> (`192.168.2.3`) from this Linux machine, triggered automatically when a model is
> selected in OpenCode via `/models`.

## ⚠️ How to use this file (standing rule)

**At the start of EVERY new activity/session:**
1. Read this whole file top-to-bottom.
2. Identify the current phase and the next unchecked `- [ ]` item(s).
3. Re-verify the **Reference** values below still match reality (port, token, provider id, bat names) before coding.
4. Do NOT skip ahead; complete items in order unless a dependency forces otherwise.
5. Tick `- [x]` as each item is genuinely done and verified.
6. If you hit an issue that changes the design, **update this file first** (edit the affected section + add a row to the **Change log**), then continue.

Status: `COMPLETE` — Phases 0–4 done. System live on the LAN, E2E verified (user-confirmed), published as private GitHub repo `charliedunne/modelswap`. Phase 4 polish committed: `/swap` + `/ms-status` TUI commands (footer dropped — see change log), CLI script, README/example-bat docs; `/swap` + `/ms-status` verified live on OpenCode 2.3.2.

**Update (2026-12-02, after clean restart):** the Phase 4 TUI part silently disappeared after a clean restart — no footer, no `/swap`, no `/ms-status`. Root cause (now fixed): `src/tui.tsx` used JSX syntax, and the host (OpenCode 2.3.2 compiled binary) transpiles the module with Bun defaults — `react/jsx-runtime` is not installed, so the import failed and the plugin was silently dropped (`plugins=14` = builtins only; the one-time startup toast was easy to miss; no log line exists for the import-failure path). Fix: `src/tui.tsx` → `src/tui.ts`, no JSX syntax anywhere.

**Further (same day):** the fix above was not enough for the footer — slot claims are rendered by the host realm via `createComponent`, but the claim's render function executes in the plugin's own realm, where no renderer context exists, so `jsx()` throws `No renderer found` and the host's PluginBoundary swallows it. `home.footer.status` was therefore dropped entirely; the TUI part now registers only host-realm features: `/swap [model]` (picker dialog + wait-for-alias-verified + toasts) and `/ms-status` (status dialog). The footer can be added back if a future host makes slot rendering realm-safe. `package.json` pins `@opencode/plugin` to `2.3.2` (matches the runtime); `solid-js` is declared as a direct dependency (imported by `@opencode/plugin/tui`'s solid.js in plain Node).

---

## 1. Goal & problem

- A Windows 11 machine runs `llama-server` (llama.cpp) at `http://192.168.2.3:8080/v1`.
- It can only hold **one** model in memory at a time.
- OpenCode has several model IDs that all point at the **same** base URL; the only
  thing that differs is which `.gguf` is loaded in `llama-server`.
- Today the user physically accesses the Windows box to swap models manually.
- **Want:** selecting a different model in OpenCode (`/models`) automatically swaps the
  model on the Windows box — no manual step.

## 2. Locked-in decisions

| # | Decision | Choice |
|---|----------|--------|
| 1 | Transport to Windows box | Small **HTTP control service** (option b) |
| 2 | Per-model config | One **`.bat` per model**; the bat holds all llama.cpp params. Service just runs the right bat. |
| 3 | Scope | **Global** plugin; code organized as a clean **GitHub-ready package** |
| 4 | Windows part behavior | Runs the specific `.bat` files (llama-cpp details live inside the bats) |
| 5 | Model inventory | **Dynamic discovery**: the control service is the source of truth. Plugin fetches `GET /models`, publishes it to OpenCode via `ctx.provider.transform` + `editor.models.set()`, refreshes periodically + `ctx.provider.reload()`. NO static model map in opencode.json or plugin options. |
| 6 | Config scope | **Every `.bat` in models_dir is a selectable config** (incl. uncensored variants and inkling-2). Model id = bat filename without `.bat`. |
| 7 | Aliases | **Unique `--alias` per bat** so llama-server `/v1/models` identifies the loaded model; plugin verifies the exact model after each swap. |
| 8 | Bat portability | Each bat defines a **`ROOT` variable** pointing at its own llama binary + models root, since different configs may use different llama-server versions (e.g. b12500 vs b12921). |

### Confirmed defaults
- **Service language:** Python 3 stdlib only (zero pip deps) — **CONFIRMED: user has Python 3 on the Windows box.**
- **Control port:** `8790` (must not clash with llama-server `8080`).
- **Auth:** Bearer token via `{env:MODELSWAP_TOKEN}`; bind to LAN / firewall-restrict to subnet.
- **Autostart:** Windows scheduled task **At log on** running `run-loop.bat`; no auto-load of a default model at boot.

## 3. Architecture

```
THIS LINUX BOX (opencode)                                   WINDOWS 11 (192.168.2.3)
─────────────────────────────                               ────────────────────────────
(A) DISCOVERY LOOP (at setup + every refreshMs)
┌ ModelSwap plugin (global) ┐        LAN + token         ┌ control_service.py :8790 ┐
│ GET /models                │ ────────────────────────►  │ list *.bat + parse flags  │
│ ctx.provider.transform:    │ ◄────────────────────────  │ (ctx, out, vision, alias) │
│   models.set(llama.cpp,…)  │                            └────────────────────────────┘
│ ctx.provider.reload()      │
│ → /models shows live list  │
└────────────────────────────┘

(B) SWAP TRIGGER
/models → pick "qwen38_vision_64kt"
   │
   ▼
event: session.model.selected { model.id:"qwen38_vision_64kt" }
   │
   ▼
┌ ModelSwap plugin ──────────────┐        LAN + token         ┌ control_service.py :8790 ┐
│ guard provider==llama.cpp      │ ────────────────────────►  │ POST /swap {model}        │
│ GET /status (idempotency)      │ ◄────────────────────────  │ kill old llama-server     │
│ poll /status until ready       │                            │ launch <model>.bat        │
│ verify loadedModel == alias    │                            │ poll :8080/health +       │
│ Pushover done/fail             │                            │ report /v1/models name    │
└────────────────────────────────┘                            └────────────────────────────┘
```

- OpenCode emits **`session.model.selected`** on every `/models` pick. Payload:
  `{ data: { sessionID, model:{providerID,id}, previous? } }`. This is the trigger.
- **Model id = bat filename without `.bat`** — no static mapping anywhere.
- **Discovery:** at setup + every `refreshMs` the plugin fetches `/models` and replaces the
  provider's model inventory via transform; new/removed bats on Windows appear/disappear in
  `/models` automatically. If the box is unreachable, keep the last known list (never wipe).
- The control service owns llama-server lifecycle (stop → launch bat → wait for `:8080/health`)
  and parses each bat to derive metadata (ctx, output, vision, alias).

## 4. Component specs

### 4.1 Windows control service (`windows/control_service.py`)

**API**

| Method | Path | Returns | Purpose |
|---|---|---|---|
| `GET` | `/health` | `{ok:true}` | Is the *control service* itself up (≠ llama-server) |
| `GET` | `/status` | `{active, ready, serverUp, loadedModel, pid, state, message}` | What's targeted/loaded; `loadedModel` = name llama-server reports at `/v1/models` (its `--alias`) |
| `GET` | `/models` | `[{name, bat, alias, ctxSize, output, vision}]` | Discoverable configs — metadata parsed from each `.bat` |
| `POST` | `/swap` | `202 {started:true, model}` | Stop current, launch `<model>.bat`, return **immediately** |

**Behavior**
- **Swap sequence:** validate bat exists → kill current llama-server process tree
  (`taskkill /F /T <pid>`) → wait for port 8080 to free → `Popen` the bat **detached**
  (survives the HTTP handler) → record PID → poll `localhost:8080/health`.
- **Readiness:** `ready=true` once `GET localhost:8080/health` returns 200.
- **Bat parsing (`/models`):** read every `*.bat`, join `^` continuation lines, extract:
  `--ctx-size` or `-c` → `ctxSize`; `--n-predict` → `output` (default 8192); presence of
  `--mmproj` → `vision`; `--alias` → display name. Unparseable bat is still listed with
  defaults + a warning flag.
- **loadedModel:** while `serverUp`, the service also fetches `localhost:8080/v1/models` and
  reports the loaded model's `id` (the server's `--alias`) — enables exact-model verification.
- **Auth:** reject requests without a valid Bearer token (except optionally `/health`).
- **Config:** read from a small `config.json` next to the script (port, models dir, token, default model).

**Autostart (no third-party daemon)**
- `windows/run-loop.bat`: loop that restarts the service on crash.
- `windows/install-task.ps1`: registers an **At log on** scheduled task running `run-loop.bat`.

### 4.2 OpenCode plugin (`src/index.ts`, global)

**Options schema** (passed via `plugins[].options` in `opencode.json`)

```jsonc
{
  "providerID":   "llama.cpp",
  "controlUrl":   "http://192.168.2.3:8790",
  "token":        "{env:MODELSWAP_TOKEN}",
  "refreshMs":      60000,     // discovery refresh interval
  "readyTimeoutMs": 180000,
  "pollMs":         1500
}
```

**Behavior**
- `setup(ctx)`: read options → fetch `/models` → register `ctx.provider.transform` with
  `editor.models.set("llama.cpp", models)` where each model = `Model.Info.default(providerID, id)`
  + `name` (from bat alias) + `limit: { context: ctxSize, output }`. Start refresh timer
  (`refreshMs`): re-fetch; if the list changed → update captured inventory + `ctx.provider.reload()`.
  Subscribe `ctx.event.subscribe({ types: ["session.model.selected"] })`.
- Box unreachable at setup/refresh: keep last known inventory (initial fallback: static models
  from opencode.json so `/models` is never empty); log + Pushover once.
- On selection event: guard `providerID === options.providerID` → target = `model.id` (= bat name).
  Idempotency: `GET /status`; if `active===target && ready`, do nothing.
  Else `POST /swap {model}` → poll `GET /status` until `ready && loadedModel === expected alias`
  (or `readyTimeoutMs`) → Pushover success/failure.
- **Never crash the OpenCode server:** wrap all I/O in try/catch; log via `console`.

## 5. Repo layout (GitHub-ready, root = `/home/cavt/modelswap`)

```
modelswap/
├── PLAN.md                 # this file
├── package.json            # name: opencode-modelswap, type: module, dep: @opencode/plugin
├── README.md               # setup for BOTH sides, options reference, how it works
├── .gitignore              # node_modules, dist, .env, windows/models/*.bat (machine-specific)
├── tsconfig.json
├── src/
│   └── index.ts            # the OpenCode server plugin
├── test/
│   └── smoke.ts            # logic test vs mock control service (node test/smoke.ts)
└── windows/
    ├── control_service.py  # stdlib-only HTTP service (no pip deps)
    ├── config.example.json # port, models dir, token, default model
    ├── run-loop.bat        # crash-restart wrapper
    ├── install-task.ps1    # registers the "At log on" scheduled task
    └── models/             # template + docs ONLY; real bats live on the Windows box
        ├── README.md       # conventions + parsed-flag reference
        └── _template.bat   # launcher template (--host <LAN-IP>); ignored by the service (files starting with _)
```

## 6. Correctness notes / gotchas

- **Context size is auto-derived:** the plugin reads each bat's `--ctx-size` and sets
  `limit.context` from it, so OpenCode never sends more context than the server allows.
  The bat is the single source of truth for limits.
- **Default model:** opencode.json `"model"` must reference a discovered id (a bat name).
  **LOCKED: `llama.cpp/qwen38_vision_64kt`** (user confirmed; current `qwen3-64ram` matches no bat).
- **Auth:** service requires a Bearer token; bind to LAN and/or firewall-restrict. Don't leave it open.
- **Port:** control service on a non-8080 port (default `8790`).
- **Bats are machine-specific** (absolute `C:\...` paths): commit as templates or gitignore the real ones.
- **Detached launch:** the bat/llama-server must outlive the HTTP handler; track PID to stop it later.

## 7. Reference (re-verify each session)

- OpenCode provider id: `llama.cpp`
- OpenCode base URL (llama-server): `http://192.168.2.3:8080/v1`
- Control service URL: `http://192.168.2.3:8790`
- Windows install dir: `C:\modelswap\` → bats in `C:\modelswap\models\<model-id>.bat`
- Shared token: stored in `/home/cavt/modelswap/.env` as `MODELSWAP_TOKEN` (also goes into Windows `config.json`)
- **Model inventory is DYNAMIC** — every `.bat` in models_dir becomes a selectable OpenCode model (id = bat filename). Live inventory on Windows (verified via `/models` 2026-12-02, user cleaned up the list; repo `windows/models/` to be synced from it):
  - `qwen38_112kt` (ctx 112640, alias `Qwen3.8-112Kt_no_vision`), `qwen38_112kt_uncensored` (ctx 112640)
  - `qwen38_vision_64kt` (ctx 65536, alias `Qwen3.8-64kt`), `qwen38_vision_64kt_uncensored` (ctx 65536, alias has typo `...uncesored` — fix on sync)
  - `qwen38_vision_48kt` (ctx 49152, alias `Qwen3.8-48kt`), `qwen38_vision_32kt` (ctx 32768, alias `Qwen3.8-32kt`)
  - `inkling-2_base` (Inkling-2-Mini, ctx 196608 via `-c`, alias `inkling-2-mini-192K`)
  - Note: the old `qwen38_128kt` pair was dropped from the managed set; the user still runs a 128kt config **manually** (unmanaged) — it remains in opencode.json as static rescue model `qwen38_128kt_static`.
- Corrected bats (unique alias + `ROOT` variable) **generated** in `windows/models/` from the user's examples — 7 files, parser-verified.
- **RESOLVED:** default model for opencode.json `"model"` = **`llama.cpp/qwen38_vision_64kt`** (user confirmed 2026-12-02).
- Pushover: creds live in the plugin options of `~/.config/opencode/opencode.json` (`pushoverToken`/`pushoverUser`) — deliberately not stored in this repo

---

## 8. Implementation plan (progress checkboxes)

### Phase 0 — Prerequisites & setup
- [x] Confirm Python 3 available on the Windows box — **CONFIRMED by user.**
- [x] Confirm control port `8790` is free on the Windows box — probed from Linux: `:8790` not responding (free); re-confirm at deploy. NOTE: probe *timed out* (not refused) → likely a firewall DROP; add a LAN firewall allow-rule for 8790 during deploy or the service will be unreachable.
- [x] Generate shared token; export as `MODELSWAP_TOKEN` on this Linux box — generated into `/home/cavt/modelswap/.env` (gitignored, mode 600). Still must be present in the OpenCode server env at runtime.
- [x] Decide bat folder + filenames — install dir `C:\modelswap\`, bats in `C:\modelswap\models\`; filename = model id + `.bat`. Each bat carries its own `ROOT` variable (llama bin + models root), so different configs can use different llama versions.
- [x] Generate corrected bats from user's examples (`~/share/models`): unique `--alias` per bat + `ROOT` variable — 7 files in `windows/models/`. **VERIFIED:** parser smoke test on the new bats → 7 configs, all aliases unique.
- [x] Verify `llama-server` exposes `GET /health` on `:8080` — HTTP 200 confirmed. Currently loaded model reported by `/v1/models`: `Qwen3.8-128VRAM` (Q4_K-M, n_ctx 112640).

### Phase 1 — MVP: Windows control service
- [x] Write `windows/control_service.py` (stdlib HTTP server)
  - [x] `GET /health`
  - [x] `GET /status` → `{active, ready, serverUp, pid, state, message}`
  - [x] `GET /models` → list `.bat` files
  - [x] `POST /swap` → validate, kill old (taskkill /F /T + image fallback), wait for port free, launch bat detached, record pid
  - [x] Readiness poller on `localhost:8080/health` (background thread, timeout)
  - [x] Bearer token auth middleware (`/health` open, rest gated)
  - [x] Load settings from `config.json` (+ defaults; optional `default_model` auto-load)
- [x] **v2:** bat parser for `/models` metadata (`ctxSize` via `--ctx-size`/`-c`, `output` via `--n-predict` default 8192, `vision` via `--mmproj`, `alias`) — join `^` continuation lines. **VERIFIED** against all 7 real bats (incl. inkling `-c 196608`).
- [x] **v2:** add `loadedModel` to `/status` (fetch llama-server `/v1/models` while serverUp) — code done; live verification happens at deploy (needs the Windows box).
- [x] Write `windows/config.example.json`
- [x] Write `windows/run-loop.bat` (crash-restart loop)
- [x] Write `windows/install-task.ps1` (At-logon scheduled task, idempotent)
- [x] Write `windows/models/_template.bat` + `models/README.md` (bat convention)
- [ ] **USER DEPLOY:** copy `windows/` to the box, add real bats, fill `config.json`, firewall rule for 8790, run `install-task.ps1`
- [ ] Manual test on Windows box: swap between two bats, confirm `/status` transitions idle→loading→ready

### Phase 2 — OpenCode plugin (dynamic discovery)
- [x] Scaffold repo: `package.json`, `tsconfig.json`, `.gitignore`, `README.md` — all present; `npm install` done.
- [x] Write `src/index.ts` — **type-checked against real `@opencode/plugin` types** (`tsc --noEmit` clean, incl. deep type import of the actual `Context`) and **smoke-tested** (`test/smoke.ts`, all 5 assertions pass vs a mock control service):
  - [x] `Plugin.define` + read options (providerID, controlUrl, token/tokenFile, refreshMs, readyTimeoutMs, pollMs, pushover creds)
  - [x] Discovery: fetch `/models` → build `Model.Info[]` (id = bat name, name = alias, limit from parsed ctx/output; null ctx → under-report 4096)
  - [x] `ctx.provider.transform` + `editor.models.set("llama.cpp", models)` — registered once, no-op until first successful discovery
  - [x] Refresh timer (`refreshMs`) → fingerprint diff → `ctx.provider.reload()` on change (verified in smoke test 5)
  - [x] Unreachable-box fallback: keep last known inventory; log + Pushover once per outage (verified in smoke test 4: transform stays a no-op)
  - [x] Subscribe to `session.model.selected` (AsyncIterable via `for await`; cleanup = AbortController)
  - [x] Guard `providerID`
  - [x] `GET /status` idempotency check (active + ready + verified alias → no-op; verified in smoke test 2)
  - [x] `POST /swap`
  - [x] Poll `/status` until `ready && loadedModel === alias` or timeout (exact-alias verification; verified in smoke test 3)
  - [x] Pushover notify success/failure/timeout + box-reachable/unreachable transitions
  - [x] Error handling (never crash the server: all I/O try/catch'd, setup failure contained)
- [x] Register plugin globally in `~/.config/opencode/opencode.json` with options; update `"model"` default to a discovered id; static model list becomes optional fallback — done: `plugins[0].package=/home/cavt/modelswap`, token via `tokenFile` (deterministic; avoids the unresolved `{env:...}` question), Pushover creds in options, default = `llama.cpp/qwen38_vision_64kt`. Static llama.cpp models replaced with the 7 bat names as offline fallback (live discovery always overrides). Backup: `/tmp/opencode/opencode.json.bak-modelswap`.
- [ ] End-to-end test: pick a model in `/models` → verify swap on Windows + exact-model verification + Pushover fires — **BLOCKED on user deploying the Windows side**

### Phase 3 — Robustness
- [ ] Pre-dispatch readiness gate (`context` hook for the llama.cpp provider) so you can't prompt the old/loading model
- [ ] Race handling (last-selection-wins, in-flight swap tracking)
- [ ] Retry/backoff on transient failures
- [ ] Startup state reconciliation (poll `/status` once at plugin setup)
- [ ] Clear "box unreachable" error messaging

### Phase 3b — Field regressions found during live test (2026-12-02)

**Root cause A ("communication lost after model change"):** every bat binds llama-server to `--host 192.168.2.3` while the service probes `127.0.0.1:8080` → the service is blind to its own server (`serverUp:false` while it runs) → readiness poller never passes → the Phase-3 gate times out (180 s) and aborts every prompt after a swap. llama-server itself is healthy the whole time (reachable from Linux <1 ms; does not validate the model name). *(Superseded by P5: the gate now probes the provider endpoint directly, so the W1 host change is no longer required — the server may keep binding its LAN IP.)*

**Root cause B (empty `/models` when box down):** registering a provider transform makes OpenCode treat the provider as plugin-managed with an empty initial list → the static rescue models in opencode.json disappear until the first successful discovery.

- [x] **W1** ~~Bats on Windows: `--host 192.168.2.3` → `--host 0.0.0.0`~~ — **resolved by design via P5**: the gate no longer depends on the service's loopback probe, so the server may keep binding its LAN IP. Additionally, the control service can be configured to probe the LAN IP (health_url/models_url) instead of loopback — see config.example.json. Remaining (optional): fix `uncesored` alias typo in `qwen38_vision_64kt_uncensored.bat` on the box
- [x] **P1** Gate: passthrough by default when the control service is unreachable (`gateMode: "passthrough" | "strict"`, default passthrough; strict = old abort behavior)
- [x] **P2** Gate/selection: models not in the discovered inventory (static rescue) pass through without a swap attempt
- [x] **P3** Skip swap when `serverUp && loadedModel === expectedAlias` (manual-start case; avoids needless kill+reload)
- [x] **P4** Seed `/models` from static opencode.json models until first successful discovery (`staticConfigPath` option) — list never empty
- [x] **W2** Service: `/swap` for an already-`loading` model returns 202 `{alreadyLoading}` instead of kill+restart
- [x] **P5** Gate: direct readiness probe — when the service can't confirm the server (loopback-blind), verify via `GET {providerBaseUrl}/models`, the same endpoint OpenCode uses for chat; matching alias → ready, no swap, no stall. Checked pre-swap and on every poll iteration. New `providerBaseUrl` option (default: read from opencode.json `provider.<id>.options.baseURL`). Smoke tests 10–13. Hot-reloaded 2026-12-02 ~16:06 UTC
- [x] Repo layout: live bats are **Windows-only** (source of truth = the service's models_dir); repo `windows/models/` keeps only `_template.bat` (uses `--host <LAN-IP>`) + docs; synced live bats removed from repo (2026-12-02)
- [x] Re-register plugin in `~/.config/opencode/opencode.json` (`plugins[0].package=/home/cavt/modelswap`, token via `tokenFile`; hot-reloaded 14:57 UTC, discovery live: 7 models)
- [x] End-to-end retest (2026-12-02, user confirmed): swap works with no stall after P5; box-down rescue visible+usable (P4); manual-start no-swap (smoke test 6 + live)

### Phase 4 — Polish (2026-12-02, done)
- [x] `/swap` manual command — native TUI slash command (`src/tui.ts` after the 2026-12-02 fix, no agent turn) + `bin/modelswap-swap.sh` terminal workhorse (`--list` / `--status` / swap-and-wait with the same service→probe verification precedence as the gate)
- [ ] TUI status line — DROPPED (2026-12-02): host realm cannot render external-plugin slot claims (`No renderer found` from the plugin realm; swallowed by PluginBoundary). `/ms-status` detail dialog retained.
- [x] README polish + example bats committed as templates (`_example_vision_model.bat`, `_example_text_model.bat` — underscore prefix = ignored by discovery)

### Windows deployment checklist
- [ ] Copy `windows/` to the Windows box
- [ ] Place the real model `.bat` files in `windows/models/`
- [ ] Fill `config.json` (port, models dir, token)
- [ ] Add Windows Firewall LAN allow-rule for TCP 8790 (probe showed a DROP, not REFUSED — without this the service is unreachable from Linux)
- [ ] Run `install-task.ps1`
- [ ] Verify service auto-starts at logon and `/health` responds

---

## 9. Change log

| Date | What changed | Why |
|------|--------------|-----|
| (init) | Plan created | Initial design agreed with user |
| 2026-12-02 | Phase 0: verified `:8080/health`=200, `:8790` free; token→`.env`; bat dir decided `C:\modelswap\models\` | Environment probe from Linux before building |
| 2026-12-02 | Phase 1 code done + local smoke test passed (routing, 401 auth, /models, 404 unknown, graceful launch-error). Windows-only `cmd`/`taskkill` paths deferred to deploy. | Verified platform-independent logic before user deployment |
| 2026-12-02 | Read example bats in `~/share/models`; confirmed model→bat mapping by ctx-size; flagged 4 issues (inkling excluded, uncensored variants, alias collision, relative-path models_dir) | User pointed to example bats; verifying before Phase 2 |
| 2026-12-02 | **REDESIGN:** dynamic discovery — control service `/models` parses bats and is source of truth; plugin publishes inventory via `ctx.provider.transform`/`models.set` + reload (verified in OpenCode V2 plugin docs). All 7 bats are selectable configs (incl. uncensored + inkling); unique aliases; per-bat `ROOT` variable; `/status` gains `loadedModel` for exact-model verification. No static model map. | User decisions: server interrogated for configs, opencode.json validated/synced against it, uncensored = separate models, fix aliases, ROOT var per bat |
| 2026-12-02 | Service v2 implemented + verified: bat parser (`ctxSize`/`output`/`vision`/`alias`, `^` continuation join) and `loadedModel` in `/status`; smoke test against all 7 real bats → correct metadata, aliases now unique. Generated the 7 corrected bats (ROOT var + unique aliases) in `windows/models/`. Default model locked: `llama.cpp/qwen38_vision_64kt`. | Redesign implementation; parser validated before Phase 2 |
| 2026-12-02 | **Phase 2 plugin done locally:** scaffolded repo (`package.json`/`tsconfig.json`/`README.md`, `.gitignore` already present); wrote `src/index.ts` using the real `@opencode/plugin` `Context` type (deep type import) so every API call is compile-checked; `tsc --noEmit` clean. Wrote `test/smoke.ts` (mock control service + mock ctx) — all 5 assertions pass: discovery/publish, idempotent no-swap, swap+exact-alias verify, inventory-change reload, unreachable no-wipe. | Verified plugin logic against real types + a live mock before the Windows deploy |
| 2026-12-02 | Registered plugin globally in `~/.config/opencode/opencode.json` (`plugins[0].package=/home/cavt/modelswap`, token via `tokenFile` to sidestep the unresolved `{env:...}` option question, Pushover creds inline); default model → `llama.cpp/qwen38_vision_64kt`; replaced stale static llama.cpp models with the 7 real bat names as the offline fallback (live discovery always overrides). Backup at `/tmp/opencode/opencode.json.bak-modelswap`. | Wiring per PLAN Phase 2; deterministic token path chosen over unverified env interpolation |
| 2026-12-02 | **Field regression A — root cause:** bats bind llama-server to `--host 192.168.2.3`; service probes `127.0.0.1:8080` → never sees its own server (`serverUp:false` while running; `/status` ~2 s = failing loopback probes) → readiness poller times out → Phase-3 gate aborts prompts ("communication lost after model change"). Fix W1: bats → `--host 0.0.0.0`. | Live evidence: :8080 reachable from Linux <1 ms while service reported serverUp=false; user confirmed loads take <1 min, so the 180 s timeout was blind polling, not slow loading |
| 2026-12-02 | **Field regression B — root cause:** provider-transform registration makes OpenCode treat the provider as plugin-managed with an empty initial list → static rescue models vanish from `/models` when the box is down. Fix P4: seed inventory from static opencode.json models until first discovery (`staticConfigPath` option). | User observation: `/models` empty with plugin+box-down; static model visible after plugin removal |
| 2026-12-02 | **Gate redesign (P1/P2/P3):** passthrough-by-default when the exact model can't be guaranteed — unreachable service, unmanaged/static model, rejected/failed/timed-out swap (`gateMode` option; strict = old abort). Skip swap when `serverUp && loadedModel === expectedAlias` (manual start). | 14:11 log: gate aborted ALL prompts while :8790 was down even though llama-server was healthy; llama-server does not validate model names (probe with wrong id → HTTP 200), so a warned wrong-model answer beats an aborted prompt; manual-start case triggered needless kill+reload |
| 2026-12-02 | Service W2: `/swap` for an already-`loading` model returns 202 `{alreadyLoading:true}` instead of kill+restart. | Avoids needless re-swap when the user re-picks a loading model |
| 2026-12-02 | Repo layout: dropped the synced live bats from `windows/models/` — the Windows models_dir is the single source of truth and a repo copy can only drift (aliases already drifted twice). Kept `_template.bat` (bakes in `--host 0.0.0.0`) + docs; W1 becomes a local PowerShell fix on the box instead of a repo sync round-trip. | User proposal, agreed: the runtime never reads the repo bats |
| 2026-12-02 | **Field regression A — fix (P5):** gate's direct readiness probe. When `/status` can't confirm the server (service probes loopback while llama-server binds a LAN IP), the gate probes `GET {providerBaseUrl}/models` — the same endpoint OpenCode uses for chat — and treats a matching alias as ready: pre-swap skip + per-poll-iteration fallback. New `providerBaseUrl` option (default: read from opencode.json). Smoke tests 10–13 (blind service → ready in 7 ms without swap; blind-service swap verified via probe; timeout passthrough no-abort; strict throw). W1 host change no longer needed (resolved by design); only the alias-typo fix remains optional. | Log forensics: today's two dead prompts (13:54, 14:11) were thrown by the *old* gate code (both throw paths now gone; zero drain failures since the 15:07 passthrough deploy) — so prompt-death was already fixed by P1–P3, and the remaining defect was the 180 s stall. Live proof at 16:05 UTC: `/status` reports `serverUp:false state:error` while LAN `/v1/models` serves `Qwen3.8-112Kt_no_vision` — exactly the case P5 handles |
| 2026-12-02 | **E2E retest passed** (user confirmed): swap works with no stall after P5; box-down rescue and manual-start verified earlier. `uncesored` alias typo fixed on the box → W1 fully closed. Repo scrubbed of secrets (Pushover creds removed from PLAN.md) and published as private GitHub repo `modelswap`. | Field validation of Phase 3b complete; repo made push-ready per user request |
| 2026-12-02 | **Bug fix (Phase 4 TUI):** TUI part was invisible after a clean restart — module import failed (JSX transform → unresolvable `react/jsx-runtime`), silently dropping the plugin. Rewrote `src/tui.tsx` → `src/tui.ts` (no JSX syntax). Additionally discovered: no slot claims possible (plugin realm has no renderer context) — footer dropped. `solid-js` added as direct dependency; `@opencode/plugin` pinned to 2.3.2. tsc clean; smoke suite re-run green. | User reported total TUI silence after restart; code path analysis + log forensics + module smoke test implicated the JSX transform and then the renderer-context issue |
| 2026-12-02 | **Security fix:** `--host 0.0.0.0` is no longer recommended — it exposes the unauthenticated llama-server API on every network interface. Updated `_template.bat`, `_example_text_model.bat`, `_example_vision_model.bat` (now bind to LAN IP), `config.example.json` (now includes `models_url` + LAN IP in `health_url`), and README (updated host guidance + config.json instructions). The control service should be configured with `health_url`/`models_url` pointing at the LAN IP — see `config.example.json`. | User asked whether `--host 0.0.0.0` is a security issue — it is |
| 2026-12-02 | **Bug fix (TUI options):** `/swap` and `/ms-status` were invisible despite the plugin loading — `setup()` returned early because the host does NOT forward `plugins[].options` to the TUI part (`context.options` arrives empty on OpenCode 2.3.x; probe confirmed `controlUrl=null`, layer never registered). Fix: the TUI part now prefers host-provided options and otherwise reads this plugin's own `plugins[].options` entry from opencode.json at setup time (see `readSelfOptions` in src/tui.ts). Also hardened `src/index.ts`: local `staticConfigPath` const renamed to `staticConfig` to eliminate the duplicate-identifier pattern with the interface property that tripped Bun's build (stale `staticConfigPath has already been declared` WARN). Probe markers + startup toast removed. Verified live: `/swap` and `/ms-status` now appear in prompt completion on OpenCode 2.3.2. | Probe logs (setup: start → keymap.layer ok); user confirmed both commands appear in the TUI |
| 2026-12-02 | **Phase 4 polish:** TUI part (`src/tui.ts` after the 2026-12-02 fix, `./tui` export): `/swap [model]` native slash command (picker dialog + wait-for-alias-verified with toasts), `/ms-status` detail dialog. (Footer dropped — see bug fix row.) CLI `bin/modelswap-swap.sh` (`--list`/`--status`/swap-and-wait, same verification precedence as the gate). README: TUI + CLI sections, two `_example_*.bat` templates, `--host 0.0.0.0` downgraded from must to recommended (P5 made it non-blocking). | User requested polish after E2E; footer line was later dropped (renderer-realm issue); `/swap` slash completion was later proven working (2026-12-02, see the "Bug fix (TUI options)" row) |
| 2026-12-03 | **GPU layer offload in /ms-status:** control service now reads an optional `log_path` config field (default `llama-server.log` in service dir), rotates the log (current → `.prev`) before each swap, parses `offloaded X/Y layers to GPU` from the log once the model is ready, and exposes `gpuLayers` in `/status`. `src/index.ts` + `src/tui.ts` Status interface extended with `gpuLayers?: string | null`; `/ms-status` dialog shows `gpu: X/Y layers offloaded`. Bat files use `--log-file` flag (not shell redirect). `config.example.json` updated with `log_path`. README updated (bat conventions, /ms-status description, API table, config instructions). | User requested GPU layer info in /ms-status; shell redirect → `--log-file` flag for cleaner logging |
