"""Server cifrato che gira sul pod, davanti a vLLM.

- vLLM ascolta solo su 127.0.0.1: dall'esterno si raggiunge unicamente questo server.
- Il browser e il server si accordano su chiavi temporanee (ECDH P-256), autenticate
  con il segreto di sessione contenuto nel link. Chi conosce solo il link (o registra
  il traffico) non può decifrare i messaggi.
- La sessione è "a uso singolo": il primo browser che completa l'handshake la occupa.
- Nessun contenuto delle conversazioni viene scritto su log o su disco.
- Dopo IDLE_MINUTES senza uso, o dopo MAX_HOURS, il pod si autodistrugge.
"""

import asyncio
import base64
import collections
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager

import httpx
import uvicorn
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

PROTOCOL = b"ephemeral-llm/v1"
RUNPOD_API = os.environ.get("RUNPOD_API_URL", "https://api.runpod.io/v2")


def b64e(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def mac(*parts: bytes) -> bytes:
    return hmac.new(SECRET, b"".join(parts), hashlib.sha256).digest()


SECRET = b64d(os.environ["SESSION_SECRET"])
ORIGIN = os.environ.get("ALLOWED_ORIGIN", "*")
MODEL = os.environ.get("MODEL", "huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2")
VLLM_ARGS = os.environ.get("VLLM_ARGS", "--max-model-len 8192")
VLLM_URL = os.environ.get("VLLM_URL", "http://127.0.0.1:8001")
SPAWN_VLLM = os.environ.get("SPAWN_VLLM", "1") == "1"
PORT = int(os.environ.get("PORT", "8000"))
IDLE_S = float(os.environ.get("IDLE_MINUTES", "20")) * 60
MAX_S = float(os.environ.get("MAX_HOURS", "4")) * 3600
LOAD_TIMEOUT_S = float(os.environ.get("LOAD_TIMEOUT_MINUTES", "30")) * 60


class State:
    ready = False
    sid: str | None = None
    key_in: AESGCM | None = None   # browser -> pod
    key_out: AESGCM | None = None  # pod -> browser
    seq = 0
    started = time.time()
    last_activity = time.time()


st = State()
@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(supervisor(getattr(app.state, "vllm", None)))
    yield
    task.cancel()


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[ORIGIN],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


def encrypt(obj: dict) -> str:
    iv = secrets.token_bytes(12)
    ct = st.key_out.encrypt(iv, json.dumps(obj).encode(), st.sid.encode() + b"|s2c")
    return b64e(iv + ct)


def decrypt(blob: str) -> dict:
    raw = b64d(blob)
    plain = st.key_in.decrypt(raw[:12], raw[12:], st.sid.encode() + b"|c2s")
    return json.loads(plain)


def open_request(body: dict) -> dict | None:
    """Decifra una richiesta e controlla che non sia una ripetizione di una vecchia."""
    if not st.sid or not hmac.compare_digest(str(body.get("sid", "")), st.sid):
        return None
    try:
        msg = decrypt(body["d"])
    except (InvalidTag, KeyError, ValueError):
        return None
    if not isinstance(msg.get("seq"), int) or msg["seq"] <= st.seq:
        return None
    st.seq = msg["seq"]
    return msg


@app.get("/status")
async def status():
    state = "ready" if st.ready else "loading"
    return {"state": state, "claimed": st.sid is not None, "model": MODEL.split("/")[-1]}


@app.post("/handshake")
async def handshake(request: Request):
    body = await request.json()
    if st.sid is not None:
        return JSONResponse({"error": "claimed"}, status_code=409)
    try:
        client_pub = b64d(body["pub"])
        client_mac = b64d(body["mac"])
        peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), client_pub)
    except (KeyError, ValueError):
        return JSONResponse({"error": "bad request"}, status_code=400)
    if not hmac.compare_digest(client_mac, mac(PROTOCOL, b"|client|", client_pub)):
        return JSONResponse({"error": "forbidden"}, status_code=403)

    priv = ec.generate_private_key(ec.SECP256R1())
    server_pub = priv.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    shared = priv.exchange(ec.ECDH(), peer)
    transcript = client_pub + server_pub
    okm = HKDF(
        algorithm=hashes.SHA256(),
        length=64,
        salt=hashlib.sha256(transcript).digest(),
        info=PROTOCOL,
    ).derive(shared)

    sid = secrets.token_urlsafe(16)
    st.key_in, st.key_out = AESGCM(okm[:32]), AESGCM(okm[32:])
    st.sid, st.seq = sid, 0
    st.last_activity = time.time()
    print("sessione occupata da un browser", flush=True)
    return {
        "pub": b64e(server_pub),
        "sid": sid,
        "mac": b64e(mac(PROTOCOL, b"|server|", transcript, sid.encode())),
    }


