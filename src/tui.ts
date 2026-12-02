/**
 * ModelSwap — OpenCode TUI plugin (client side).
 *
 * Companion to the server part (src/index.ts). It talks to the same control
 * service and adds:
 *   - a footer status line ("modelswap: <active> ✓" / "swapping → …" /
 *     "offline") that polls GET /status every few seconds, falling back to a
 *     direct probe of the provider endpoint when the service is blind or down;
 *   - `/swap [model]` — request a swap (no argument opens a picker dialog);
 *   - `/ms-status`    — detailed status in a dialog.
 *
 * Design rules mirror the server part: never crash the TUI; every I/O call is
 * wrapped in try/catch and degrades to a dimmed "offline" line.
 *
 * Notes on implementation (OpenCode 2.3.x hosts):
 *   - No JSX syntax is used anywhere. The host transpiles this file with Bun;
 *     its default TSX transform resolves the `react/jsx-runtime` module,
 *     which is not installed, so a `.tsx` file fails to import and every
 *     feature disappears. The footer element is built by calling `jsx()`
 *     directly, which needs no transform pass and no `react` dependency.
 *   - No solid-js signals are used either. Slot claims are rendered by the
 *     host realm (`createComponent` in the host's Solid root) exactly once per
 *     claim creation, so a signal written here is never tracked there — the
 *     footer would render its initial value and never update. Instead, every
 *     poll tick that changes the status disposes the previous claim and
 *     registers a new one whose closure captures the current string.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { jsx } from "@opentui/solid/jsx-runtime";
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

type Tone = "ok" | "busy" | "bad";

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "modelswap.tui",
  setup(context) {
    const opts = (context.options ?? {}) as TuiOptions;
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

    // -- Footer status line --------------------------------------------------

    const theme = context.theme as { text?: { base?: string; muted?: string } };
    const fgBase = theme.text?.base;
    const fgMuted = theme.text?.muted ?? fgBase;

    let lastLine = "";
    let lastTone: Tone = "busy";
    let slotUnregister: (() => void) | null = null;

    /** Replace the footer claim after a status change (see file header). */
    function publishStatus(line: string, tone: Tone): void {
      if (line === lastLine && tone === lastTone) return;
      lastLine = line;
      lastTone = tone;
      const fg = tone === "ok" ? fgBase : fgMuted;
      if (slotUnregister) {
        slotUnregister();
        slotUnregister = null;
      }
      slotUnregister = context.ui.slot({
        append: "home.footer.status",
        render: () => jsx("text", { fg, children: line }),
      });
    }

    /** Alias of a managed model per GET /models. Null when it can't be read. */
    async function aliasFor(name: string): Promise<string | null> {
      try {
        const models = (await api("GET", "/models")) as DiscoveredModel[];
        return models.find((m) => m.name === name)?.alias ?? null;
      } catch {
        return null;
      }
    }

    let refreshing = false;
    async function refresh(): Promise<void> {
      if (refreshing) return;
      refreshing = true;
      try {
        const st = (await api("GET", "/status")) as Status;
        if (st.state === "loading") {
          publishStatus(`modelswap: swapping → ${st.active ?? "?"}…`, "busy");
        } else {
          // What is the server actually serving? The service's own view first,
          // then a direct probe — same precedence as the gate, so a
          // loopback-blind service never shows a false ✗.
          let loaded = st.ready ? st.loadedModel : null;
          if (!loaded) loaded = await probeLoaded();
          const alias = st.active ? await aliasFor(st.active) : null;
          if (loaded && (!alias || loaded === alias)) {
            publishStatus(`modelswap: ${st.active ?? loaded} ✓`, "ok");
          } else if (st.state === "error") {
            publishStatus(`modelswap: ${st.active ?? "service"} ✗`, "bad");
          } else if (loaded) {
            publishStatus(`modelswap: ${loaded}`, "busy");
          } else {
            publishStatus(st.active ? `modelswap: ${st.active}` : "modelswap: idle", "busy");
          }
        }
      } catch {
        // Service unreachable — the server itself may still be up.
        const loaded = await probeLoaded();
        if (loaded) {
          publishStatus(`modelswap: ${loaded} (service offline)`, "busy");
        } else {
          publishStatus("modelswap: offline", "bad");
        }
      } finally {
        refreshing = false;
      }
    }

    const timer = setInterval(refresh, 5_000);
    void refresh();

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

      publishStatus(`modelswap: swapping → ${model}…`, "busy");
      context.ui.toast.show({ title: "ModelSwap", message: `Swapping to ${model}…`, variant: "info" });

      try {
        await api("POST", "/swap", { model });
      } catch (err) {
        publishStatus("modelswap: swap rejected", "bad");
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
        publishStatus(`modelswap: ${model} ✓`, "ok");
        context.ui.toast.show({ title: "ModelSwap", message: `${model} loaded and verified`, variant: "success" });
      } else {
        publishStatus(`modelswap: ${model} (unverified)`, "bad");
        context.ui.toast.show({
          title: "ModelSwap",
          message: `Could not verify ${model} within ${Math.round(readyTimeoutMs / 1000)}s — prompts pass through to whatever is loaded`,
          variant: "warning",
        });
      }
    }

    // -- Keymap layer (slash commands) ----------------------------------------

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

    return () => {
      clearInterval(timer);
      if (slotUnregister) slotUnregister();
      slotUnregister = null;
    };
  },
});
