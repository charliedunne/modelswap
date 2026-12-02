/**
 * ModelSwap plugin smoke test.
 *
 * Runs the real createModelSwap() against mock control services (in-process
 * HTTP servers) and a mock plugin context, then asserts:
 *   1. discovery publishes the model list via provider transform
 *      (after the static rescue seed);
 *   2. selecting the already-active+verified model does NOT post /swap;
 *   3. selecting another model posts /swap and completes once the exact
 *      alias is reported loaded;
 *   4. an unreachable control service publishes the static rescue models
 *      (list never empty);
 *   5. inventory changes trigger a provider reload with the new list;
 *   6. a manually-started model (serverUp + matching alias, not tracked by
 *      the service) does NOT trigger a swap;
 *   7. selecting a static (unmanaged) model does NOT post /swap;
 *   8. gate passes through (no throw) when the service dies mid-session
 *      (default gateMode "passthrough");
 *   9. gate throws in gateMode "strict" when the service is unreachable;
 *   10. loopback-blind service (serverUp=false) + expected alias loaded per
 *       direct probe -> ready immediately, no swap, no stall;
 *   11. real swap while the service stays blind -> poll loop confirms via
 *       direct probe;
 *   12. passthrough gateMode: probe never matches -> prompt released at
 *       timeout, no abort;
 *   13. strict gateMode: probe never matches -> throw at timeout.
 *
 * Run: node test/smoke.ts   (Node >= 23.6, native TS type stripping)
 */

import http from "node:http";
import assert from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelSwap } from "../src/index.ts";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";

// ---- Mock control service ---------------------------------------------------

/** The 7 real configs (as the Windows service would parse them). */
const MODELS = [
  { name: "inkling-2_base", bat: "inkling-2_base.bat", alias: "inkling-2-mini-192K", ctxSize: 196608, output: 8192, vision: true },
  { name: "qwen38_128kt", bat: "qwen38_128kt.bat", alias: "Qwen3.8-128VRAM", ctxSize: 112640, output: 8192, vision: false },
  { name: "qwen38_128kt_uncensored", bat: "qwen38_128kt_uncensored.bat", alias: "Qwen3.8-128VRAM-Uncensored", ctxSize: 112640, output: 8192, vision: false },
  { name: "qwen38_vision_32kt", bat: "qwen38_vision_32kt.bat", alias: "Qwen3.8-32VRAM", ctxSize: 32768, output: 8192, vision: true },
  { name: "qwen38_vision_48kt", bat: "qwen38_vision_48kt.bat", alias: "Qwen3.8-48VRAM", ctxSize: 49152, output: 8192, vision: true },
  { name: "qwen38_vision_64kt", bat: "qwen38_vision_64kt.bat", alias: "Qwen3.8-64VRAM", ctxSize: 65536, output: 8192, vision: true },
  { name: "qwen38_vision_64kt_uncensored", bat: "qwen38_vision_64kt_uncensored.bat", alias: "Qwen3.8-64VRAM-Uncensored", ctxSize: 65536, output: 8192, vision: true },
];

interface SvcState {
  models: typeof MODELS;
  active: string | null;
  ready: boolean;
  serverUp: boolean;
  loadedModel: string | null;
  swaps: string[];
  /** ms a swap stays "loading" before becoming ready */
  loadDelayMs: number;
  /** simulate a service blind to the server (loopback probe vs LAN bind): after /swap it never reports ready/serverUp */
  blind?: boolean;
}

function newSvc(): SvcState {
  return { models: [...MODELS], active: null, ready: false, serverUp: false, loadedModel: null, swaps: [], loadDelayMs: 120 };
}

function startService(svc: SvcState): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== "Bearer testtok") return send(401, { error: "unauthorized" });
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/models") return send(200, svc.models);
    if (req.method === "GET" && url === "/status")
      return send(200, {
        active: svc.active, ready: svc.ready, serverUp: svc.serverUp, loadedModel: svc.loadedModel, pid: 1,
        state: svc.ready ? "ready" : svc.active ? "loading" : "idle", message: "",
      });
    if (req.method === "POST" && url === "/swap") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const model = JSON.parse(body || "{}").model as string;
        svc.swaps.push(model);
        if (!svc.models.some((m) => m.name === model)) return send(404, { error: `unknown model '${model}'` });
        svc.active = model;
        svc.ready = false;
        svc.serverUp = false;
        svc.loadedModel = null;
        if (!svc.blind) {
          setTimeout(() => {
            svc.ready = true;
            svc.serverUp = true;
            svc.loadedModel = svc.models.find((m) => m.name === model)?.alias ?? null;
          }, svc.loadDelayMs);
        }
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