@app.post("/chat")
async def chat(request: Request):
    msg = open_request(await request.json())
    if msg is None:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not st.ready:
        return JSONResponse({"error": "loading"}, status_code=503)

    payload = {
        "model": "local",
        "messages": msg["messages"],
        "temperature": float(msg.get("temperature", 0.7)),
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    # Senza max_tokens vLLM può usare tutto il contesto rimasto libero
    if msg.get("max_tokens"):
        payload["max_tokens"] = int(msg["max_tokens"])

    async def events():
        st.last_activity = time.time()
        start = time.time()
        usage = None
        try:
            async with httpx.AsyncClient(timeout=None) as client:
                async with client.stream("POST", f"{VLLM_URL}/v1/chat/completions", json=payload) as r:
                    if r.status_code != 200:
                        yield f"data: {encrypt({'error': await model_error(r)})}\n\n"
                        return
                    async for line in r.aiter_lines():
                        if not line.startswith("data: ") or line == "data: [DONE]":
                            continue
                        chunk = json.loads(line[6:])
                        usage = chunk.get("usage") or usage
                        for choice in chunk.get("choices", []):
                            text = (choice.get("delta") or {}).get("content")
                            if text:
                                yield f"data: {encrypt({'t': text})}\n\n"
            done = {"done": True, "elapsed": round(time.time() - start, 2)}
            if usage:
                done["tokens"] = usage.get("completion_tokens")
            yield f"data: {encrypt(done)}\n\n"
        except httpx.HTTPError:
            yield f"data: {encrypt({'error': 'modello non raggiungibile'})}\n\n"
        finally:
            st.last_activity = time.time()

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


async def model_error(r: httpx.Response) -> str:
    """Messaggio d'errore leggibile di vLLM (es. conversazione oltre il contesto)."""
    try:
        detail = json.loads(await r.aread())
        detail = detail.get("message") or (detail.get("error") or {}).get("message") or ""
    except (ValueError, AttributeError):
        detail = ""
    if r.status_code == 400 and ("context" in detail or "maximum" in detail or "too long" in detail):
        return "La conversazione ha superato il contesto del modello: termina la sessione o ricarica la pagina per ripartire."
    return f"modello: HTTP {r.status_code} {detail[:200]}".strip()


@app.post("/end")
async def end(request: Request):
    msg = open_request(await request.json())
    if msg is None:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    asyncio.get_running_loop().call_later(1, lambda: asyncio.ensure_future(self_destruct("chiusa dal browser")))
    return {"d": encrypt({"ok": True})}


async def notify_bot(event: str, detail: str) -> None:
    """Avvisa il bot: "ready" quando il modello è carico, "ended" prima dell'autodistruzione.

    Il messaggio è firmato con il segreto di sessione: il bot lo accetta solo dal suo pod.
    """
    url, pod_id = os.environ.get("NOTIFY_URL"), os.environ.get("RUNPOD_POD_ID", "")
    if not url:
        return
    signature = mac(PROTOCOL, f"|{event}|".encode(), pod_id.encode(), b"|", detail.encode()).hex()
    body = {"pod": pod_id, "event": event, "detail": detail, "mac": signature}
    if event == "ended":
        body["reason"] = detail   # compatibilità con il bot precedente
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post(url, json=body)
            print(f"  avviso '{event}' al bot -> {r.status_code}", flush=True)
    except httpx.HTTPError as e:
        print(f"  avviso '{event}' al bot fallito: {type(e).__name__}", flush=True)


async def self_destruct(reason: str) -> None:
    """Elimina il pod tramite la chiave API che RunPod inietta in ogni pod."""
    print(f"autodistruzione: {reason}", flush=True)
    await notify_bot("ended", reason)
    key, pod_id = os.environ.get("RUNPOD_API_KEY"), os.environ.get("RUNPOD_POD_ID")
    if key and pod_id:
        headers = {"Authorization": f"Bearer {key}"}
        async with httpx.AsyncClient(timeout=30) as client:
            for method, url in (
                ("DELETE", f"{RUNPOD_API}/pods/{pod_id}"),
                ("POST", f"{RUNPOD_API}/pods/{pod_id}/stop"),
            ):
                try:
                    r = await client.request(method, url, headers=headers)
                    print(f"  {method} -> {r.status_code}", flush=True)
                    if r.is_success:
                        break
                except httpx.HTTPError as e:
                    print(f"  {method} fallita: {type(e).__name__}", flush=True)
    # Se l'API non ha funzionato, il controllo periodico del bot eliminerà il pod.
    os._exit(0)


async def supervisor(vllm: subprocess.Popen | None) -> None:
    """Aspetta che il modello sia pronto, poi sorveglia inattività e durata massima."""
    async with httpx.AsyncClient(timeout=5) as client:
        while True:
            now = time.time()
            if vllm is not None and vllm.poll() is not None:
                reason = f"vLLM terminato (codice {vllm.returncode})"
                # Solo durante il caricamento: non esiste ancora nessuna conversazione,
                # quindi il messaggio d'errore non può contenere nulla dell'utente.
                if not st.ready and (detail := vllm_error()):
                    reason += f": {detail}"
                await self_destruct(reason)
            if not st.ready:
                try:
                    if (await client.get(f"{VLLM_URL}/health")).status_code == 200:
                        st.ready = True
                        st.last_activity = time.time()
                        print(f"modello pronto in {now - st.started:.0f} s", flush=True)
                        asyncio.create_task(notify_bot("ready", f"{now - st.started:.0f}"))
                except httpx.HTTPError:
                    pass
                if not st.ready and now - st.started > LOAD_TIMEOUT_S:
                    await self_destruct("il modello non si è caricato in tempo")
            elif now - st.last_activity > IDLE_S:
                await self_destruct("inattività")
            if now - st.started > MAX_S:
                await self_destruct("durata massima raggiunta")
            await asyncio.sleep(5)


VLLM_TAIL: collections.deque[str] = collections.deque(maxlen=200)
EXCEPTION = re.compile(r"[\w.]*(?:Error|Exception): .*|CUDA out of memory.*")
# Errori "di facciata" di vLLM: dicono solo di guardare la causa vera più sopra
GENERIC = re.compile(r"Engine core initialization failed|see root cause above", re.I)


def vllm_error() -> str:
    """Causa dell'errore di vLLM (per l'avviso su Telegram): l'ultima eccezione specifica,
    saltando quelle generiche che rimandano alla causa "above"."""
    found = [m.group(0).strip() for line in VLLM_TAIL if (m := EXCEPTION.search(line))]
    specific = [e for e in found if not GENERIC.search(e)]
    pick = specific or found
    return pick[-1][:300] if pick else ""


def _pump(stream) -> None:
    """Inoltra l'output di vLLM ai log del pod e ne tiene le ultime righe."""
    for raw in iter(stream.readline, b""):
        line = raw.decode(errors="replace").rstrip()
        VLLM_TAIL.append(line)
        print(line, flush=True)


def start_vllm() -> subprocess.Popen | None:
    if not SPAWN_VLLM:
        return None
    host, port = VLLM_URL.split("//")[1].split(":")
    cmd = [
        sys.executable, "-m", "vllm.entrypoints.openai.api_server",
        "--model", MODEL,
        "--served-model-name", "local",
        "--host", host,
        "--port", port,
        *shlex.split(VLLM_ARGS),
    ]
    if os.environ.get("VLLM_COMMAND"):   # solo per i test
        cmd = shlex.split(os.environ["VLLM_COMMAND"])
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    threading.Thread(target=_pump, args=(proc.stdout,), daemon=True).start()
    return proc


if __name__ == "__main__":
    app.state.vllm = start_vllm()
    uvicorn.run(app, host="0.0.0.0", port=PORT, access_log=False, log_level="warning")
