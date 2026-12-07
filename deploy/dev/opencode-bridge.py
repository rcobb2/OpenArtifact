#!/usr/bin/env python3
"""
Dev-only bridge: an OpenAI-compatible /v1/chat/completions endpoint backed by
an OpenCode server's one-shot text generation.

Lets the Studio harness be exercised against any model an OpenCode server can
reach (Claude via claude-agent, OpenAI, the campus LiteLLM) before choosing a
production inference provider. The Studio code is unchanged; only
STUDIO_MODEL_URL / STUDIO_MODEL point here.

    python3 deploy/dev/opencode-bridge.py                 # local OpenCode service
    OPENCODE_PASSWORD=... python3 deploy/dev/opencode-bridge.py --server http://aihost01:49374

Then run the stack with:

    STUDIO_MODEL_URL=http://host.docker.internal:8787/v1 STUDIO_MODEL=claude-agent/sonnet \\
      BWS_PROJECT_ID=<uuid> deploy/local-up.sh -d

Agent mode (/v1/agent/turn): each Studio build gets an OpenCode session, in
its own directory, running a "foundry-studio" agent whose permissions deny
every tool except the build's Foundry MCP server. OpenCode runs the tool loop
natively; the bridge relays its event stream. Enable it with:

    STUDIO_AGENT_URL=http://host.docker.internal:8787/v1/agent \\
    STUDIO_MCP_BASE=http://localhost:4747/studio-mcp STUDIO_MODEL=openai/gpt-6-luna-fast ...

The model name is "<providerID>/<modelID>", as OpenCode lists them.

It calls `opencode api`, which handles server discovery and auth. Generation
is not streamed by OpenCode's one-shot route, so the reply is sent as stream
chunks once it is complete. Never expose this beyond loopback: it spends
whatever credentials the OpenCode server holds.
"""

import argparse
import base64
import hmac
import json
import os
import queue
import re
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ARGS = None
SERVICE_JSON = os.path.expanduser("~/.config/opencode/service.json")
BUILDS_DIR = os.path.join(os.environ.get("TMPDIR", "/tmp"), "foundry-studio-builds")


def to_prompt(messages):
    """Fold an OpenAI message list into the single prompt OpenCode takes."""
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    turns = [m for m in messages if m["role"] != "system"]
    history, last = turns[:-1], turns[-1]["content"] if turns else ""
    parts = []
    if system:
        parts.append("<instructions>\n" + system + "\n</instructions>")
    if history:
        parts.append("<conversation>\n" + "\n\n".join(
            f"{'User' if m['role'] == 'user' else 'Assistant'}: {m['content']}" for m in history
        ) + "\n</conversation>")
    parts.append("<request>\n" + last + "\n</request>")
    parts.append("Reply as the assistant described in the instructions.")
    return "\n\n".join(parts)


def generate(model, prompt):
    provider, _, model_id = model.partition("/")
    body = {"prompt": prompt, "model": {"providerID": provider, "id": model_id}}
    cmd = ["opencode", "api"]
    if ARGS.server:
        cmd += ["--server", ARGS.server]
    cmd += ["post", "/api/experimental/generate/text", "--data", json.dumps(body)]
    run = subprocess.run(cmd, capture_output=True, text=True, timeout=ARGS.timeout)
    out = run.stdout.strip()
    try:
        data = json.loads(out.splitlines()[0] if out else "{}")
    except json.JSONDecodeError:
        data = {}
    text = (data.get("data") or {}).get("text")
    if text is None:
        raise RuntimeError(data.get("message") or out[:300] or run.stderr[:300] or "no reply")
    return text


# ---------------------------------------------------------------- agent mode
_BASE = {"url": None, "at": 0.0}


def oc_base():
    """The local OpenCode service URL, from `opencode service status` (cached a minute)."""
    if _BASE["url"] and time.time() - _BASE["at"] < 60:
        return _BASE["url"]
    out = subprocess.run(["opencode", "service", "status"], capture_output=True, text=True, timeout=20).stdout
    m = re.search(r"https?://127\.0\.0\.1:\d+", out)
    if not m:
        raise RuntimeError("OpenCode service is not running")
    _BASE.update(url=m.group(0), at=time.time())
    return _BASE["url"]


