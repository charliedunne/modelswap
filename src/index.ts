/**
 * ModelSwap — OpenCode server plugin.
 *
 * Swaps the model loaded in a remote llama-server (via a small HTTP control
 * service on a Windows box) whenever the user selects a model via /models.
 *
 * The control service is the source of truth for the model inventory: every
 * .bat file in its models directory becomes a selectable model here. This
 * plugin discovers that inventory (GET /models), publishes it to OpenCode via
 * ctx.provider.transform, and triggers POST /swap on session.model.selected.
 *
 * Design rules:
 *  - Never crash the OpenCode server: all I/O is wrapped in try/catch.
 *  - Never wipe the model list: before the first successful discovery the
 *    static models from opencode.json are published (offline rescue); after a
 *    failure the last known inventory is kept.
 *  - Gate modes (option `gateMode`):
 *      "passthrough" (default) — when the exact model cannot be guaranteed
 *        (service unreachable, swap failed/timed out, or the model is not
 *        managed by the service at all), warn once and let the prompt go to
 *        whatever model llama-server currently holds. llama-server does not
 *        validate the model name, so a warned wrong-model answer is preferred
 *        over an aborted prompt.
 *      "strict" — abort the prompt instead (throw).
 *  - Readiness fallback: when the control service cannot confirm the server
 *    is up (e.g. it probes loopback while llama-server binds a LAN IP), the
 *    gate verifies directly against the provider endpoint OpenCode itself uses
 *    for chat (GET {baseURL}/models) and treats a matching alias as ready.
 *  - Last selection wins: a newer /models pick supersedes an in-flight swap.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Model, Plugin, Provider } from "@opencode/plugin";
// Type-only deep import of the real plugin context so every API call below is
// checked against the actual signatures (no runtime dependency on this path).
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";

// ---------------------------------------------------------------------------
// Options (passed via plugins[].options in opencode.json)
// ---------------------------------------------------------------------------

/** @typedef {object} Options - Plugin options. */
interface Options {
  /** OpenCode provider id whose model list is managed. Default: "llama.cpp". */
  providerID?: string;
  /** Base URL of the Windows control service, e.g. http://192.168.2.3:8790. Required. */
  controlUrl?: string;
  /** Base URL of the llama-server endpoint OpenCode uses for chat, e.g. http://192.168.2.3:8080/v1. Default: read from opencode.json provider options.baseURL. */
  providerBaseUrl?: string;
  /** Bearer token for the control service. Falls back to env MODELSWAP_TOKEN. */
  token?: string;
  /** Path to a KEY=VALUE file holding MODELSWAP_TOKEN (e.g. a .env file). */
  tokenFile?: string;
  /** Discovery refresh interval in ms. Default: 60000. */
  refreshMs?: number;
  /** Max time to wait for a swap to become ready, in ms. Default: 180000. */
  readyTimeoutMs?: number;
  /** /status poll interval during a swap, in ms. Default: 1500. */
  pollMs?: number;
  /** Gate behavior when the exact model cannot be guaranteed (see header). Default: "passthrough". */
  gateMode?: "passthrough" | "strict";
  /** opencode.json holding the static rescue models for this provider. Default: ~/.config/opencode/opencode.json. */
  staticConfigPath?: string;
  /** Pushover API token for notifications. Falls back to env MODELSWAP_PUSHOVER_TOKEN. */
  pushoverToken?: string;
  /** Pushover user key. Falls back to env MODELSWAP_PUSHOVER_USER. */
  pushoverUser?: string;
}

// ---------------------------------------------------------------------------
// Control service wire types
// ---------------------------------------------------------------------------

