import argparse

from dotenv import load_dotenv

from ephemeral_llm_bot import runpod_client as rp

load_dotenv()

parser = argparse.ArgumentParser(description="Gestione manuale del pod RunPod")
sub = parser.add_subparsers(dest="command", required=True)
sub.add_parser("catalog", help="GPU EU disponibili, dalla più economica")
sub.add_parser("create", help="crea il pod e aspetta che sia RUNNING")
sub.add_parser("status", help="mostra lo stato").add_argument("pod_id", nargs="?")
sub.add_parser("delete", help="elimina il pod").add_argument("pod_id", nargs="?")
sub.add_parser("list", help="elenca tutti i pod")
args = parser.parse_args()

def resolve_id() -> str:
    """Usa l'id passato, altrimenti trova da solo il pod del progetto."""
    return args.pod_id or rp.find_my_pod()

try:
    if args.command == "create":
        pod_id, gpu, price = rp.create_pod()
        print(f"Pod creato: {pod_id} su {gpu} ({price} $/h)")
        rp.wait_until_running(pod_id)
        print(f"RUNNING. URL: https://{pod_id}-8000.proxy.runpod.net")
        print("Il modello si sta caricando: controlla i log prima di usarlo.")

    elif args.command == "catalog":
        import os
        for price, gpu, dcs in rp.cheapest_options(int(os.getenv("MIN_VRAM_GB", "24"))):
            print(f"{price:>5} $/h  {gpu:<30} {', '.join(dcs)}")

    elif args.command == "status":
        pod_id = resolve_id()
        pod = rp.get_pod(pod_id)
        print("Pod inesistente" if pod is None else f"{pod_id}: {pod['status']}")

    elif args.command == "delete":
        pod_id = resolve_id()
        rp.delete_pod(pod_id)
        print(f"Pod {pod_id} eliminato.")

    elif args.command == "list":
        pods = rp.list_pods()
        if not pods:
            print("Nessun pod.")
        for p in pods:
            gpu = (p.get("gpu") or {}).get("id", "-")
            print(f"{p['id']}  {p.get('name', ''):<16} {p.get('status', ''):<12} {gpu}")

except Exception as e:
    print(f"ERRORE: {e}")