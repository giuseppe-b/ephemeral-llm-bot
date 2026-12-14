# ephemeral-llm-bot

A Telegram remote control that spins up an on-demand RunPod GPU running a private LLM, sends you a **single-use link** to an **end-to-end encrypted** chat page, and destroys the GPU when you're done.

Nothing runs permanently: the bot is a Cloudflare Worker that only executes when a message arrives, the page is static, and the GPU exists only during the session.

> Step-by-step setup guide (Italian): [docs/SETUP.md](docs/SETUP.md)

## How it works

```
 Telegram ──/start──▶ Cloudflare Worker ──create pod──▶ RunPod (EU, Secure Cloud)
    ▲                       │                              │
    └──── one-time link ────┘                              │  pod/server.py ─▶ vLLM (127.0.0.1)
                                                           │        ▲
 Browser (GitHub Pages) ◀════ AES-GCM, ECDH session keys ══╧════════╝
```

1. `/start` → pick a preset or any Hugging Face model (`/start org/model`). The Worker reads the model size, picks the cheapest **EU Secure Cloud** GPU setup that fits (multi-GPU with tensor parallelism when needed), shows the hourly cost and waits for confirmation. Then it creates the pod and replies with a link `…/#h=<pod>&k=<secret>`.
2. The pod downloads `pod/server.py` pinned to a commit, **verifies its SHA-256**, then starts vLLM listening only on `127.0.0.1`.
3. The page reads the secret from the URL fragment (never sent to any server), removes it from the address bar, and performs an **ECDH P-256 handshake authenticated with HMAC(secret)**. Both sides derive AES-256-GCM keys with HKDF.
4. The pod accepts **one handshake only**: anyone opening the link afterwards — including Telegram — is rejected, and you'd notice.
5. Every message and every streamed token is encrypted. The conversation lives only in the browser's memory.
6. The page renders Markdown, LaTeX (self-hosted KaTeX) and the collapsible reasoning of "thinking" models.
7. The pod deletes itself after `IDLE_MINUTES` of inactivity, `MAX_HOURS` of lifetime, or when you press *Termina*, first sending the bot a notice signed with the session secret so Telegram immediately gets reason, duration and cost (and, if vLLM fails while loading, its error line). `/stop` destroys it immediately. In every case the bot then polls RunPod and only reports **✅ deleted** once the pod is really gone; a 10-minute cron watchdog retries and alerts if it isn't.

## Who sees what

| Party | Sees | Conversation? |
|---|---|---|
| Telegram | commands, timestamps, the link (useless after first use) | no |
| Cloudflare | commands, RunPod API key, bot token, the session secret (it generates it) | no |
| GitHub | page downloads, the pod downloading `server.py` | no |
| Hugging Face | the pod downloading the model weights | no |
| RunPod proxy / network | ciphertext, timing, sizes | no |
| **The GPU machine** | plaintext in memory while generating | **in principle yes** |

The model must see plaintext to compute. On RunPod you therefore trust the host machine. The planned next step is moving to **confidential-computing GPUs** (e.g. Google Cloud A3 with H100 in CC mode) and having the page verify the hardware attestation before sending anything.

Session keys are ephemeral: someone who records the traffic and later obtains the link still cannot decrypt it.

## Who can use the bot

Only you. Telegram bots are always publicly searchable, so anyone can find the bot and send it messages, but the Worker obeys a single Telegram user ID (`TELEGRAM_USER_ID`, stored as a Cloudflare secret, never in this repository). Messages and button presses from anyone else are silently ignored: no reply, no pod, no cost. The Worker also rejects any request that does not carry the webhook secret, so knowing its URL is not enough to impersonate Telegram.

## Layout

| Path | What |
|---|---|
| `worker/worker.js` | Telegram bot (Cloudflare Worker, single file, no dependencies) |
| `pod/server.py` | encrypted server in front of vLLM, self-destruct logic |
| `web/` | static chat page (no external resources, strict CSP) |
| `src/ephemeral_llm_bot/`, `scripts/pod_cli.py` | read-only/delete RunPod CLI for debugging (pods are created by the bot) |
| `scripts/pin_server.py` | prints `SERVER_URL` / `SERVER_SHA256` for the Worker |
| `scripts/setup_telegram.py` | registers the Telegram webhook |
| `scripts/dev_local.py` | runs page + pod server + mock model locally |
| `tests/` | pytest suite for the pod server, browser test for the Worker |

## Development

```bash
python -m venv .venv
.venv\Scripts\Activate.ps1          # Windows
pip install -e ".[dev]"
python -m pytest tests              # pod server protocol + self-destruct
python scripts/dev_local.py         # try the page locally with a fake model
python -m http.server 8095          # then open /tests/worker_test.html
```

## Manual pod CLI

```bash
python scripts/pod_cli.py catalog --vram 24   # available EU GPUs, cheapest first
python scripts/pod_cli.py status    # status of the project pod
python scripts/pod_cli.py list      # all pods on the account
python scripts/pod_cli.py delete    # permanently delete the project pod
```

## Roadmap

- [x] RunPod client with cheapest EU Secure Cloud GPU auto-selection
- [x] Encrypted pod server (ECDH + AES-GCM, single-use, self-destruct)
- [x] Encrypted web chat page
- [x] Serverless Telegram bot (`/start`, `/stop`, `/status`, `/modelli`)
- [x] First live run on RunPod
- [x] Model choice (presets or any Hugging Face safetensors model), multi-GPU sizing
- [x] Verified deletion and end-of-session cost report
- [ ] Calibrated boot-time estimates and a "model ready" notification
- [ ] Confidential-computing GPU provider with attestation (Google Cloud)

## Benchmarks

| Model | GPU | Data center | Boot time (pod created → ready) | Speed |
|---|---|---|---|---|
| Qwen2.5 7B abliterated | RTX 3090 24 GB ($0.50/h) | EU-CZ-1 | ~8 min | 40 tok/s |
| Qwen2.5 7B abliterated | RTX PRO 4000 Blackwell 24 GB | EU-RO-1 | ~4 min | – |

Boot time is dominated by downloading the weights from Hugging Face on every session (nothing is kept on RunPod), so it grows with model size and varies with the data center's bandwidth.

## Responsible use

Abliterated models have their refusal behaviour removed. You are responsible for how you use them and for complying with the license of the model you choose.

## License

MIT