/** One discoverable model config, as returned by GET /models. */
interface DiscoveredModel {
  /** Model id (bat filename without .bat). */
  name: string;
  /** Bat filename. */
  bat: string;
  /** llama-server --alias, or null when the bat has none. */
  alias: string | null;
  /** Parsed --ctx-size / -c, or null when absent. */
  ctxSize: number | null;
  /** Parsed --n-predict (service defaults to 8192). */
  output: number | null;
  /** True when the bat passes --mmproj. */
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

/** Why the gate let a prompt through without verifying the exact model. */
type GateCode = "not-managed" | "unreachable" | "swap-rejected" | "swap-failed" | "swap-timeout";

/** Outcome of the readiness gate for one prompt. */
type GateOutcome =
  | { kind: "ready"; status: Status }
  | { kind: "passthrough"; code: GateCode; reason: string };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Log with a stable prefix. */
function log(msg: string): void {
  console.log(`[modelswap] ${msg}`);
}

/** Log an error without crashing the server. */
function err(what: string, e: unknown): void {
  console.error(`[modelswap] ${what}:`, e instanceof Error ? e.message : e);
}

/** Promise-based sleep. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read MODELSWAP_TOKEN from a KEY=VALUE file (e.g. .env). Returns null on any failure. */
function readTokenFile(path: string): string | null {
  try {
    const text = readFileSync(path, "utf-8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?MODELSWAP_TOKEN\s*=\s*(.+?)\s*$/);
      if (m) return m[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    // fall through
  }
  return null;
}

/** Shape of the provider section of opencode.json that we care about. */
interface StaticConfigShape {
  provider?: Record<
    string,
    {
      options?: { baseURL?: string };
      models?: Record<string, { name?: string; limit?: { context?: number; output?: number } }>;
    }
  >;
}

/**
 * Read the static models for `providerID` from an opencode.json file.
 * These are the offline rescue models published until the first successful
 * discovery. Returns [] on any failure (missing file, bad JSON, no entry).
 */
function readStaticModels(configPath: string, providerID: string): Model.Info[] {
  try {
    const text = readFileSync(configPath, "utf-8");
    // OpenCode itself parses opencode.json with trailing commas allowed; strip
    // them so plain JSON.parse accepts the file too.
    const data = JSON.parse(text.replace(/,\s*([}\]])/g, "$1")) as StaticConfigShape;
    const raw = data.provider?.[providerID]?.models ?? {};
    return Object.entries(raw).map(([id, m]) => ({
      ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
      name: m.name ?? id,
      limit: { context: m.limit?.context ?? 4_096, output: m.limit?.output ?? 8_192 },
    }));
  } catch {
    return [];
  }
}

/**
 * Read the managed provider's options.baseURL from an opencode.json file.
 * This is the target of the gate's direct readiness probe (the same endpoint
 * OpenCode uses for chat). Returns null on any failure.
 */
function readProviderBaseUrl(configPath: string, providerID: string): string | null {
  try {
    const text = readFileSync(configPath, "utf-8");
    const data = JSON.parse(text.replace(/,\s*([}\]])/g, "$1")) as StaticConfigShape;
    const url = data.provider?.[providerID]?.options?.baseURL;
    return typeof url === "string" && url.length > 0 ? url.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/**
 * Build the plugin from options. Kept separate from Plugin.define so the logic
 * stays readable and can be exercised with a mock context in tests. Returns
 * the cleanup function OpenCode calls on unload.
 */
export async function createModelSwap(options: Options, ctx: PluginContext): Promise<() => void> {
  const providerID = options.providerID ?? "llama.cpp";
  const controlUrl = (options.controlUrl ?? "").replace(/\/+$/, "");
  const refreshMs = options.refreshMs ?? 60_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 180_000;
  const pollMs = options.pollMs ?? 1_500;
  const gateMode: "passthrough" | "strict" = options.gateMode === "strict" ? "strict" : "passthrough";

  // Provider endpoint OpenCode uses for chat; target of the direct readiness
  // probe when the control service's own (loopback) probe is blind to the server.
  const staticConfig = options.staticConfigPath ?? join(homedir(), ".config", "opencode", "opencode.json");
  const providerBaseUrl = (options.providerBaseUrl ?? readProviderBaseUrl(staticConfig, providerID)) ?? null;

  // Token resolution: explicit option > env var > token file.
  let token = options.token ?? process.env.MODELSWAP_TOKEN ?? null;
  if (!token && options.tokenFile) token = readTokenFile(options.tokenFile);

  const pushoverToken = options.pushoverToken ?? process.env.MODELSWAP_PUSHOVER_TOKEN ?? "";
  const pushoverUser = options.pushoverUser ?? process.env.MODELSWAP_PUSHOVER_USER ?? "";

  /** Send a Pushover notification (no-op when credentials are missing). */
  async function notify(message: string): Promise<void> {
    log(`notify: ${message}`);
    if (!pushoverToken || !pushoverUser) return;
    try {
      const res = await fetch("https://api.pushover.net/1/messages.json", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: pushoverToken, user: pushoverUser, message: message.slice(0, 512) }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) err(`pushover returned ${res.status}`, null);
    } catch (e) {
      err("pushover failed", e);
    }
  }

