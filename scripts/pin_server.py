"""Stampa SERVER_URL e SERVER_SHA256 da mettere nelle variabili del Worker.

    python scripts/pin_server.py

L'URL punta a un commit preciso (immutabile) e l'impronta viene verificata dal pod
prima di eseguire il server: nessuno può sostituirlo senza che il pod se ne accorga.
Va rieseguito (e le variabili aggiornate) ogni volta che pod/server.py cambia.
"""

import hashlib
import re
import subprocess
import sys

import requests

sys.stdout.reconfigure(encoding="utf-8")  # console di Windows


def git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


commit = git("rev-parse", "HEAD").decode().strip()
remote = git("remote", "get-url", "origin").decode().strip()
owner_repo = re.search(r"github\.com[:/](.+?)(?:\.git)?$", remote).group(1)

if git("status", "--porcelain", "pod/server.py").strip():
    raise SystemExit("pod/server.py ha modifiche non committate: fai commit e push prima.")
if git("branch", "-r", "--contains", commit).strip() == b"":
    raise SystemExit("Il commit corrente non è su GitHub: fai push prima.")

content = git("show", f"{commit}:pod/server.py")
url = f"https://raw.githubusercontent.com/{owner_repo}/{commit}/pod/server.py"
sha = hashlib.sha256(content).hexdigest()

print(f"SERVER_URL    = {url}")
print(f"SERVER_SHA256 = {sha}")

r = requests.get(url, timeout=30)
if r.status_code != 200:
    print(f"\n⚠️  GitHub risponde {r.status_code}: il pod non riuscirà a scaricare il server "
          "(il repository è privato?).")
elif hashlib.sha256(r.content).hexdigest() != sha:
    print("\n⚠️  Il file scaricato da GitHub ha un'impronta diversa!")
else:
    print("\n✔ verificato: GitHub serve esattamente questo file.")
