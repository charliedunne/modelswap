/**
 * ModelSwap — OpenCode TUI plugin (client side).
 *
 * Companion to the server part (src/index.ts). It talks to the same control
 * service and adds:
 *   - `/swap [model]` — request a swap (no argument opens a picker dialog);
 *   - `/ms-status`    — detailed status in a dialog.
 *
 * Design rules mirror the server part: never crash the TUI; every I/O call is
 * wrapped in try/catch and degrades to toasts.
 *
 * Implementation notes (OpenCode 2.3.x hosts):
 *   - No JSX syntax anywhere: the host transpiles this module with Bun, whose
 *     default TSX transform resolves `react/jsx-runtime`, which is not
 *     installed here, so a .tsx module fails to import and every feature
 *     disappears silently (desired=14, no log line). It is a plain .ts file.
 *   - No slot claims (footer) either. Slot claims are rendered by the host
 *     realm via `createComponent`; slot claim renders run through the
 *     plugin's own realm, where no renderer context is ever provided, so a
 *     `jsx()`/`createElement()` call there throws "No renderer found" and is
 *     silently swallowed by the host's PluginBoundary. External plugins on
 *     this host can therefore only use host-realm features: keymap commands,
 *     dialogs and toasts — which is what this file uses. If a future host
 *     makes slot rendering realm-safe, the footer can be added back.
 *   - Options: the host does not forward `plugins[].options` to the TUI part
 *     (context.options arrives empty on OpenCode 2.3.x). This file prefers
 *     the host-provided options and otherwise reads this plugin's own
 *     plugins[].options entry from opencode.json (see readSelfOptions).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin/tui";

// ---------------------------------------------------------------------------
// Options (same plugins[].options entry as the server part)
// ---------------------------------------------------------------------------

/** @typedef {object} TuiOptions - Subset of plugin options used by the TUI part. */
interface TuiOptions {
  /** Base URL of the Windows control service. Required for this part to activate. */
  controlUrl?: string;
  /** Bearer token for the control service. Falls back to env MODELSWAP_TOKEN. */
  token?: string;
  /** Path to a KEY=VALUE file holding MODELSWAP_TOKEN. */
  tokenFile?: string;
  /** llama-server endpoint for the direct probe. Default: read from opencode.json provider options.baseURL. */
  providerBaseUrl?: string;
  /** opencode.json to read the default provider base URL from. Default: ~/.config/opencode/opencode.json. */
  staticConfigPath?: string;
  /** Max time to wait for a /swap request, in ms. Default: 180000. */
  readyTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Control service wire types (subset of src/index.ts)
// ---------------------------------------------------------------------------

/** One discoverable model config, as returned by GET /models. */
interface DiscoveredModel {
  name: string;
  bat: string;
  alias: string | null;
  ctxSize: number | null;
  output: number | null;
  vision: boolean;
}

/** Live state, as returned by GET /status. */
interface Status {
  active: string | null;
  ready: boolean;
  serverUp: boolean;
  loadedModel: string | null;
  pid: number | null;
  state: "idle" | "loading" | "ready" | "error";
  message: string;
  /** GPU layer offload ratio from llama-server log, e.g. "66/66". Null when unavailable. */
  gpuLayers?: string | null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Read MODELSWAP_TOKEN from a KEY=VALUE file. Returns null on any failure. */
function readTokenFile(path: string): string | null {
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?MODELSWAP_TOKEN\s*=\s*(.+?)\s*$/);
      if (m) return m[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* missing/unreadable file -> no token */
  }
  return null;
}

/**
 * Read this plugin's own plugins[].options entry from opencode.json.
 *
 * The host does not pass `plugins[].options` to the TUI part of a plugin
 * (context.options arrives empty on OpenCode 2.3.x), so fall back to reading
 * the file the server part reads. Match the entry whose package resolves to
 * this plugin's own directory; if nothing matches and there is exactly one
 * entry carrying options, use that entry.
 */
function readSelfOptions(configPath: string): Partial<TuiOptions> {
  try {
    const text = readFileSync(configPath, "utf-8");
    const data = JSON.parse(text.replace(/,\s*([}\]])/g, "$1")) as {
      plugins?: Array<{ package?: string; options?: Partial<TuiOptions> }>;
    };
    const selfRoot = normalize(dirname(dirname(fileURLToPath(import.meta.url))));
    for (const entry of data.plugins ?? []) {
      const pkg = entry.package;
      if (!pkg) continue;
      const resolved = pkg.startsWith("/") ? normalize(pkg) : normalize(join(dirname(configPath), pkg));
      if (resolved === selfRoot) return entry.options ?? {};
    }
    const withOptions = (data.plugins ?? []).filter((e) => e.options && Object.keys(e.options).length > 0);
    if (withOptions.length === 1) return withOptions[0].options ?? {};
  } catch {
    /* ignore — caller falls back to defaults */
  }
  return {};
}

