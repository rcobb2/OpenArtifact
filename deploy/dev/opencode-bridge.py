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

The model name is "<providerID>/<modelID>", as OpenCode lists them.

It calls `opencode api`, which handles server discovery and auth. Generation
is not streamed by OpenCode's one-shot route, so the reply is sent as stream
chunks once it is complete. Never expose this beyond loopback: it spends
whatever credentials the OpenCode server holds.
"""

import argparse
import json
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ARGS = None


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

    def do_POST(self):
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
    p.add_argument("--bind", default="127.0.0.1")
    p.add_argument("--server", help="OpenCode server URL; default is the local background service")
    p.add_argument("--default-model", default="claude-agent/sonnet")
    p.add_argument("--timeout", type=int, default=600)
    ARGS = p.parse_args()
    print(f"opencode-bridge on http://{ARGS.bind}:{ARGS.port}/v1 -> {ARGS.server or 'local OpenCode service'}", flush=True)
    ThreadingHTTPServer((ARGS.bind, ARGS.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
