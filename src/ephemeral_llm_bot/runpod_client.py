"""Client RunPod per la CLI di debug (scripts/pod_cli.py).

I pod veri li crea il bot (worker/worker.js): qui si possono solo elencare, ispezionare ed eliminare.
"""

import os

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
    """(prezzo $/h, id GPU, data center EU liberi), dalla più economica. Usata da `pod_cli catalog`."""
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


def get_pod(pod_id: str) -> dict | None:
    """Restituisce il pod come dizionario, oppure None se non esiste."""
    r = requests.get(f"{API}/pods/{pod_id}", headers=_headers(), timeout=30)
    if r.status_code == 404:
        return None
    _check(r)
    return r.json()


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