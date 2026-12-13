import os
import time

import requests

API = "https://api.runpod.io/v2"
AVAILABLE = {"HIGH", "MEDIUM", "LOW"}
POD_NAME = "ephemeral-llm"


def _headers() -> dict:
    key = os.getenv("RUNPOD_API_KEY")
    if not key:
        raise RuntimeError("RUNPOD_API_KEY mancante nel .env")
    return {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}


def _check(response: requests.Response) -> None:
    """Solleva un errore leggibile se RunPod risponde con un errore."""
    if not response.ok:
        raise RuntimeError(f"RunPod {response.status_code}: {response.text}")


def _items(data) -> list:
    """Estrae la lista dalla risposta, che sia già una lista o un oggetto che la contiene."""
    if isinstance(data, list):
        return data
    for value in data.values():
        if isinstance(value, list):
            return value
    raise RuntimeError(f"Formato inatteso: chiavi {list(data.keys())}")


def eu_datacenters() -> set[str]:
    """Id dei data center europei."""
    r = requests.get(f"{API}/catalog/datacenters", headers=_headers(), timeout=30)
    _check(r)
    return {
        dc["id"] for dc in _items(r.json())
        if str(dc.get("region", "")).upper().startswith("EU") or dc["id"].upper().startswith("EU")
    }


def gpu_catalog() -> list[dict]:
    """Catalogo GPU Secure Cloud con disponibilità per data center."""
    params = {"cloud": "SECURE", "include": "AVAILABILITY", "product": "POD"}
    r = requests.get(f"{API}/catalog/gpus", headers=_headers(), params=params, timeout=30)
    _check(r)
    return _items(r.json())


def cheapest_options(min_vram: int) -> list[tuple[float, str, list[str]]]:
    """(prezzo $/h, id GPU, data center EU liberi), dalla più economica."""
    eu = eu_datacenters()
    options = []
    for gpu in gpu_catalog():
        price = (gpu.get("price") or {}).get("secure")
        if not gpu.get("secure") or price is None or gpu.get("memory", 0) < min_vram:
            continue
        free_dcs = [
            dc["id"] for dc in gpu.get("dataCenters", [])
            if dc["id"] in eu and str(dc.get("availability", "")).upper() in AVAILABLE
        ]
        if free_dcs:
            options.append((price, gpu["id"], free_dcs))
    return sorted(options)


def create_pod() -> tuple[str, str, float]:
    """Crea il pod sulla GPU EU più economica disponibile. Restituisce (id, gpu, prezzo)."""
    min_vram = int(os.getenv("MIN_VRAM_GB", "24"))
    options = cheapest_options(min_vram)
    if not options:
        raise RuntimeError(f"Nessuna GPU Secure Cloud in Europa con almeno {min_vram} GB libera ora")

    for price, gpu_id, dcs in options:
        body = {
            "name": POD_NAME,
            "cloud": "SECURE",
            "dataCenterIds": dcs,
            "image": "vllm/vllm-openai:latest",
            "gpu": {"id": gpu_id, "count": 1},
            "disk": 60,
            "ports": ["8000/http"],
            "env": {"VLLM_API_KEY": os.environ["VLLM_API_KEY"]},
            "entrypoint": ["python3", "-m", "vllm.entrypoints.openai.api_server"],
            "cmd": [
                "--model", os.getenv("MODEL", "huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2"),
                "--max-model-len", "8192",
                "--host", "0.0.0.0",
                "--port", "8000",
            ],
        }
        print(f"  provo {gpu_id} a {price} $/h in {', '.join(dcs)}")
        r = requests.post(f"{API}/pods", headers=_headers(), json=body, timeout=30)
        if r.status_code == 400 and "no longer any instances" in r.text:
            continue  # esaurita nel frattempo: provo la prossima
        _check(r)
        return r.json()["id"], gpu_id, price

    raise RuntimeError("Tutte le GPU candidate si sono esaurite durante la creazione")

def get_pod(pod_id: str) -> dict | None:
    """Restituisce il pod come dizionario, oppure None se non esiste."""
    r = requests.get(f"{API}/pods/{pod_id}", headers=_headers(), timeout=30)
    if r.status_code == 404:
        return None
    _check(r)
    return r.json()


def wait_until_running(pod_id: str, timeout_s: int = 600, every_s: int = 10) -> None:
    """Controlla lo stato ogni `every_s` secondi finché il pod è RUNNING."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        pod = get_pod(pod_id)
        status = pod["status"] if pod else "SPARITO"
        print(f"  stato: {status}")
        if status == "RUNNING":
            return
        if status in ("ERROR", "EXITED", "TERMINATED", "SPARITO"):
            raise RuntimeError(f"Pod in stato {status}")
        time.sleep(every_s)
    raise TimeoutError(f"Pod non RUNNING dopo {timeout_s} s")


def delete_pod(pod_id: str) -> None:
    """Elimina il pod e verifica che non esista più."""
    r = requests.delete(f"{API}/pods/{pod_id}", headers=_headers(), timeout=30)
    if r.status_code != 404:
        _check(r)
    pod = get_pod(pod_id)
    if pod is not None and pod["status"] != "TERMINATED":
        raise RuntimeError(f"Pod ancora presente, stato {pod['status']}")


def list_pods() -> list[dict]:
    """Tutti i pod dell'account."""
    r = requests.get(f"{API}/pods", headers=_headers(), timeout=30)
    _check(r)
    return _items(r.json())


def find_my_pod() -> str:
    """Id dell'unico pod attivo creato da questo progetto."""
    mine = [
        p for p in list_pods()
        if p.get("name") == POD_NAME and p.get("status") != "TERMINATED"
    ]
    if not mine:
        raise RuntimeError("Nessun pod attivo di questo progetto")
    if len(mine) > 1:
        ids = ", ".join(p["id"] for p in mine)
        raise RuntimeError(f"Più pod attivi ({ids}): specifica l'id")
    return mine[0]["id"]