def oc_auth():
    """Basic auth for the local service. Read per call, never stored or logged."""
    pw = json.load(open(SERVICE_JSON))["password"]
    return "Basic " + base64.b64encode(f"opencode:{pw}".encode()).decode()


def oc(method, path, body=None):
    req = urllib.request.Request(oc_base() + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": oc_auth(), "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"{}")


def agent_config(system, mcp_url):
    """Per-build OpenCode config: one locked-down agent and one MCP server."""
    return {
        "$schema": "https://opencode.ai/config.json",
        "agents": {
            "foundry-studio": {
                "description": "Foundry Studio builder",
                "mode": "primary",
                "system": system,
                # Last match wins: deny everything (shell, files, web, Code
                # Mode, every other MCP server), then allow only this build's
                # Foundry tools.
                "permissions": [
                    {"action": "*", "resource": "*", "effect": "deny"},
                    {"action": "foundry_*", "resource": "*", "effect": "allow"},
                ],
            }
        },
        "mcp": {"servers": {"foundry": {"type": "remote", "url": mcp_url, "oauth": False}}},
    }


def ensure_session(build_id, model, system, mcp_url):
    if not re.fullmatch(r"[a-f0-9]{16}", build_id or ""):
        raise ValueError("bad build id")
    d = os.path.join(BUILDS_DIR, build_id)
    os.makedirs(os.path.join(d, ".opencode"), exist_ok=True)
    cfg_path = os.path.join(d, ".opencode", "opencode.json")
    cfg = json.dumps(agent_config(system, mcp_url), indent=2)
    if not os.path.exists(cfg_path) or open(cfg_path).read() != cfg:
        open(cfg_path, "w").write(cfg)
        time.sleep(1.5)  # let OpenCode's config watcher pick it up
    sess_path = os.path.join(d, "session.json")
    if os.path.exists(sess_path):
        return json.load(open(sess_path))["id"], d
    provider, _, model_id = model.partition("/")
    created = oc("POST", "/api/session", {
        "agent": "foundry-studio", "title": f"Foundry Studio {build_id}",
        "model": {"providerID": provider, "id": model_id}, "location": {"directory": d},
    })
    sid = (created.get("data") or created)["id"]
    json.dump({"id": sid}, open(sess_path, "w"))
    return sid, d


