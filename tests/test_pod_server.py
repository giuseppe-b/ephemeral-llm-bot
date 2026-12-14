"""Test del protocollo cifrato del server del pod, con un finto vLLM.

Esegui con:  python -m pytest tests
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

ROOT = Path(__file__).resolve().parent.parent
PROTOCOL = b"ephemeral-llm/v1"


def b64e(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(url: str) -> None:
    for _ in range(100):
        try:
            httpx.get(url, timeout=1)
            return
        except httpx.HTTPError:
            time.sleep(0.1)
    raise TimeoutError(url)


@pytest.fixture()
def pod():
    """Avvia finto vLLM + server del pod; restituisce (url, segreto)."""
    secret = secrets.token_bytes(32)
    vllm_port, pod_port = free_port(), free_port()
    mock = subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_vllm.py"), str(vllm_port)])
    env = {
        **os.environ,
        "SESSION_SECRET": b64e(secret),
        "VLLM_URL": f"http://127.0.0.1:{vllm_port}",
        "SPAWN_VLLM": "0",
        "PORT": str(pod_port),
        "RUNPOD_API_KEY": "",
    }
    server = subprocess.Popen([sys.executable, str(ROOT / "pod" / "server.py")], env=env)
    url = f"http://127.0.0.1:{pod_port}"
    try:
        wait_for(f"http://127.0.0.1:{vllm_port}/health")
        wait_for(f"{url}/status")
        for _ in range(100):
            if httpx.get(f"{url}/status").json()["state"] == "ready":
                break
            time.sleep(0.2)
        yield url, secret
    finally:
        server.kill()
        mock.kill()


class Client:
    """Riproduce in Python quello che fa il browser."""

    def __init__(self, url: str, secret: bytes):
        self.url, self.secret, self.seq = url, secret, 0

    def mac(self, *parts: bytes) -> bytes:
        return hmac.new(self.secret, b"".join(parts), hashlib.sha256).digest()

    def handshake(self) -> httpx.Response:
        priv = ec.generate_private_key(ec.SECP256R1())
        pub = priv.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        r = httpx.post(f"{self.url}/handshake", json={
            "pub": b64e(pub), "mac": b64e(self.mac(PROTOCOL, b"|client|", pub)),
        })
        if r.status_code != 200:
            return r
        body = r.json()
        server_pub = b64d(body["pub"])
        transcript = pub + server_pub
        expected = self.mac(PROTOCOL, b"|server|", transcript, body["sid"].encode())
        assert hmac.compare_digest(b64d(body["mac"]), expected), "server non autentico"
        peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), server_pub)
        okm = HKDF(hashes.SHA256(), 64, hashlib.sha256(transcript).digest(), PROTOCOL).derive(
            priv.exchange(ec.ECDH(), peer)
        )
        self.sid = body["sid"]
        self.k_out, self.k_in = AESGCM(okm[:32]), AESGCM(okm[32:])
        return r

    def seal(self, obj: dict, seq: int | None = None) -> dict:
        if seq is None:
            self.seq += 1
            seq = self.seq
        iv = secrets.token_bytes(12)
        ct = self.k_out.encrypt(iv, json.dumps({**obj, "seq": seq}).encode(), self.sid.encode() + b"|c2s")
        return {"sid": self.sid, "d": b64e(iv + ct)}

    def unseal(self, blob: str) -> dict:
        raw = b64d(blob)
        return json.loads(self.k_in.decrypt(raw[:12], raw[12:], self.sid.encode() + b"|s2c"))

    def chat(self, body: dict) -> list[dict]:
        events = []
        with httpx.stream("POST", f"{self.url}/chat", json=body, timeout=30) as r:
            assert r.status_code == 200, r.read()
            for line in r.iter_lines():
                if line.startswith("data: "):
                    events.append(self.unseal(line[6:]))
        return events


def test_status_not_claimed(pod):
    url, _ = pod
    st = httpx.get(f"{url}/status").json()
    assert st["state"] == "ready" and st["claimed"] is False


def test_wrong_secret_rejected(pod):
    url, _ = pod
    r = Client(url, secrets.token_bytes(32)).handshake()
    assert r.status_code == 403
    assert httpx.get(f"{url}/status").json()["claimed"] is False


def test_full_conversation(pod):
    url, secret = pod
    c = Client(url, secret)
    assert c.handshake().status_code == 200
    events = c.chat(c.seal({"messages": [{"role": "user", "content": "ciao mondo"}]}))
    text = "".join(e.get("t", "") for e in events)
    assert text == "Eco: ciao mondo"
    assert events[-1]["done"] is True and events[-1]["tokens"] == 3


def test_link_is_single_use(pod):
    url, secret = pod
    assert Client(url, secret).handshake().status_code == 200
    # Chi ha lo stesso link (es. Telegram) non può più entrare
    assert Client(url, secret).handshake().status_code == 409


def test_replay_rejected(pod):
    url, secret = pod
    c = Client(url, secret)
    c.handshake()
    body = c.seal({"messages": [{"role": "user", "content": "uno"}]})
    c.chat(body)
    assert httpx.post(f"{url}/chat", json=body).status_code == 403


def test_tampered_message_rejected(pod):
    url, secret = pod
    c = Client(url, secret)
    c.handshake()
    body = c.seal({"messages": [{"role": "user", "content": "uno"}]})
    raw = bytearray(b64d(body["d"]))
    raw[-1] ^= 1
    body["d"] = b64e(bytes(raw))
    assert httpx.post(f"{url}/chat", json=body).status_code == 403


def test_traffic_is_opaque(pod):
    """Sul filo non deve comparire il testo in chiaro."""
    url, secret = pod
    c = Client(url, secret)
    c.handshake()
    body = c.seal({"messages": [{"role": "user", "content": "segretissimo"}]})
    assert "segretissimo" not in json.dumps(body)
    with httpx.stream("POST", f"{url}/chat", json=body) as r:
        assert "segretissimo" not in r.read().decode()


def run_server_until_exit(extra_env: dict, with_model: bool, timeout: float = 30) -> float:
    """Avvia il server con le variabili date e misura dopo quanto si autodistrugge."""
    vllm_port, pod_port = free_port(), free_port()
    mock = None
    if with_model:
        mock = subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_vllm.py"), str(vllm_port)])
    env = {
        **os.environ,
        "SESSION_SECRET": b64e(secrets.token_bytes(32)),
        "VLLM_URL": f"http://127.0.0.1:{vllm_port}",
        "SPAWN_VLLM": "0",
        "PORT": str(pod_port),
        "RUNPOD_API_KEY": "",
        **extra_env,
    }
    start = time.time()
    server = subprocess.Popen([sys.executable, str(ROOT / "pod" / "server.py")], env=env)
    try:
        server.wait(timeout=timeout)
        return time.time() - start
    finally:
        server.kill()
        if mock:
            mock.kill()


def test_idle_self_destruct():
    # 0.1 minuti = 6 secondi di inattività dopo che il modello è pronto
    elapsed = run_server_until_exit({"IDLE_MINUTES": "0.1"}, with_model=True)
    assert 5 < elapsed < 25


def test_load_timeout_self_destruct():
    # Il modello non parte mai: dopo 0.1 minuti il pod si elimina comunque
    elapsed = run_server_until_exit({"LOAD_TIMEOUT_MINUTES": "0.1"}, with_model=False)
    assert 5 < elapsed < 25


def test_max_lifetime_self_destruct():
    elapsed = run_server_until_exit({"MAX_HOURS": "0.002", "IDLE_MINUTES": "60"}, with_model=True)
    assert 5 < elapsed < 25


def test_self_destruct_calls_runpod_api():
    port, secret = free_port(), secrets.token_bytes(32)
    fake = subprocess.Popen(
        [sys.executable, str(ROOT / "tests" / "mock_vllm.py"), str(port)],
        stdout=subprocess.PIPE, text=True,
    )
    try:
        wait_for(f"http://127.0.0.1:{port}/health")
        run_server_until_exit({
            "IDLE_MINUTES": "0.1",
            "VLLM_URL": f"http://127.0.0.1:{port}",
            "SPAWN_VLLM": "0",
            "RUNPOD_API_URL": f"http://127.0.0.1:{port}",
            "RUNPOD_API_KEY": "chiave-del-pod",
            "RUNPOD_POD_ID": "pod123",
            "SESSION_SECRET": b64e(secret),
            "NOTIFY_URL": f"http://127.0.0.1:{port}/pod-event",
        }, with_model=True)
    finally:
        fake.kill()
    log = fake.stdout.read()
    assert "DELETE pod123 Bearer chiave-del-pod" in log
    events = {e.split(" ")[1]: e.split(" ", 4) for e in log.splitlines() if e.startswith("EVENT")}

    def signed(event, detail):
        return hmac.new(secret, PROTOCOL + f"|{event}|".encode() + b"pod123|" + detail.encode(), hashlib.sha256).hexdigest()

    # "pronto" quando il modello si carica, firmato con il segreto
    _, _, pod, signature, seconds = events["ready"]
    assert pod == "pod123" and signature == signed("ready", seconds) and seconds.isdigit()
    # "terminato" prima dell'eliminazione, con il motivo
    _, _, pod, signature, reason = events["ended"]
    assert reason == "inattività" and signature == signed("ended", reason)
    assert log.index("EVENT ended") < log.index("DELETE")


def test_vllm_crash_reason_reaches_bot():
    """Se vLLM muore durante il caricamento, il bot riceve l'ultima riga d'errore."""
    port = free_port()
    fake = subprocess.Popen(
        [sys.executable, str(ROOT / "tests" / "mock_vllm.py"), str(port)],
        stdout=subprocess.PIPE, text=True,
    )
    crash = (f'"{sys.executable}" -c "import sys,time; time.sleep(1); '
             "print('INFO avvio'); print('(EngineCore pid=42) ValueError: Model architectures "
             "[FooForCausalLM] are not supported'); print('    raise ValueError('); "
             "print('RuntimeError: Engine core initialization failed. See root cause above. Failed core proc(s): {}'); sys.exit(1)\"")
    try:
        wait_for(f"http://127.0.0.1:{port}/health")
        run_server_until_exit({
            "SPAWN_VLLM": "1",
            "VLLM_COMMAND": crash,
            "VLLM_URL": f"http://127.0.0.1:{free_port()}",
            "NOTIFY_URL": f"http://127.0.0.1:{port}/pod-event",
            "RUNPOD_POD_ID": "pod9",
        }, with_model=False)
    finally:
        fake.kill()
    ended = next(l for l in fake.stdout.read().splitlines() if l.startswith("EVENT ended"))
    assert "vLLM terminato (codice 1): ValueError: Model architectures [FooForCausalLM] are not supported" in ended
