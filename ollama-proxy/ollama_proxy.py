#!/usr/bin/env python3
"""Restricted relay from the n8n Docker network to host Ollama (127.0.0.1 only).

Binds only to the ollama Docker network gateway, accepts only allowlisted client IPs
and allowlisted "METHOD /path" routes. Stdlib only, no shell, no writes.
Config (env): OLLAMA_PROXY_LISTEN, OLLAMA_PROXY_PORT, OLLAMA_UPSTREAM,
OLLAMA_PROXY_ALLOWED_CLIENTS, OLLAMA_PROXY_ROUTES, OLLAMA_PROXY_MAX_BODY.
"""
import http.client, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

LISTEN = os.environ.get("OLLAMA_PROXY_LISTEN") or os.environ["OLLAMA_GATEWAY"]
PORT = int(os.environ.get("OLLAMA_PROXY_PORT", "11435"))
UP = urlsplit(os.environ.get("OLLAMA_UPSTREAM", "http://127.0.0.1:11434"))
CLIENTS = {c.strip() for c in (os.environ.get("OLLAMA_PROXY_ALLOWED_CLIENTS") or os.environ["N8N_OLLAMA_IP"]).split(",") if c.strip()}
ROUTES = {r.strip() for r in os.environ.get("OLLAMA_PROXY_ROUTES", "GET /api/version,GET /api/tags,POST /api/chat").split(",") if r.strip()}
MAX_BODY = int(os.environ.get("OLLAMA_PROXY_MAX_BODY", str(1 << 20)))
TIMEOUT = int(os.environ.get("OLLAMA_PROXY_TIMEOUT", "600"))

# Never listen on all interfaces, and never relay to anything but loopback.
assert LISTEN not in ("0.0.0.0", "::", ""), "refusing to bind all interfaces"
assert UP.hostname in ("127.0.0.1", "localhost", "::1"), "upstream must be loopback"


def allowed(client, method, path):
    return client in CLIENTS and f"{method} {path}" in ROUTES


assert allowed(next(iter(CLIENTS)), "GET", "/api/tags") or "GET /api/tags" not in ROUTES
assert not allowed("10.0.0.9", "GET", "/api/tags") and not allowed(next(iter(CLIENTS)), "POST", "/api/pull")


class Relay(BaseHTTPRequestHandler):
    server_version = "ollama-proxy"
    sys_version = ""

    def _deny(self, code, msg):
        body = ('{"error":"%s"}' % msg).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _relay(self):
        path = urlsplit(self.path).path  # query strings are dropped
        if not allowed(self.client_address[0], self.command, path):
            return self._deny(403, "forbidden")
        length = int(self.headers.get("Content-Length") or 0)
        if self.headers.get("Transfer-Encoding") or length > MAX_BODY:
            return self._deny(413, "body too large or chunked")
        body = self.rfile.read(length) if length else None
        up = http.client.HTTPConnection(UP.hostname, UP.port or 80, timeout=TIMEOUT)
        try:
            up.request(self.command, path, body=body,
                       headers={"Content-Type": self.headers.get("Content-Type", "application/json")})
            resp = up.getresponse()
            self.send_response(resp.status)
            self.send_header("Content-Type", resp.getheader("Content-Type", "application/json"))
            self.end_headers()  # HTTP/1.0 + close: body ends at EOF, so streaming responses pass through
            while chunk := resp.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except OSError as e:
            self.log_error("upstream error: %s", e)
            if not self.wfile.closed:
                try:
                    self._deny(502, "upstream unavailable")
                except OSError:
                    pass
        finally:
            up.close()

    do_GET = do_POST = _relay

    def do_PUT(self): self._deny(403, "forbidden")
    do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_PUT

    def log_message(self, fmt, *args):  # one line per request, never bodies
        sys.stderr.write("%s %s\n" % (self.client_address[0], fmt % args))


if __name__ == "__main__":
    print(f"ollama-proxy {LISTEN}:{PORT} -> {UP.geturl()} clients={sorted(CLIENTS)} routes={sorted(ROUTES)}", flush=True)
    ThreadingHTTPServer((LISTEN, PORT), Relay).serve_forever()
