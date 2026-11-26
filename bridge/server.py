#!/usr/bin/env python3
"""Local bridge between the Up Handler extension and a Claude Code session.

Extension -> bridge:  /log /status /result /report /image /analyze, polls /commands and /answer
Session   -> bridge:  POST /cmd (queue a command), POST /answer (reply to an /analyze request)

Everything the extension does is appended to data/events.log, screenshots land in
data/inbox/<id>.png and page scans/text in data/reports/<id>.txt.
"""
import base64
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

def load_env(path=Path(__file__).parent.parent / ".env"):
    """KEY=VALUE lines from the project's .env (if present); the real environment wins."""
    env = {}
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip("'\"")
    env.update({k: v for k, v in os.environ.items() if k.startswith("BRIDGE_")})
    return env


ENV = load_env()
HOST = ENV.get("BRIDGE_HOST", "127.0.0.1")
PORT = int(ENV.get("BRIDGE_PORT", "8765"))
DATA = Path(__file__).parent / "data"
INBOX = DATA / "inbox"
REPORTS = DATA / "reports"
EVENTS = DATA / "events.log"
for d in (INBOX, REPORTS):
    d.mkdir(parents=True, exist_ok=True)

lock = threading.Lock()
commands = []  # queued for the extension
answers = {}  # analyze id -> answer text
cmd_seq = 0


def event(kind, text):
    line = f"{time.strftime('%H:%M:%S')} [{kind}] {text}"
    with lock, EVENTS.open("a") as f:
        f.write(line + "\n")
    print(line, flush=True)


def save_image(img_id, data_url):
    path = INBOX / f"{img_id}.png"
    path.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))
    return path


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-headers", "content-type")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.reply({})

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/ping":
            return self.reply({"ok": True})
        if url.path == "/commands":
            with lock:
                out = commands[:]
                commands.clear()
            for c in out:
                event("sent", json.dumps(c))
            return self.reply({"commands": out})
        if url.path == "/answer":
            img_id = parse_qs(url.query).get("id", [""])[0]
            with lock:
                if img_id in answers:
                    return self.reply({"ready": True, "answer": answers.pop(img_id)})
            return self.reply({"ready": False})
        self.reply({"error": "not found"}, 404)

    def do_POST(self):
        global cmd_seq
        length = int(self.headers.get("content-length", 0))
        body = json.loads(self.rfile.read(length) or b"{}")
        p = urlparse(self.path).path

        if p == "/log":
            event(body.get("level", "info"), body.get("msg", ""))
        elif p == "/status":
            event("status", f"{body.get('status')} {body.get('step') or ''}".strip())
        elif p == "/result":
            event("result", f"{body.get('id')} {'OK' if body.get('ok') else 'FAIL'} {body.get('info') or ''}")
        elif p == "/report":
            kind = body.get("kind")
            data = body.get("data") or {}
            stem = REPORTS / f"{body.get('id') or int(time.time())}-{kind}"
            if kind == "json":
                path = stem.with_suffix(".json")
                path.write_text(json.dumps(data, indent=2, ensure_ascii=False))
            else:
                path = stem.with_suffix(".txt")
                text = data.get("text") if kind == "text" else "\n".join(data.get("elements", []))
                path.write_text(f"URL: {data.get('url')}\nTITLE: {data.get('title', '')}\n\n{text}")
            event("report", str(path))
        elif p == "/image":
            path = save_image(body["id"], body["image"])
            event("image", f"{path} ({body.get('url')})")
        elif p == "/analyze":
            path = save_image(body["id"], body["image"])
            event("ANALYZE", f"id={body['id']} image={path} url={body.get('url')} context={body.get('context')!r} question={body.get('question')!r}")
        elif p == "/cmd":
            with lock:
                cmd_seq += 1
                body.setdefault("id", f"c{cmd_seq}")
                commands.append(body)
            event("queued", json.dumps(body))
            return self.reply({"ok": True, "id": body["id"]})
        elif p == "/answer":
            with lock:
                answers[body["id"]] = body["answer"]
            event("answered", f"{body['id']}: {body['answer']}")
        else:
            return self.reply({"error": "not found"}, 404)
        self.reply({"ok": True})


if __name__ == "__main__":
    event("bridge", f"listening on http://{HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