def stream_events(q, stop):
    """Push OpenCode events onto q until stop is set."""
    req = urllib.request.Request(oc_base() + "/api/event", headers={"Authorization": oc_auth(), "Accept": "text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            q.put(("ready", None))
            for raw in r:
                if stop.is_set():
                    return
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("data:"):
                    try:
                        q.put(("event", json.loads(line[5:])))
                    except json.JSONDecodeError:
                        pass
    except Exception as e:  # surfaced as an error event
        q.put(("fail", str(e)))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        print(f"{self.address_string()} {fmt % a}", flush=True)

    def send_json(self, status, obj):
        buf = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(buf)))
        self.end_headers()
        self.wfile.write(buf)

    def do_GET(self):
        if self.path.rstrip("/") == "/v1/models":
            return self.send_json(200, {"object": "list", "data": [{"id": ARGS.default_model, "object": "model"}]})
        self.send_json(404, {"error": {"message": "not found"}})

    def sse(self, event, data):
        self.wfile.write(f"event: {event}\ndata: {json.dumps(data)}\n\n".encode())
        self.wfile.flush()

    def agent_turn(self, req):
        """Run one Studio turn as an OpenCode session prompt, relaying events."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        started = time.time()
        try:
            sid, _ = ensure_session(req["build_id"], req.get("model") or ARGS.default_model, req["system"], req["mcp_url"])
        except Exception as e:
            return self.sse("error", {"error": f"Could not start the agent session: {e}"})

        q, stop = queue.Queue(), threading.Event()
        threading.Thread(target=stream_events, args=(q, stop), daemon=True).start()
        kind, _ = q.get(timeout=30)
        if kind != "ready":
            return self.sse("error", {"error": "Could not subscribe to OpenCode events"})
        try:
            prompt = {"text": req["prompt"]}
            # Pasted pictures arrive as data: URLs, which OpenCode accepts as
            # file attachments (up to 20 MB each).
            files = [{"uri": f["uri"], "name": f.get("name", "image")} for f in req.get("files") or [] if f.get("uri")]
            if files:
                prompt["files"] = files
            oc("POST", f"/api/session/{sid}/prompt", prompt)
        except Exception as e:
            stop.set()
            return self.sse("error", {"error": f"OpenCode refused the prompt: {e}"})

        running, last_beat = False, time.time()
        try:
            while time.time() - started < ARGS.timeout:
                try:
                    kind, ev = q.get(timeout=15)
                except queue.Empty:
                    self.wfile.write(b": heartbeat\n\n"); self.wfile.flush()
                    continue
                if kind == "fail":
                    return self.sse("error", {"error": f"Lost the OpenCode event stream: {ev}"})
                d = ev.get("data") or {}
                if d.get("sessionID") != sid:
                    continue
                t = ev.get("type")
                if t == "session.execution.started":
                    running = True
                elif t == "session.text.delta":
                    running = True
                    self.sse("text", {"delta": d.get("delta", "")})
                elif t == "session.tool.input.started":
                    self.sse("tool_start", {"id": d.get("id"), "name": d.get("name")})
                elif t == "session.tool.called":
                    self.sse("tool_input", {"id": d.get("id"), "input": d.get("input")})
                elif t == "session.tool.success":
                    self.sse("tool_end", {"id": d.get("id"), "ok": True})
                elif t == "session.tool.failed":
                    self.sse("tool_end", {"id": d.get("id"), "ok": False, "error": (d.get("error") or {}).get("message")})
                elif t in ("session.execution.failed", "session.step.failed"):
                    return self.sse("error", {"error": (d.get("error") or {}).get("message") or t})
                elif t in ("session.execution.succeeded", "session.idle") and running:
                    print(f"agent turn {req['build_id']} done in {time.time() - started:.1f}s", flush=True)
                    return self.sse("done", {})
            self.sse("error", {"error": "The agent took too long."})
        finally:
            stop.set()

    def do_POST(self):
        # Off this machine (--bind 0.0.0.0) anyone who can reach the port could
        # drive your OpenCode, so require the Foundry's STUDIO_MODEL_KEY.
        token = os.environ.get("BRIDGE_TOKEN", "")
        if token and not hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {token}"):
            return self.send_json(401, {"error": {"message": "unauthorized"}})
        if self.path.rstrip("/") == "/v1/agent/turn":
            return self.agent_turn(json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}"))
        if self.path.rstrip("/") != "/v1/chat/completions":
            return self.send_json(404, {"error": {"message": "not found"}})
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        model = req.get("model") or ARGS.default_model
        started = time.time()
        try:
            text = generate(model, to_prompt(req.get("messages", [])))
        except Exception as e:  # surfaced to the Studio as a model error
            print(f"error after {time.time() - started:.1f}s: {e}", flush=True)
            return self.send_json(502, {"error": {"message": str(e)}})
        print(f"{model}: {len(text)} chars in {time.time() - started:.1f}s", flush=True)

        if not req.get("stream"):
            return self.send_json(200, {
                "object": "chat.completion", "model": model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            })
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        for i in range(0, len(text), 400):
            chunk = {"object": "chat.completion.chunk", "model": model,
                     "choices": [{"index": 0, "delta": {"content": text[i:i + 400]}}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def main():
    global ARGS
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--bind", default="127.0.0.1")  # anything else needs BRIDGE_TOKEN
    p.add_argument("--server", help="OpenCode server URL; default is the local background service")
    p.add_argument("--default-model", default="claude-agent/sonnet")
    p.add_argument("--timeout", type=int, default=600)
    ARGS = p.parse_args()
    if ARGS.bind not in ("127.0.0.1", "localhost", "::1") and not os.environ.get("BRIDGE_TOKEN"):
        raise SystemExit("--bind off loopback needs BRIDGE_TOKEN (the Foundry's STUDIO_MODEL_KEY)")
    print(f"opencode-bridge on http://{ARGS.bind}:{ARGS.port}/v1 -> {ARGS.server or 'local OpenCode service'}", flush=True)
    ThreadingHTTPServer((ARGS.bind, ARGS.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
