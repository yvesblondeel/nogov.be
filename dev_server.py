#!/usr/bin/env python3
"""Local preview server for nogov.be (serves static files + auto-refreshes data/feeds.json)."""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import time
import urllib.parse

ROOT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import fetch_feeds  # noqa: E402

PORT = int(os.environ.get("PORT", "8080"))
CACHE_TTL_SECONDS = 120
_last_refresh_ts = 0.0


def ensure_fresh_feeds(force: bool = False) -> bytes:
    global _last_refresh_ts
    now = time.time()
    out_path = fetch_feeds.DEFAULT_OUTPUT_PATH
    if force or not out_path.exists() or (now - _last_refresh_ts) >= CACHE_TTL_SECONDS:
        payload = fetch_feeds.write_feeds_json(out_path)
        _last_refresh_ts = now
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")
    return out_path.read_bytes()


class NoGovHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in ("/data/feeds.json", "/api/feeds"):
            qs = urllib.parse.parse_qs(parsed.query)
            force = "refresh" in qs
            body = ensure_fresh_feeds(force=force)
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/":
            self.path = "/index.html"
        return super().do_GET()


if __name__ == "__main__":
    os.chdir(ROOT_DIR)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), NoGovHandler)
    print(f"nogov.be local server running at http://127.0.0.1:{PORT}")
    server.serve_forever()
