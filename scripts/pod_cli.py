import argparse

from dotenv import load_dotenv

from ephemeral_llm_bot import runpod_client as rp

load_dotenv()

parser = argparse.ArgumentParser(description="Debug dei pod RunPod (i pod si creano con /start sul bot)")
sub = parser.add_subparsers(dest="command", required=True)
sub.add_parser("catalog", help="GPU EU disponibili, dalla più economica").add_argument("--vram", type=int, default=24)
sub.add_parser("status", help="mostra lo stato").add_argument("pod_id", nargs="?")
sub.add_parser("delete", help="elimina il pod").add_argument("pod_id", nargs="?")
sub.add_parser("list", help="elenca tutti i pod")
args = parser.parse_args()

def resolve_id() -> str:
    """Usa l'id passato, altrimenti trova da solo il pod del progetto."""
    return args.pod_id or rp.find_my_pod()

try:
    if args.command == "catalog":
        for price, gpu, dcs in rp.cheapest_options(args.vram):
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