  /** Pushover at most once per key per 10 minutes (gate warnings must not spam). */
  const lastWarnAt = new Map<string, number>();
  async function warnThrottled(key: string, message: string): Promise<void> {
    const now = Date.now();
    if (now - (lastWarnAt.get(key) ?? 0) < 10 * 60_000) return;
    lastWarnAt.set(key, now);
    await notify(message);
  }

  /** Authenticated JSON request to the control service. */
  async function api<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 6_000): Promise<T> {
    const res = await fetch(`${controlUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: `non-JSON response (${res.status}): ${text.slice(0, 200)}` };
    }
    if (!res.ok) {
      const msg = (data as { error?: string }).error ?? `HTTP ${res.status}`;
      throw new Error(`${method} ${path} -> ${msg}`);
    }
    return data as T;
  }

  /** GET /models from the control service. */
  function fetchModels(): Promise<DiscoveredModel[]> {
    return api<DiscoveredModel[]>("GET", "/models");
  }

  /** GET /status from the control service. */
  function getStatus(): Promise<Status> {
    return api<Status>("GET", "/status");
  }

  /**
   * Directly probe the provider endpoint OpenCode uses for chat. Returns the
   * id of the model llama-server reports as loaded (GET /models), or null when
   * unreachable/undecodable. Fallback readiness signal for when the control
   * service's own probe cannot see the server (e.g. it probes loopback while
   * llama-server binds a LAN IP).
   */
  async function probeLoadedModel(): Promise<string | null> {
    if (!providerBaseUrl) return null;
    const candidates = providerBaseUrl.endsWith("/v1")
      ? [`${providerBaseUrl}/models`]
      : [`${providerBaseUrl}/v1/models`, `${providerBaseUrl}/models`];
    for (const url of candidates) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
        if (!res.ok) continue;
        const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
        const id = data.data?.[0]?.id;
        return typeof id === "string" && id.length > 0 ? id : null;
      } catch {
        // unreachable or non-JSON: try the next candidate, then give up
      }
    }
    return null;
  }

  // ---- Discovery state -----------------------------------------------------

  /** Mutable inventory captured by the provider transform (see docs: reload() replays it). */
  const source = { models: [] as Model.Info[], aliases: new Map<string, string>() };
  /** True once discovery has succeeded at least once; until then the static rescue seed is published. */
  let hasData = false;
  let lastFingerprint = "";
  let unreachableNotified = false;

  /** Convert discovered configs into OpenCode Model.Info entries. */
  function buildInventory(list: DiscoveredModel[]): Model.Info[] {
    return list.map((m) => ({
      ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(m.name)),
      name: m.alias ?? m.name,
      // ctxSize null means the bat sets no context flag; llama-server then
      // defaults to 4096, so under-report rather than over-report.
      limit: { context: m.ctxSize ?? 4_096, output: m.output ?? 8_192 },
    }));
  }

  /** Fetch the inventory and publish it; keeps last known list on failure. */
  async function refresh(): Promise<void> {
    try {
      const list = await fetchModels();
      const models = buildInventory(list);
      source.models = models;
      source.aliases = new Map(list.filter((m) => m.alias).map((m) => [m.name, m.alias as string]));
      hasData = true;
      // Cheap change detection: id + display name + limits are what matter.
      const fingerprint = JSON.stringify(models.map((m) => [m.id, m.name, m.limit.context, m.limit.output]));
      if (fingerprint !== lastFingerprint) {
        const first = lastFingerprint === "";
        lastFingerprint = fingerprint;
        await ctx.provider.reload();
        log(first ? `discovered ${models.length} models from ${controlUrl}` : "model inventory changed; reloaded");
      }
      if (unreachableNotified) {
        unreachableNotified = false;
        await notify(`ModelSwap: control service reachable again at ${controlUrl}`);
      }
    } catch (e) {
      err("discovery failed", e);
      if (!unreachableNotified) {
        unreachableNotified = true;
        await notify(
          hasData
            ? `ModelSwap: control service unreachable at ${controlUrl} — keeping last known model list`
            : `ModelSwap: control service unreachable at ${controlUrl} — showing static rescue models only`,
        );
      }
    }
  }

  // ---- Readiness gate machinery ---------------------------------------------

  /** Thrown internally when a newer selection supersedes an in-flight swap. */
  class SupersededError extends Error {
    constructor() { super("superseded"); }
  }

  /**
   * Guarantee that `modelId` is loaded and verified in llama-server.
   * Returns "ready" with the verified status, or a "passthrough" outcome when
   * the model cannot be guaranteed (gateMode "passthrough"). Throws only in
   * strict mode, plus SupersededError which is always benign.
   */
  async function ensureReady(
    modelId: string,
    isSuperseded?: () => boolean,
    onSwapStart?: () => Promise<void>,
  ): Promise<GateOutcome> {
    const expectedAlias = source.aliases.get(modelId) ?? null;

    // Models not in the discovered inventory (static rescue models from
    // opencode.json, or picks made before the first discovery) are not managed
    // by the control service: llama-server serves whatever is loaded and does
    // not validate the model name, so there is nothing to swap.
    if (!source.models.some((m) => m.id === modelId)) {
      const reason = `${modelId} is not a discovered model; no swap possible`;
      if (gateMode === "strict") throw new Error(reason);
      return { kind: "passthrough", code: "not-managed", reason };
    }

    let st: Status;
    try {
      st = await getStatus();
    } catch (e) {
      const reason = `control service unreachable at ${controlUrl}`;
      if (gateMode === "strict") throw new Error(reason, { cause: e });
      return { kind: "passthrough", code: "unreachable", reason };
    }

    // Idempotency: already the active, ready, and verified model?
    if (st.active === modelId && st.ready && (!expectedAlias || st.loadedModel === expectedAlias)) {
      log("already active, ready and verified; nothing to do");
      return { kind: "ready", status: st };
    }

    // The exact model is already loaded (e.g. started manually outside the
    // service): trust the alias llama-server reports and skip the swap.
    if (st.serverUp && expectedAlias !== null && st.loadedModel === expectedAlias) {
      log(`already loaded (alias ${expectedAlias} verified); skipping swap`);
      return { kind: "ready", status: st };
    }

    // The service's own readiness probe may be blind to the server (it probes
    // loopback while llama-server binds a LAN IP). Verify directly against the
    // same endpoint OpenCode uses for chat: if the expected alias is loaded
    // there, we are ready and no swap is needed.
    if (expectedAlias !== null) {
      const loaded = await probeLoadedModel();
      if (loaded === expectedAlias) {
        log(`already loaded (alias ${loaded} verified via direct probe); skipping swap`);
        return { kind: "ready", status: { ...st, serverUp: true, ready: true, loadedModel: loaded } };
      }
    }

    // Request the swap (404 = unknown model id: stale /models list).
    if (onSwapStart) await onSwapStart();
    try {
      await api<{ started?: boolean; already?: boolean; error?: string }>("POST", "/swap", { model: modelId });
      log(`swap requested: ${modelId}`);
    } catch (e) {
      const reason = `swap to ${modelId} rejected by control service: ${e instanceof Error ? e.message : e}`;
      if (gateMode === "strict") throw new Error(reason, { cause: e });
      return { kind: "passthrough", code: "swap-rejected", reason };
    }

    // Poll until the exact model is verified loaded, or timeout.
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (isSuperseded?.()) throw new SupersededError();
      await sleep(pollMs);
      let cur: Status | null = null;
      try {
        cur = await getStatus();
      } catch {
        // transient probe failure; keep polling
      }
      if (cur) {
        if (cur.state === "error") {
          const reason = `swap to ${modelId} failed: ${cur.message || "unknown error"}`;
          if (gateMode === "strict") throw new Error(reason);
          return { kind: "passthrough", code: "swap-failed", reason };
        }
        if (cur.ready && cur.active === modelId && (!expectedAlias || cur.loadedModel === expectedAlias)) {
          log(`ready and verified: ${cur.loadedModel}`);
          return { kind: "ready", status: cur };
        }
      }
      // Fallback for a service that is blind to the server (loopback probe vs
      // LAN bind): verify directly against the provider endpoint.
      if (expectedAlias !== null) {
        const loaded = await probeLoadedModel();
        if (loaded === expectedAlias) {
          log(`ready and verified via direct probe: ${loaded}`);
          return {
            kind: "ready",
            status: cur ?? { active: modelId, ready: true, serverUp: true, loadedModel: loaded, pid: null, state: "ready", message: "" },
          };
        }
      }
    }
    const reason = `timed out after ${Math.round(readyTimeoutMs / 1000)}s waiting for ${modelId} to load`;
    if (gateMode === "strict") throw new Error(reason);
    return { kind: "passthrough", code: "swap-timeout", reason };
  }

  // ---- Swap handling -----------------------------------------------------------

  /** Monotonic counter implementing "last selection wins". */
  let swapSeq = 0;

  /** Handle a /models selection: inventory check, swap, poll, verify. */
  async function handleSelection(modelId: string): Promise<void> {
    const seq = ++swapSeq;
    if (!source.models.some((m) => m.id === modelId)) {
      log(`selection ${modelId} is not a discovered model (static/local or no inventory yet); nothing to swap`);
      return;
    }
    const expectedAlias = source.aliases.get(modelId) ?? null;
    log(`model selected: ${modelId} (expected alias: ${expectedAlias ?? "n/a"})`);

    try {
      const outcome = await ensureReady(modelId, () => seq !== swapSeq, async () => {
        log(`swapping to ${modelId}`);
        await notify(`ModelSwap: swapping to ${modelId}…`);
      });
      if (outcome.kind === "ready") {
        await notify(`ModelSwap: ${modelId} loaded and verified (${outcome.status.loadedModel})`);
      } else {
        await warnThrottled(outcome.code, `ModelSwap: ${modelId} — prompt will use an unverified model: ${outcome.reason}`);
      }
    } catch (e) {
      if (e instanceof SupersededError) {
        log(`swap to ${modelId} superseded by a newer selection`);
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      err(`selection handling failed`, e);
      await notify(`ModelSwap: ${modelId} — ${msg}`);
    }
  }

  // ---- Wiring -----------------------------------------------------------------

  // Static rescue seed: models from opencode.json, published until the first
  // successful discovery so /models is never empty (e.g. box down at startup).
  const staticModels = readStaticModels(staticConfig, providerID);
  if (staticModels.length > 0) {
    log(`rescue seed: ${staticModels.length} static model(s) from ${staticConfig}`);
  }

  // Publish the model inventory. After the first successful discovery the
  // discovered list is authoritative; before that, the static rescue models.
  await ctx.provider.transform((editor) => {
    if (hasData) {
      editor.models.set(providerID, source.models);
    } else if (staticModels.length > 0) {
      editor.models.set(providerID, staticModels);
    }
  });

  // Initial discovery (never throws: refresh() swallows and notifies).
  await refresh();
  const timer = setInterval(() => void refresh(), refreshMs);

  // Readiness gate: before any llama.cpp request dispatches, guarantee the
  // requested model is loaded and verified — or pass through with a throttled
  // warning (gateMode "passthrough", default). Strict mode throws instead.
  await ctx.session.hook(
    "context",
    async (event) => {
      if (event.model.providerID !== providerID) return;
      const modelId = event.model.id;
      try {
        const outcome = await ensureReady(modelId);
        if (outcome.kind === "passthrough") {
          if (outcome.code === "not-managed") log(`gate passthrough: ${outcome.reason}`);
          else err(`gate passthrough for ${modelId}: ${outcome.reason}`, null);
          await warnThrottled(outcome.code, `ModelSwap: prompt passed through without verified model (${modelId}): ${outcome.reason}`);
        }
      } catch (e) {
        err(`gate blocked ${modelId} (strict mode)`, e);
        throw new Error(`ModelSwap: ${e instanceof Error ? e.message : e}`);
      }
    },
    { providerID },
  );

  // Trigger swaps on /models selections.
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.model.selected"], signal: controller.signal })) {
        if (event.data.model.providerID !== providerID) continue;
        void handleSelection(event.data.model.id).catch((e) => err("selection handling failed", e));
      }
    } catch (e) {
      if (!controller.signal.aborted) err("event stream ended", e);
    }
  })();

  log(
    `active: provider=${providerID} control=${controlUrl} probe=${providerBaseUrl ?? "off"} token=${token ? "set" : "MISSING"} gateMode=${gateMode} refreshMs=${refreshMs}`,
  );
  if (!token) {
    await notify("ModelSwap: no control-service token configured (env MODELSWAP_TOKEN or plugin option 'token')");
  }

  // Cleanup on unload.
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

// ---------------------------------------------------------------------------
// Plugin entry point
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "modelswap",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    if (!options.controlUrl) {
      console.error("[modelswap] missing required option 'controlUrl'; plugin inactive");
      return;
    }
    try {
      return await createModelSwap(options, ctx);
    } catch (e) {
      // Never crash the server on setup failure.
      console.error("[modelswap] setup failed:", e instanceof Error ? e.message : e);
    }
  },
});
