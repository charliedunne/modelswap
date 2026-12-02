/**
 * ModelSwap TUI part smoke test.
 *
 * Imports the REAL src/tui.ts module (no mocks of the module itself) and
 * runs setup() against a mock PluginContext + a mock control service
 * (same style as test/smoke.ts). Verifies:
 *   1. the default export is a valid plugin shape;
 *   2. module import + setup() run without throwing (the only silent
 *      kill-switches on OpenCode 2.3.x hosts: anything thrown there vanishes
 *      with no trace);
 *   3. keymap.layer is called with valid swap + ms-status commands
 *      (slash declarations for prompt completion);
 *   4. NO slot claim is registered — the host cannot render external-plugin
 *      slot claims on 2.3.x (the plugin realm has no renderer context; the
 *      claim would throw "No renderer found" and be swallowed by the
 *      PluginBoundary), so the footer is deliberately gone;
 *   5. /swap (explicit arg) POSTs /swap and reports success via toast;
 *   6. /ms-status renders the status in an alert dialog.
 *
 * Run: node test/tui-smoke.ts   (Node >= 23.6, native TS type stripping)
 */

import assert from "node:assert";
import http from "node:http";

interface MockTui {
  ctx: any;
  toasts: Array<{ title?: string; message?: string; variant?: string }>;
  alerts: Array<{ title?: string; message?: string }>;
  selects: Array<{ title?: string; options: Array<{ title: string; value: any }> }>;
  slotClaims: unknown[];
  layer?: { mode?: string; commands: Array<Record<string, unknown>> };
}

function makeCtx(): MockTui {
  const recorded: MockTui = {
    ctx: undefined,
    toasts: [],
    alerts: [],
    selects: [],
    slotClaims: [],
  };

  recorded.ctx = {
    options: { controlUrl: "", providerBaseUrl: "http://127.0.0.1:1" },
    ui: {
      slot: () => {
        recorded.slotClaims.push(true);
        return () => {};
      },
      toast: {
        show: async (opts: { title?: string; message?: string; variant?: string }) => {
          recorded.toasts.push(opts);
        },
      },
      dialog: {
        select: async (opts: { title?: string; options: Array<{ title: string; value: any }> }) => {
          recorded.selects.push(opts);
          return opts.options[0]?.value;
        },
        alert: async (opts: { title?: string; message?: string }) => {
          recorded.alerts.push(opts);
        },
        confirm: async () => undefined,
        prompt: async () => undefined,
        show: () => undefined,
        clear: () => undefined,
      },
      format: { path: (v: string) => v },
    },
    keymap: {
      layer: (factory: () => { mode?: string; commands?: Array<Record<string, unknown>> }) => {
        const layer = factory();
        recorded.layer = { mode: layer.mode, commands: layer.commands ?? [] };
      },
      dispatch: () => undefined,
      shortcuts: [],
      commands: [],
      pending: undefined,
      active: undefined,
      mode: undefined,
    },
    storage: {
      store: () => ({ dispose: () => undefined }),
      memory: () => ({ dispose: () => undefined }),
    },
  };

  return recorded;
}

// ---- Mock control service -----------------------------------------------------

const MODELS = [
  { name: "qwen38_vision_64kt", bat: "qwen38_vision_64kt.bat", alias: "Qwen3.8-64VRAM", ctxSize: 65536, output: 8192, vision: true },
];

const readyStatus = {
  active: "qwen38_vision_64kt",
  ready: true,
  serverUp: true,
  loadedModel: "Qwen3.8-64VRAM",
  pid: 1,
  state: "ready",
  message: "",
};

function startService(opts: { swaps: string[] }): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && req.url === "/status") return send(200, readyStatus);
    if (req.method === "GET" && req.url === "/models") return send(200, MODELS);
    if (req.method === "POST" && req.url === "/swap") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const model = JSON.parse(body || "{}").model as string;
        opts.swaps.push(model);
        return send(202, { started: true, model });
      });
      return;
    }
    send(404, { error: "not found" });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as { port: number }).port,
        close: () => {
          server.close();
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        },
      }),
    ),
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mod = await import("../src/tui.ts");
  const plugin = mod.default;
  assert.ok(plugin, "default export exists");
  assert.strictEqual(typeof plugin.setup, "function", "setup() exists");
  assert.ok(plugin.id, "plugin id exists");

  const swaps: string[] = [];
  const svc = await startService({ swaps });

  const mock = makeCtx();
  mock.ctx.options.controlUrl = `http://127.0.0.1:${svc.port}`;

  plugin.setup(mock.ctx); // must not throw

  // -- 1) no slot claim, commands registered ——————————————————————————————————
  assert.strictEqual(mock.slotClaims.length, 0, "no slot claim is registered (host cannot render external claims)");

  const commands = mock.layer?.commands ?? [];
  const swapCmd = commands.find((c) => c.id === "modelswap.swap");
  const statusCmd = commands.find((c) => c.id === "modelswap.status");
  assert.ok(swapCmd, "modelswap.swap registered");
  assert.ok(statusCmd, "modelswap.status registered");
  for (const c of commands) {
    assert.strictEqual(typeof c.run, "function", `${c.id} has a run handler`);
    assert.ok(c.slash, `${c.id} has a slash declaration for prompt completion`);
    assert.strictEqual(typeof (c.slash as { name?: string }).name, "string");
  }
  assert.strictEqual(mock.layer?.mode, "global");
  console.log("PASS 1: module import + setup() run without throwing");
  console.log("PASS 2: no slot claim; swap + ms-status registered with slash declarations");

  // -- 2) /swap with explicit arg ——————————————————————————————————————————————
  await (swapCmd!.run as (input?: string) => Promise<void>)("qwen38_vision_64kt");
  assert.deepStrictEqual(swaps, ["qwen38_vision_64kt"], "POST /swap sent with the requested model");
  assert.ok(
    mock.toasts.some((t) => t.message?.includes("loaded and verified")),
    "swap reported verified success",
  );
  console.log("PASS 3: /swap POSTs /swap and reports success via toast");

  // -- 3) /swap with no arg opens the picker ——————————————————————————————————
  await (swapCmd!.run as (input?: string) => Promise<void>)();
  assert.strictEqual(mock.selects.length, 1, "picker dialog opened");
  assert.ok(mock.selects[0]!.options.some((o) => o.value === "qwen38_vision_64kt"), "picker lists the model");
  console.log("PASS 4: /swap without an argument opens the picker dialog");

  // -- 4) /ms-status —————————————————————————————————————————————————————————
  await (statusCmd!.run as () => Promise<void>)();
  assert.strictEqual(mock.alerts.length, 1, "status dialog opened");
  assert.ok(mock.alerts[0]!.message?.includes("active=qwen38_vision_64kt"), "status message names the active model");
  console.log("PASS 5: /ms-status renders the status in an alert dialog");

  svc.close();
  console.log("ALL TUI SMOKE TESTS PASSED");
  process.exit(0);
}

main().catch((e) => {
  console.error("TUI SMOKE TEST FAILED:", e);
  process.exit(1);
});
