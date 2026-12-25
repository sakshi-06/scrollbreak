"""Local agent server for the ScrollBreak extension.

    python3 python/server.py          # leave it running while you use the extension

When the lock card appears, the extension's background script POSTs a question to /agent and reads back a stream of events (one JSON object per
line) while the agent runs: every LLM reply, tool call and tool result.

Browser tools (get_scroll_stats, set_session_limit, show_picks) need data or UI that
only the extension has. When the agent calls one, the server sends a "browser_tool" event, the extension
runs it and POSTs the result to /tool_result, and the agent continues.

Security: listens on 127.0.0.1 only, and only accepts requests from a Chrome extension page
(Origin: chrome-extension://...), so websites you visit can't use your agent or API key.
"""

from __future__ import annotations

import json
import os
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agent import MODEL, run_agent

HOST, PORT = "127.0.0.1", int(os.environ.get("AGENT_PORT", 8765))
BROWSER_TOOL_TIMEOUT_S = 20

_pending: dict[str, dict] = {}  # call_id -> {"event": Event, "result": dict | None}
_lock = threading.Lock()


class Disconnected(Exception):
    pass


class Handler(BaseHTTPRequestHandler):
    server_version = "ScrollBreakAgent/1.0"

    def log_message(self, fmt, *args):  # quieter console
        print("  [http]", fmt % args)

    def _origin_ok(self) -> bool:
        # Websites always send an Origin header on cross-site POSTs (and "null" from sandboxed frames), so:
        #  - Origin chrome-extension://...  -> the ScrollBreak extension: allowed
        #  - no Origin at all              -> the extension's service worker often sends none; websites can't: allowed
        #  - any other Origin              -> a website: rejected
        # The Host check blocks DNS-rebinding tricks (a website pointing its own domain at 127.0.0.1).
        host = self.headers.get("Host", "").split(":")[0]
        if host not in ("127.0.0.1", "localhost"):
            print(f"  [blocked] Host {host!r}")
            return False
        origin = self.headers.get("Origin")
        if origin is None or origin.startswith("chrome-extension://"):
            return True
        print(f"  [blocked] request from Origin {origin!r}")
        return False

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin", ""))
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, code: int, obj: dict):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if n > 100_000:
            raise ValueError("request too large")
        return json.loads(self.rfile.read(n) or b"{}")

    def do_OPTIONS(self):
        if not self._origin_ok():
            return self._json(403, {"error": "Only the ScrollBreak extension may use this server."})
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if not self._origin_ok():
            return self._json(403, {"error": "Only the ScrollBreak extension may use this server."})
        if self.path == "/health":
            return self._json(200, {"ok": True, "model": MODEL})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self._origin_ok():
            return self._json(403, {"error": "Only the ScrollBreak extension may use this server."})
        try:
            body = self._body()
        except (ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "Body must be JSON."})
        if self.path == "/tool_result":
            return self._tool_result(body)
        if self.path == "/agent":
            return self._agent(body)
        self._json(404, {"error": "not found"})

    def _tool_result(self, body: dict):
        with _lock:
            slot = _pending.get(str(body.get("call_id")))
        if not slot:
            return self._json(404, {"error": "No tool call is waiting with that call_id (it may have timed out)."})
        result = body.get("result")
        slot["result"] = result if isinstance(result, dict) else {"error": "The extension returned no result."}
        slot["event"].set()
        self._json(200, {"ok": True})

    def _agent(self, body: dict):
        query = str(body.get("query", "")).strip()[:3000]
        label = str(body.get("label", "question")).strip()[:40] or "question"
        if not query:
            return self._json(400, {"error": "Missing query."})
        run_id = uuid.uuid4().hex[:8]
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        def send(event: dict):
            try:
                self.wfile.write((json.dumps({"run_id": run_id, **event}, ensure_ascii=False) + "\n").encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                raise Disconnected() from None

        def browser_tool(name: str, args: dict) -> dict:
            call_id = uuid.uuid4().hex
            slot = {"event": threading.Event(), "result": None}
            with _lock:
                _pending[call_id] = slot
            try:
                send({"type": "browser_tool", "call_id": call_id, "name": name, "args": args})
                if not slot["event"].wait(BROWSER_TOOL_TIMEOUT_S):
                    return {"error": f"The extension did not answer within {BROWSER_TOOL_TIMEOUT_S}s. "
                                     "Is the lock card still open?"}
                return slot["result"]
            finally:
                with _lock:
                    _pending.pop(call_id, None)

        print(f"\n[agent {run_id}] {label}: {query[:120]}...")
        try:
            result = run_agent(query, browser_tool=browser_tool, on_event=send, label=label)
            print(f"[agent {run_id}] done: tools={result['tools_used']} log={result.get('log_file')}")
        except Disconnected:
            print(f"[agent {run_id}] page closed, stopped.")


if __name__ == "__main__":
    print(f"ScrollBreak agent server on http://{HOST}:{PORT}  (model: {MODEL})")
    print("Scroll Instagram/X until the lock card appears (or use 'Preview nudge'). Ctrl+C to stop.")
    try:
        ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