// ---- Mock llama-server (provider endpoint) ------------------------------------

/**
 * Minimal stand-in for the real llama-server: serves GET /v1/models (and
 * /models) reporting whatever alias is currently "loaded". 503 while nothing
 * is loaded, like a server that is still starting up.
 */
function startLlama(loaded: { current: string | null }): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      if (loaded.current === null) {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "model loading" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: loaded.current }] }));
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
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

// ---- Mock plugin context ------------------------------------------------------

interface MockCtx {
  ctx: PluginContext;
  transformCalls: Array<{ providerID: string; models: unknown[] }>;
  reloads: number;
  queueEvent(modelId: string): void;
  /** The "context" readiness-gate hook, once registered. */
  contextHook(): ((event: { model: { providerID: string; id: string } }) => Promise<void>) | null;
  abort(): void;
}

function makeMockCtx(): MockCtx {
  let transformCb: ((editor: { models: { set(providerID: string, models: readonly unknown[]): void } }) => void) | null = null;
  const transformCalls: Array<{ providerID: string; models: unknown[] }> = [];
  let reloads = 0;
  const controller = new AbortController();
  const events: Array<{ data: { sessionID: string; model: { providerID: string; id: string } } }> = [];
  let waiter: ((v: IteratorResult<any>) => void) | null = null;
  const sessionHooks: Array<{ type: string; cb: (event: any) => Promise<void> }> = [];

  const makeEditor = () => ({
    models: { set: (providerID: string, models: readonly unknown[]) => transformCalls.push({ providerID, models: [...models] }) },
  });

  const ctx = {
    provider: {
      transform(cb: (editor: ReturnType<typeof makeEditor>) => void) {
        transformCb = cb;
        // Simulate registration: replay immediately.
        cb(makeEditor());
        return Promise.resolve({ dispose: async () => {} });
      },
      reload() {
        reloads++;
        if (transformCb) transformCb(makeEditor());
        return Promise.resolve();
      },
    },
    session: {
      hook(type: string, cb: (event: any) => Promise<void>) {
        sessionHooks.push({ type, cb });
        return Promise.resolve({ dispose: async () => {} });
      },
    },
    event: {
      subscribe(opts: { signal: AbortSignal }): AsyncIterable<any> {
        return {
          async *[Symbol.asyncIterator]() {
            while (!opts.signal.aborted) {
              if (events.length > 0) {
                yield events.shift()!;
              } else {
                const result = await new Promise<IteratorResult<any>>((resolve) => {
                  waiter = resolve;
                  opts.signal.addEventListener(
                    "abort",
                    () => resolve({ done: true, value: undefined }),
                    { once: true },
                  );
                });
                waiter = null;
                if (result.done) return;
                yield result.value;
              }
            }
          },
        };
      },
    },
  } as unknown as PluginContext;

  return {
    ctx,
    transformCalls,
    get reloads() {
      return reloads;
    },
    queueEvent(modelId: string) {
      const ev = { data: { sessionID: "ses_test", model: { providerID: "llama.cpp", id: modelId } } };
      if (waiter) waiter({ done: false, value: ev });
      else events.push(ev);
    },
    contextHook() {
      const h = sessionHooks.find((h) => h.type === "context");
      return h ? h.cb : null;
    },
    abort() {
      controller.abort();
      waiter?.({ done: true, value: undefined });
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `pred` is true or the deadline passes; returns whether it did. */
async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await sleep(50);
  }
  return pred();
}

// ---- Test ---------------------------------------------------------------------

async function main() {
  // Temp opencode.json with one static rescue model (P4 seed source).
  const dir = mkdtempSync(join(tmpdir(), "modelswap-test-"));
  const staticCfg = join(dir, "opencode.json");
  writeFileSync(
    staticCfg,
    JSON.stringify({
      provider: {
        "llama.cpp": {
          models: { rescue_static: { name: "Rescue Static", limit: { context: 112640, output: 8192 } } },
        },
      },
    }),
  );

  const svcA = newSvc();
  const { port: portA, close: closeA } = await startService(svcA);
  const urlA = `http://127.0.0.1:${portA}`;

  // Silence plugin console noise except for unexpected failures.
  const realLog = console.log;
  const realErr = console.error;
  let logs: string[] = [];
  let errLogs: string[] = [];
  const expectedErr = /discovery failed|gate passthrough for/;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  console.error = (...a: unknown[]) => {
    const line = a.join(" ");
    errLogs.push(line);
    if (!expectedErr.test(line)) realErr(...a); // unexpected -> surface it
  };

  try {
    // -- Plugin A (healthy box) -------------------------------------------------
    const mock = makeMockCtx();
    const cleanup = await createModelSwap(
      { controlUrl: urlA, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, staticConfigPath: staticCfg },
      mock.ctx,
    );

    // (1) rescue seed published first, then discovery publishes the 7 models
    await sleep(50);
    assert.ok(mock.transformCalls.length >= 2, `expected seed + discovery transform calls, got ${mock.transformCalls.length}`);
    const seed = mock.transformCalls[0];
    assert.strictEqual(seed.models.length, 1, "first publish is the static rescue seed");
    assert.strictEqual((seed.models[0] as { id: string }).id, "rescue_static");
    const pub = mock.transformCalls.find((c) => c.models.length === 7);
    assert.ok(pub, "discovered inventory (7 models) was published");
    const m64 = (pub!.models as Array<{ id: string; name: string; limit: { context: number; output: number } }>).find((m) => m.id === "qwen38_vision_64kt")!;
    assert.strictEqual(m64.name, "Qwen3.8-64VRAM");
    assert.deepStrictEqual(m64.limit, { context: 65536, output: 8192 });
    realLog("PASS 1: rescue seed published, then discovery published 7 models with correct name/limits");

    // (2) idempotency: active+ready+verified selection does not swap
    svcA.active = "qwen38_vision_64kt";
    svcA.ready = true;
    svcA.serverUp = true;
    svcA.loadedModel = "Qwen3.8-64VRAM";
    mock.queueEvent("qwen38_vision_64kt");
    await sleep(150);
    assert.deepStrictEqual(svcA.swaps, [], "no swap posted for already-active model");
    realLog("PASS 2: idempotent selection did not post /swap");

    // (3) real swap with exact-alias verification
    mock.queueEvent("qwen38_128kt");
    await sleep(60);
    assert.deepStrictEqual(svcA.swaps, ["qwen38_128kt"], "swap posted once");
    const ok3 = await waitUntil(() => logs.some((l) => l.includes("ready and verified: Qwen3.8-128VRAM")), 5_000);
    assert.ok(ok3, "swap completed with exact alias verification");
    realLog("PASS 3: swap posted, polled, and verified by exact alias");

    // (6) manual-start skip: serverUp + matching alias but not tracked -> no swap
    svcA.active = null;
    svcA.ready = false;
    svcA.serverUp = true;
    svcA.loadedModel = "Qwen3.8-128VRAM";
    const swapsBefore6 = svcA.swaps.length;
    mock.queueEvent("qwen38_128kt");
    const ok6 = await waitUntil(() => logs.some((l) => l.includes("skipping swap")), 5_000);
    assert.ok(ok6, "manual-start model detected via loadedModel alias");
    assert.strictEqual(svcA.swaps.length, swapsBefore6, "no swap posted for manually-loaded model");
    realLog("PASS 6: manually-started model (alias match) did not trigger a swap");

    // (7) static (unmanaged) selection does not post /swap
    const swapsBefore7 = svcA.swaps.length;
    mock.queueEvent("rescue_static");
    await sleep(150);
    assert.strictEqual(svcA.swaps.length, swapsBefore7, "no swap posted for unmanaged model");
    assert.ok(logs.some((l) => l.includes("rescue_static") && l.includes("not a discovered model")), "unmanaged selection logged");
    realLog("PASS 7: static (unmanaged) selection did not post /swap");

    // (5) inventory change triggers reload with the new list
    svcA.models.push({ name: "test_new", bat: "test_new.bat", alias: "TestNew", ctxSize: 8192, output: 4096, vision: false });
    const reloadsBefore = mock.reloads;
    await sleep(700); // > refreshMs
    assert.ok(mock.reloads > reloadsBefore, "provider.reload() called after inventory change");
    const last = mock.transformCalls[mock.transformCalls.length - 1];
    assert.strictEqual(last.models.length, 8, `expected 8 models after refresh, got ${last.models.length}`);
    realLog("PASS 5: inventory change triggered reload with updated list");

    cleanup();

    // -- Gate behavior when the service dies mid-session ------------------------
    const svcB = newSvc();
    const { port: portB, close: closeB } = await startService(svcB);
    const mockB = makeMockCtx();
    const cleanupB = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portB}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, staticConfigPath: staticCfg },
      mockB.ctx,
    );
    await sleep(100); // let discovery succeed while the service is alive
    closeB();
    const hookB = mockB.contextHook();
    assert.ok(hookB, "context gate hook registered");

    // (8) default gateMode: unreachable service -> passthrough (no throw)
    await hookB!({ model: { providerID: "llama.cpp", id: "qwen38_128kt" } });
    assert.ok(errLogs.some((l) => l.includes("gate passthrough for qwen38_128kt")), "passthrough was logged");
    realLog("PASS 8: gate passed through (no abort) when the service is unreachable");

    // (9) strict gateMode: unreachable service -> throw
    const svcC = newSvc();
    const { port: portC, close: closeC } = await startService(svcC);
    const mockC = makeMockCtx();
    const cleanupC = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portC}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, gateMode: "strict", staticConfigPath: staticCfg },
      mockC.ctx,
    );
    await sleep(100); // discovery succeeds while alive
    closeC();
    const hookC = mockC.contextHook()!;
    let threw = false;
    try {
      await hookC({ model: { providerID: "llama.cpp", id: "qwen38_128kt" } });
    } catch (e) {
      threw = true;
      assert.ok(String(e).includes("unreachable"), `strict gate should mention unreachable, got: ${e}`);
    }
    assert.ok(threw, "strict gate throws when the service is unreachable");
    realLog("PASS 9: strict gate aborts (throws) when the service is unreachable");

    cleanupB();
    cleanupC();
    closeA();

    // -- Direct-probe fallback: service blind to the server (loopback vs LAN) --
    const llama = { current: "Qwen3.8-64VRAM" as string | null };
    const llamaSrv = await startLlama(llama);

    // (10) serverUp=false but the expected alias is loaded per direct probe ->
    // ready immediately, no swap, no stall
    const svcE = newSvc(); // active=null, ready=false, serverUp=false
    const { port: portE, close: closeE } = await startService(svcE);
    const mockE = makeMockCtx();
    const cleanupE = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portE}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, providerBaseUrl: `http://127.0.0.1:${llamaSrv.port}/v1`, staticConfigPath: staticCfg },
      mockE.ctx,
    );
    await sleep(100); // let discovery succeed while the service is alive
    const hookE = mockE.contextHook()!;
    const t10 = Date.now();
    await hookE({ model: { providerID: "llama.cpp", id: "qwen38_vision_64kt" } });
    const elapsed10 = Date.now() - t10;
    assert.ok(elapsed10 < 2_000, `direct probe should confirm readiness quickly, took ${elapsed10}ms`);
    assert.deepStrictEqual(svcE.swaps, [], "no swap posted when the direct probe already verified the model");
    assert.ok(logs.some((l) => l.includes("verified via direct probe")), "direct-probe verification was logged");
    realLog(`PASS 10: loopback-blind service + loaded alias -> ready in ${elapsed10}ms without swap`);

    // (11) real swap while the service stays blind: poll loop confirms via probe
    llama.current = null; // server down again
    const svcF = newSvc();
    svcF.blind = true; // after /swap it never reports ready/serverUp
    const { port: portF, close: closeF } = await startService(svcF);
    const mockF = makeMockCtx();
    const cleanupF = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portF}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, providerBaseUrl: `http://127.0.0.1:${llamaSrv.port}/v1`, staticConfigPath: staticCfg },
      mockF.ctx,
    );
    await sleep(100);
    const swapsBefore11 = svcF.swaps.length;
    mockF.queueEvent("qwen38_128kt");
    setTimeout(() => { llama.current = "Qwen3.8-128VRAM"; }, 400); // server comes up after the swap
    const ok11 = await waitUntil(() => logs.some((l) => l.includes("ready and verified via direct probe")), 5_000);
    assert.ok(ok11, "poll loop confirmed readiness via direct probe");
    assert.deepStrictEqual(svcF.swaps.slice(swapsBefore11), ["qwen38_128kt"], "swap posted exactly once for the blind service");
    realLog("PASS 11: swap verified via direct probe while the service stays blind");

    // (12) passthrough gateMode: probe never matches -> prompt released at timeout, no throw
    llama.current = null;
    const svcG = newSvc();
    svcG.blind = true;
    const { port: portG, close: closeG } = await startService(svcG);
    const mockG = makeMockCtx();
    const cleanupG = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portG}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 1_500, providerBaseUrl: `http://127.0.0.1:${llamaSrv.port}/v1`, staticConfigPath: staticCfg },
      mockG.ctx,
    );
    await sleep(100);
    const hookG = mockG.contextHook()!;
    const t12 = Date.now();
    await hookG({ model: { providerID: "llama.cpp", id: "qwen38_128kt" } }); // must not throw
    const elapsed12 = Date.now() - t12;
    assert.ok(elapsed12 >= 1_400, `expected the gate to hold until timeout, took ${elapsed12}ms`);
    assert.ok(errLogs.some((l) => l.includes("gate passthrough for qwen38_128kt") && l.includes("timed out")), "timeout passthrough was logged");
    realLog(`PASS 12: unverified model -> prompt released at timeout (${elapsed12}ms), no abort`);

    // (13) strict gateMode: probe never matches -> throw at timeout
    const svcH = newSvc();
    svcH.blind = true;
    const { port: portH, close: closeH } = await startService(svcH);
    const mockH = makeMockCtx();
    const cleanupH = await createModelSwap(
      { controlUrl: `http://127.0.0.1:${portH}`, token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 1_500, gateMode: "strict", providerBaseUrl: `http://127.0.0.1:${llamaSrv.port}/v1`, staticConfigPath: staticCfg },
      mockH.ctx,
    );
    await sleep(100);
    const hookH = mockH.contextHook()!;
    let threw13 = false;
    try {
      await hookH({ model: { providerID: "llama.cpp", id: "qwen38_128kt" } });
    } catch (e) {
      threw13 = true;
      assert.ok(String(e).includes("timed out"), `strict gate should mention the timeout, got: ${e}`);
    }
    assert.ok(threw13, "strict gate throws on swap timeout");
    realLog("PASS 13: strict gate aborts (throws) when the model never verifies");

    cleanupE();
    cleanupF();
    cleanupG();
    cleanupH();
    closeE();
    closeF();
    closeG();
    closeH();
    llamaSrv.close();

    // -- Plugin D (box down from the start): rescue seed keeps /models non-empty -
    const dead = makeMockCtx();
    const cleanup2 = await createModelSwap(
      { controlUrl: "http://127.0.0.1:1", token: "testtok", refreshMs: 250, pollMs: 40, readyTimeoutMs: 8_000, staticConfigPath: staticCfg },
      dead.ctx,
    );
    await sleep(400); // let discovery fail at least once
    assert.ok(dead.transformCalls.length >= 1, "transform published something while box is down");
    const lastDead = dead.transformCalls[dead.transformCalls.length - 1];
    assert.strictEqual(lastDead.models.length, 1, `expected only the rescue seed, got ${lastDead.models.length}`);
    assert.strictEqual((lastDead.models[0] as { id: string }).id, "rescue_static");
    realLog("PASS 4: unreachable box -> static rescue models published (list never empty)");
    cleanup2();
  } finally {
    console.log = realLog;
    console.error = realErr;
    rmSync(dir, { recursive: true, force: true });
  }

  realLog("\nALL SMOKE TESTS PASSED");
  process.exit(0);
}

main().catch((e) => {
  console.error("SMOKE TEST FAILED:", e);
  process.exit(1);
});
