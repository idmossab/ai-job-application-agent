#!/usr/bin/env python3
"""Offline check of the answer cache: python3 ollama-proxy/cache-test.py (fake upstream on loopback, no Ollama)."""
import http.client, importlib.util, json, os, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.dont_write_bytecode = True
calls = []


class Fake(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append(body)
        out = json.dumps({"done": True, "done_reason": body["reason"], "message": {"content": body["content"]}}).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(out)

    def log_message(self, *a): pass


def serve(server):
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_address[1]


with tempfile.TemporaryDirectory() as d:
    up = serve(ThreadingHTTPServer(("127.0.0.1", 0), Fake))
    os.environ.update(OLLAMA_PROXY_LISTEN="127.0.0.1", OLLAMA_UPSTREAM=f"http://127.0.0.1:{up}", OLLAMA_PROXY_ALLOWED_CLIENTS="127.0.0.1", CACHE_DIRECTORY=d)
    os.environ.pop("OLLAMA_PROXY_ROUTES", None)
    spec = importlib.util.spec_from_file_location("p", Path(__file__).with_name("ollama_proxy.py")); p = importlib.util.module_from_spec(spec); spec.loader.exec_module(p)
    p.Relay.log_message = lambda *a: None
    port = serve(ThreadingHTTPServer(("127.0.0.1", 0), p.Relay))

    def ask(reason="stop", content='{"a":1}'):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("POST", "/api/chat", json.dumps({"reason": reason, "content": content}), {"Content-Type": "application/json"})
        r = c.getresponse(); return r.read(), r.getheader("X-Cache")

    first, second = ask(), ask()
    assert first[0] == second[0] and (first[1], second[1]) == (None, "hit") and len(calls) == 1
    ask(content='{"a":2}'); assert len(calls) == 2, "another body is another question"
    for bad in (dict(reason="length"), dict(content="{broken")):  # truncated or invalid answers are never kept
        n = len(calls); ask(**bad); ask(**bad); assert len(calls) == n + 2
    f = next(Path(d).glob("*.json")); assert f.stat().st_mode & 0o777 == 0o600
    for f in Path(d).glob("*.json"): os.utime(f, (0, 0))
    n = len(calls); ask(); assert len(calls) == n + 1, "expired"
print("ollama-proxy cache tests ok")