/** Read the managed provider's options.baseURL from opencode.json. Null on failure. */
function readProviderBaseUrl(configPath: string, providerID: string): string | null {
  try {
    const text = readFileSync(configPath, "utf-8");
    // OpenCode parses opencode.json with trailing commas allowed; strip them.
    const data = JSON.parse(text.replace(/,\s*([}\]])/g, "$1")) as {
      provider?: Record<string, { options?: { baseURL?: string } }>;
    };
    const url = data.provider?.[providerID]?.options?.baseURL;
    return typeof url === "string" && url.length > 0 ? url.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "modelswap.tui",
  setup(context) {
    const configPath = join(homedir(), ".config/opencode/opencode.json");
    // Prefer the host-provided options; on hosts that do not forward them,
    // read the plugin's own plugins[].options entry from opencode.json.
    const opts = { ...readSelfOptions(configPath), ...((context.options ?? {}) as TuiOptions) } as TuiOptions;
    const controlUrl = (opts.controlUrl ?? "").replace(/\/+$/, "");
    if (!controlUrl) return; // server part logs the missing-option warning

    const token =
      opts.token ?? process.env.MODELSWAP_TOKEN ?? readTokenFile(opts.tokenFile ?? "") ?? null;
    const providerBaseUrl =
      (opts.providerBaseUrl ??
        readProviderBaseUrl(
          opts.staticConfigPath ?? join(homedir(), ".config/opencode/opencode.json"),
          "llama.cpp",
        )) ??
      null;
    const readyTimeoutMs = opts.readyTimeoutMs ?? 180_000;

    /** Authenticated JSON request to the control service (4 s timeout). */
    async function api(method: string, path: string, body?: unknown): Promise<unknown> {
      const res = await fetch(`${controlUrl}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${path}`);
      return await res.json();
    }

    /** Id of the model llama-server reports loaded (3 s timeout). Null when unreachable. */
    async function probeLoaded(): Promise<string | null> {
      if (!providerBaseUrl) return null;
      try {
        const res = await fetch(`${providerBaseUrl}/models`, { signal: AbortSignal.timeout(3_000) });
        if (!res.ok) return null;
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        return data.data?.[0]?.id ?? null;
      } catch {
        return null;
      }
    }

    // -- /swap ----------------------------------------------------------------

    /** Request a swap and wait until the exact alias is verified loaded. */
    async function doSwap(model: string): Promise<void> {
      let alias: string | null = null;
      try {
        const models = (await api("GET", "/models")) as DiscoveredModel[];
        alias = models.find((m) => m.name === model)?.alias ?? null;
      } catch {
        /* probe fallback disabled when the inventory can't be read */
      }

      context.ui.toast.show({ title: "ModelSwap", message: `Swapping to ${model}…`, variant: "info" });

      try {
        await api("POST", "/swap", { model });
      } catch (err) {
        context.ui.toast.show({
          title: "ModelSwap",
          message: `Swap to ${model} rejected: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        });
        return;
      }

      const deadline = Date.now() + readyTimeoutMs;
      let verified = false;
      while (Date.now() < deadline) {
        await sleep(2_000);
        try {
          const st = (await api("GET", "/status")) as Status;
          if (st.state === "error") break;
          if (st.ready && st.active === model && (!alias || st.loadedModel === alias)) {
            verified = true;
            break;
          }
        } catch {
          /* service flapping — fall through to the direct probe */
        }
        if (alias && (await probeLoaded()) === alias) {
          verified = true;
          break;
        }
      }

      if (verified) {
        context.ui.toast.show({ title: "ModelSwap", message: `${model} loaded and verified`, variant: "success" });
      } else {
        context.ui.toast.show({
          title: "ModelSwap",
          message: `Could not verify ${model} within ${Math.round(readyTimeoutMs / 1000)}s — prompts pass through to whatever is loaded`,
          variant: "warning",
        });
      }
    }

    // -- Keymap layer (slash commands) ----------------------------------------

    try {
      context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "modelswap.swap",
          title: "Swap llama-server model",
          group: "ModelSwap",
          palette: true,
          slash: { name: "swap", arguments: true },
          enabled: () => true,
          suggested: true,
          run: async (input?: string) => {
            const target = input?.trim();
            if (!target) {
              let models: DiscoveredModel[];
              try {
                models = (await api("GET", "/models")) as DiscoveredModel[];
              } catch {
                context.ui.toast.show({
                  title: "ModelSwap",
                  message: `Control service unreachable at ${controlUrl}`,
                  variant: "error",
                });
                return;
              }
              const chosen = await context.ui.dialog.select({
                title: "ModelSwap — swap to model",
                options: models.map((m) => ({
                  title: m.name,
                  value: m.name,
                  description: [m.alias, m.ctxSize ? `ctx ${m.ctxSize}` : null, m.vision ? "vision" : null]
                    .filter(Boolean)
                    .join(" · "),
                })),
              });
              if (!chosen) return;
              await doSwap(chosen);
            } else {
              await doSwap(target);
            }
          },
        },
        {
          id: "modelswap.status",
          title: "Show ModelSwap status",
          group: "ModelSwap",
          palette: true,
          slash: { name: "ms-status" },
          enabled: () => true,
          run: async () => {
            const parts: string[] = [];
            try {
              const st = (await api("GET", "/status")) as Status;
              parts.push(
                `service : active=${st.active ?? "-"} state=${st.state} ready=${st.ready} serverUp=${st.serverUp}`,
                `loaded  : ${st.loadedModel ?? "-"}`,
              );
              if (st.gpuLayers) {
                parts.push(`gpu     : ${st.gpuLayers} layers offloaded`);
              } else if (st.ready) {
                parts.push("gpu     : layer info not available");
              }
              if (st.message) parts.push(`message : ${st.message}`);
            } catch {
              parts.push(`service : UNREACHABLE at ${controlUrl}`);
            }
            const loaded = await probeLoaded();
            parts.push(`llama   : ${loaded ?? "(unreachable or nothing loaded)"}${providerBaseUrl ? `  [${providerBaseUrl}]` : ""}`);
            await context.ui.dialog.alert({ title: "ModelSwap status", message: parts.join("\n") });
          },
        },
      ],
      bindings: ["modelswap.swap", "modelswap.status"],
    }));
    } catch (err) {
      try {
        context.ui.toast.show({
          title: "ModelSwap",
          message: `layer failed: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        });
      } catch { /* non-fatal */ }
    }
  },
});
