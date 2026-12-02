#!/usr/bin/env python3
"""ModelSwap control service (Windows).

A tiny, dependency-free HTTP server (Python 3 stdlib only) that owns the
llama-server lifecycle on this box: it stops the currently loaded model and
starts a new one by running the matching per-model .bat file.

Endpoints:
    GET  /health   -> {"ok": true}                     (open, no auth)
    GET  /status   -> {active, ready, serverUp, loadedModel, pid, state, message}
    GET  /models   -> [{name, bat, alias, ctxSize, output, vision}]  (auth)
    POST /swap     -> body {"model": "<key>"}          (auth)

Configuration is read from config.json in the same directory. See
config.example.json for the expected shape.
"""

import json
import os
import re
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")

# Windows process-creation flags (used only on Windows; harmless elsewhere).
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200


def load_config():
    defaults = {
        "port": 8790,
        "models_dir": os.path.join(HERE, "models"),
        "token": "",
        "health_url": "http://127.0.0.1:8080/health",
        "models_url": "http://127.0.0.1:8080/v1/models",
        "default_model": None,
        "ready_timeout_s": 300,
        "poll_interval_s": 1.0,
        # Path to llama-server log file (relative to HERE or absolute).
        # Used to parse GPU layer offload info. Match this with --log-file in your bat files.
        "log_path": "llama-server.log",
    }
    if os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        for k, v in data.items():
            if v is not None:
                defaults[k] = v
    return defaults


CONFIG = load_config()

# ---- Shared mutable state (guarded by STATE_LOCK) ---------------------------
STATE_LOCK = threading.Lock()
STATE = {
    "active": None,    # model key currently targeted/loaded
    "ready": False,    # health_url returned 200 for the active model
    "serverUp": False, # last probe saw the llama-server port up
    "pid": None,       # PID of the launched process tree (cmd.exe) or None
    "state": "idle",   # idle | loading | ready | error
    "message": "",     # human-readable detail / last error
    "gpuLayers": None, # e.g. "66/66" from llama-server log, or None
}

# Log path for GPU layer parsing; configurable via config.json (default: same dir as service)
LOG_PATH = os.path.abspath(os.path.join(HERE, CONFIG.get("log_path", "llama-server.log")))
PREV_LOG_PATH = LOG_PATH + ".prev"

SWAP_LOCK = threading.Lock()  # only one swap at a time


def log(msg):
    print("[modelswap] %s" % msg, flush=True)


def rotate_logs():
    """Rotate llama-server logs: current -> .prev, discarding older .prev."""
    if os.path.exists(LOG_PATH):
        if os.path.exists(PREV_LOG_PATH):
            os.remove(PREV_LOG_PATH)
        os.rename(LOG_PATH, PREV_LOG_PATH)


