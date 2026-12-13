# ephemeral-llm-bot

End-to-end encrypted SimpleX bot that spins up an on-demand RunPod GPU running a private LLM, and destroys it when you're done.

> 🚧 **Work in progress** — the RunPod pod manager works; the chat bot is not built yet.

## Roadmap

- [x] Manual vLLM test on RunPod
- [x] RunPod client: create / status / delete / list, cheapest EU Secure Cloud GPU auto-selection
- [ ] SSH tunnel to the pod (no public HTTP port)
- [ ] SimpleX bot (`/start`, `/stop`, `/status`, `/reset`)
- [ ] Encrypted local state, idle auto-shutdown
- [ ] Deployment with systemd

## How it works (current)

1. Reads the RunPod GPU catalog and keeps only **Secure Cloud** GPUs, located in **European** data centers, with enough VRAM and currently available.
2. Sorts them by hourly price and creates the pod on the cheapest one, falling back to the next if it runs out in the meantime.
3. The pod runs [vLLM](https://github.com/vllm-project/vllm) with an OpenAI-compatible API protected by an API key.
4. `delete` permanently terminates the pod and verifies it is gone.

## Setup

```bash
git clone https://github.com/giuseppe-b/ephemeral-llm-bot.git
cd ephemeral-llm-bot
python -m venv .venv
.venv\Scripts\Activate.ps1      # Windows
# source .venv/bin/activate     # Linux/macOS
pip install -e .
```

Create a `.env` file:

```env
RUNPOD_API_KEY=   # RunPod API key: Pods read/write + Catalog read only
VLLM_API_KEY=     # long random password protecting the model API
MIN_VRAM_GB=24    # minimum GPU memory
MODEL=huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2
POD_URL=          # for scripts/try_llm.py only
```

## Usage

```bash
python scripts/pod_cli.py catalog   # available EU GPUs, cheapest first
python scripts/pod_cli.py create    # create pod and wait until RUNNING
python scripts/pod_cli.py status    # status of the project pod
python scripts/pod_cli.py list      # all pods on the account
python scripts/pod_cli.py delete    # permanently delete the project pod
python scripts/try_llm.py           # chat with the model from the terminal
```

`status` and `delete` find the project pod automatically; an explicit id can also be passed.

## Benchmarks

| GPU | Data center | Price | Boot time | Speed |
|---|---|---|---|---|
| RTX 3090 24 GB | EU-CZ-1 | $0.50/h | ~8 min | 40 tok/s |

Model: `huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2`, max context 8192 tokens.

## Responsible use

Abliterated models have their refusal behaviour removed. You are responsible for how you use them and for complying with the license of the model you choose.

## License

MIT