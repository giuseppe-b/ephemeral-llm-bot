"""Prova tutto in locale, senza GPU: finto modello + server del pod + pagina web.

    python scripts/dev_local.py

Stampa un link da aprire nel browser. Ctrl+C per fermare.
"""

import base64
import functools
import http.server
import os
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB, VLLM, POD = 8090, 8091, 8092


class WebHandler(http.server.SimpleHTTPRequestHandler):
    """Serve web/ consentendo alla pagina di collegarsi al pod locale."""

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if self.path.split("?")[0] in ("/", "/index.html"):
            html = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
            html = html.replace("connect-src ", f"connect-src http://127.0.0.1:{POD} ")
            data = html.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            super().do_GET()

    def log_message(self, *args):
        pass


def main() -> None:
    secret = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    procs = [subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_vllm.py"), str(VLLM)])]
    env = {
        **os.environ,
        "SESSION_SECRET": secret,
        "ALLOWED_ORIGIN": f"http://127.0.0.1:{WEB}",
        "VLLM_URL": f"http://127.0.0.1:{VLLM}",
        "SPAWN_VLLM": "0",
        "PORT": str(POD),
        "RUNPOD_API_KEY": "",
    }
    procs.append(subprocess.Popen([sys.executable, str(ROOT / "pod" / "server.py")], env=env))

    handler = functools.partial(WebHandler, directory=str(ROOT / "web"))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", WEB), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    print(f"\nApri: http://127.0.0.1:{WEB}/#h=http://127.0.0.1:{POD}&k={secret}\n", flush=True)
    try:
        while all(p.poll() is None for p in procs):
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        for p in procs:
            p.kill()
        server.shutdown()


if __name__ == "__main__":
    main()
