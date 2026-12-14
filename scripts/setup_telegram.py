"""Collega il bot Telegram al Worker (da eseguire una volta, o se cambi URL/segreto).

    python scripts/setup_telegram.py https://ephemeral-llm-bot.<tuo-account>.workers.dev

Legge TELEGRAM_BOT_TOKEN e TELEGRAM_WEBHOOK_SECRET dal file .env.
Se TELEGRAM_WEBHOOK_SECRET manca, ne genera uno: va messo sia nel .env sia nel Worker.
"""

import os
import secrets
import sys

import requests
from dotenv import load_dotenv

load_dotenv()
sys.stdout.reconfigure(encoding="utf-8")  # console di Windows

if len(sys.argv) != 2 or not sys.argv[1].startswith("https://"):
    raise SystemExit(__doc__)
worker_url = sys.argv[1]
token = os.getenv("TELEGRAM_BOT_TOKEN") or sys.exit("TELEGRAM_BOT_TOKEN mancante nel .env")
secret = os.getenv("TELEGRAM_WEBHOOK_SECRET")
if not secret:
    secret = secrets.token_urlsafe(32)
    print(f"Nuovo segreto del webhook (mettilo nel .env e nel Worker come TELEGRAM_WEBHOOK_SECRET):\n  {secret}\n")


def call(method: str, **params) -> dict:
    r = requests.post(f"https://api.telegram.org/bot{token}/{method}", json=params, timeout=30)
    data = r.json()
    if not data.get("ok"):
        raise SystemExit(f"{method}: {data.get('description')}")
    return data["result"]


call(
    "setWebhook",
    url=worker_url,
    secret_token=secret,
    allowed_updates=["message", "callback_query"],
    drop_pending_updates=True,
)
call("setMyCommands", commands=[
    {"command": "start", "description": "Scegli il modello e accendi una GPU privata"},
    {"command": "stop", "description": "Distrugge subito il pod"},
    {"command": "status", "description": "Stato e costo della sessione"},
    {"command": "modelli", "description": "Elenco dei modelli preimpostati"},
])
info = call("getWebhookInfo")
print(f"✔ Webhook impostato su {info['url']}")