def parse_gpu_layers():
    """Return 'X/Y' string from the current log, or None if not found."""
    try:
        with open(LOG_PATH, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                m = re.search(r"offloaded\s+(\d+)\/(\d+)\s+layers?\s+to\s+GPU", line)
                if m:
                    return "%s/%s" % (m.group(1), m.group(2))
    except Exception:
        pass
    return None


def probe_health():
    """Return True if llama-server /health returns HTTP 200."""
    try:
        with urllib.request.urlopen(CONFIG["health_url"], timeout=3.0) as resp:
            return resp.status == 200
    except Exception:
        return False


def probe_loaded_model():
    """Return the model id llama-server reports at /v1/models, or None.

    llama-server reports its --alias as the model id, so with unique aliases
    this identifies exactly which configuration is loaded.
    """
    try:
        with urllib.request.urlopen(CONFIG["models_url"], timeout=3.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        items = data.get("data") or data.get("models") or []
        if items:
            return items[0].get("id") or items[0].get("name")
    except Exception:
        pass
    return None


def parse_bat(path):
    """Extract launcher metadata from a .bat file.

    Handles `^` line continuations and quoted values via regex, which is
    sufficient for the flags we care about:
      --ctx-size / -c  -> ctxSize
      --n-predict      -> output (default 8192)
      --mmproj         -> vision
      --alias          -> display name reported by llama-server
    """
    meta = {"ctxSize": None, "output": 8192, "vision": False, "alias": None}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except Exception:
        return meta
    # Join continuation lines so flags split across lines still match.
    text = re.sub(r"\^\s*\r?\n", " ", text)
    m = re.search(r"(?:--ctx-size|(?<![\w-])-c)\s+(\d+)", text)
    if m:
        meta["ctxSize"] = int(m.group(1))
    m = re.search(r"--n-predict\s+(\d+)", text)
    if m:
        meta["output"] = int(m.group(1))
    meta["vision"] = "--mmproj" in text
    m = re.search(r"--alias\s+(\S+)", text)
    if m:
        meta["alias"] = m.group(1)
    return meta


def list_models():
    """List discoverable configs: one entry per .bat (files starting with _ are skipped)."""
    d = CONFIG["models_dir"]
    out = []
    if os.path.isdir(d):
        for fn in sorted(os.listdir(d)):
            if not fn.lower().endswith(".bat") or fn.startswith("_"):
                continue
            meta = parse_bat(os.path.join(d, fn))
            out.append({
                "name": fn[:-4],
                "bat": fn,
                "alias": meta["alias"],
                "ctxSize": meta["ctxSize"],
                "output": meta["output"],
                "vision": meta["vision"],
            })
    return out


def kill_current():
    """Stop the running llama-server: tracked tree first, then by image name."""
    with STATE_LOCK:
        pid = STATE["pid"]
    if pid:
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
            )
            log("killed tracked process tree pid=%s" % pid)
        except Exception as e:
            log("taskkill by pid failed: %s" % e)
    # Fallback / cleanup for the manual-start case (no tracked pid).
    try:
        subprocess.run(
            ["taskkill", "/F", "/IM", "llama-server.exe"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
        )
    except Exception as e:
        log("taskkill by image failed (maybe none running): %s" % e)


def wait_port_free(timeout_s=20.0):
    """Wait until the llama-server health endpoint stops answering."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if not probe_health():
            return True
        time.sleep(0.5)
    return not probe_health()


def readiness_poller(model_key):
    """Background thread: mark ready once health passes; error on timeout."""
    deadline = time.time() + CONFIG["ready_timeout_s"]
    while True:
        with STATE_LOCK:
            if STATE["active"] != model_key:
                return  # superseded by a newer swap
        if probe_health():
            gpu_layers = parse_gpu_layers()
            with STATE_LOCK:
                STATE.update(ready=True, serverUp=True, state="ready", message="",
                             gpuLayers=gpu_layers)
            log("model %s ready (gpu layers: %s)" % (model_key, gpu_layers or "unknown"))
            return
        with STATE_LOCK:
            STATE["serverUp"] = False
        if time.time() > deadline:
            with STATE_LOCK:
                STATE.update(
                    ready=False, serverUp=False, state="error",
                    message="timed out waiting for %s" % model_key,
                    gpuLayers=None,
                )
            log("model %s NOT ready (timeout)" % model_key)
            return
        time.sleep(CONFIG["poll_interval_s"])


def do_swap(model_key):
    """Validate + stop current + launch the target bat. Returns (http_code, payload)."""
    models = {m["name"]: m for m in list_models()}
    if model_key not in models:
        return 404, {"started": False, "model": model_key,
                     "error": "unknown model '%s' (available: %s)"
                              % (model_key, ", ".join(models) or "none")}

    with STATE_LOCK:
        if STATE["active"] == model_key and STATE["ready"]:
            return 200, {"started": False, "already": True, "model": model_key}
        # A swap to this model is already in flight: do not kill+restart it.
        if STATE["active"] == model_key and STATE["state"] == "loading":
            return 202, {"started": False, "alreadyLoading": True, "model": model_key}

    bat_path = os.path.join(CONFIG["models_dir"], models[model_key]["bat"])
    if not os.path.isfile(bat_path):
        return 500, {"started": False, "model": model_key,
                     "error": "bat file missing: %s" % bat_path}

    log("swap -> %s (%s)" % (model_key, bat_path))
    with STATE_LOCK:
        STATE.update(active=model_key, ready=False, serverUp=False, pid=None,
                     state="loading", message="stopping previous model", gpuLayers=None)

    kill_current()
    wait_port_free()
    rotate_logs()

    creationflags = 0
    if os.name == "nt":
        creationflags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    try:
        proc = subprocess.Popen(
            ["cmd", "/c", bat_path],
            cwd=os.path.dirname(bat_path),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            creationflags=creationflags,
            close_fds=True,
        )
    except Exception as e:
        with STATE_LOCK:
            STATE.update(state="error", message="launch failed: %s" % e)
        return 500, {"started": False, "model": model_key,
                     "error": "launch failed: %s" % e}

    with STATE_LOCK:
        STATE["pid"] = proc.pid
        STATE["message"] = "starting %s (pid=%s)" % (model_key, proc.pid)
    log("launched %s pid=%s" % (model_key, proc.pid))

    threading.Thread(target=readiness_poller, args=(model_key,), daemon=True).start()
    return 202, {"started": True, "model": model_key, "message": "started"}


def swap_serialized(model_key):
    with SWAP_LOCK:
        return do_swap(model_key)


class Handler(BaseHTTPRequestHandler):
    server_version = "ModelSwap/1.0"

    def _send(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        token = CONFIG.get("token", "")
        if not token:
            return True  # no token configured -> open (dev only)
        return self.headers.get("Authorization", "") == "Bearer " + token

    def log_message(self, fmt, *args):
        log("%s %s" % (self.address_string(), fmt % args))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            return self._send(200, {"ok": True})
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        if path == "/status":
            with STATE_LOCK:
                snap = dict(STATE)
            # Live probe so the plugin can verify the exact loaded model.
            server_up = probe_health()
            snap["serverUp"] = server_up
            snap["loadedModel"] = probe_loaded_model() if server_up else None
            return self._send(200, snap)
        if path == "/models":
            return self._send(200, list_models())
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        if path != "/swap":
            return self._send(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length else b"{}"
            data = json.loads(raw.decode("utf-8") or "{}")
        except Exception as e:
            return self._send(400, {"error": "bad request: %s" % e})
        model_key = data.get("model")
        if not model_key:
            return self._send(400, {"error": "missing 'model'"})

        code, payload = swap_serialized(model_key)
        self._send(code, payload)


def main():
    host = "0.0.0.0"
    port = int(CONFIG["port"])
    httpd = ThreadingHTTPServer((host, port), Handler)
    log("control service listening on %s:%s (models_dir=%s)"
        % (host, port, CONFIG["models_dir"]))
    if not CONFIG.get("token"):
        log("WARNING: no token configured; endpoints are OPEN")

    if CONFIG.get("default_model"):
        threading.Thread(
            target=swap_serialized, args=(CONFIG["default_model"],), daemon=True
        ).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
