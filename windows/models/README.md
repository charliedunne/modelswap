# Model launchers (`models/`)

One `.bat` file per model configuration. **The filename (without `.bat`) is the
OpenCode model id** — that is how the control service and the plugin find it.
Every non-underscore `.bat` in the models directory automatically becomes a
selectable entry in OpenCode's `/models` list (dynamic discovery); delete a bat
and its model disappears.

> **The Windows box's models directory is the source of truth.** This folder in
> the repo holds only documentation and underscore-prefixed examples
> (`_template.bat`, `_example_*.bat`) — your real bats live on the box
> (e.g. `C:\AI\modelswap\windows\models\`) and are never read from this repo by
> the plugin or the service.

## Conventions

- **Relative paths** — each bat runs with its own folder as the working
  directory; reference the llama-server binary dir and `_models\` relative to
  it. Different configs may use different llama-server versions, so each bat is
  self-contained.
- **`--host <your-LAN-IP>`** — recommended (e.g. `192.168.1.10`). Do **not** use
  `0.0.0.0` — that exposes the unauthenticated llama-server API on every network
  interface. Set `health_url` and `models_url` in `config.json` to the same LAN IP
  so the service probes over the same interface OpenCode uses. The plugin's direct
  readiness probe copes with either setup, but an accurate `/status` is nicer.
- **Foreground only** — run `llama-server.exe …` directly. Do **not** wrap it in
  `start`; the control service stops the model by killing this process tree.
- **Port stays `8080`** — readiness is detected by probing `http://127.0.0.1:8080/health`.
- **Unique `--alias` per bat** — llama-server reports the alias as the model name at
  `/v1/models`; the plugin verifies after each swap that the *exact* expected model
  loaded. Never reuse an alias across bats.
- **`--log-file`** — write llama-server output to a log file. The control service
  parses this file for GPU layer offload info and exposes it via `/status`. The
  path should match the `log_path` setting in `config.json` (relative to the
  service directory, or absolute). Example: `--log-file ..\llama-server.log`.
- **Files starting with `_` are ignored** (this is how `_template.bat` stays out of
  the model list).

## Metadata parsed from each bat

The control service parses every bat for `GET /models`:

| Flag | Field | Notes |
|---|---|---|
| `--ctx-size N` or `-c N` | `ctxSize` | becomes the OpenCode context limit |
| `--n-predict N` | `output` | default 8192 when absent |
| `--mmproj …` (presence) | `vision` | informational |
| `--alias NAME` | `alias` | display name + exact-model verification |
| `--log-file` | (not parsed) | path to llama-server log; read by the service for GPU layer info |
