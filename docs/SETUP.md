# Guida all'installazione

Si fa una volta sola, in circa 20 minuti. Non serve installare Node né tenere acceso nulla.

## 0. Cosa ti serve

- **Chiave API RunPod** con permessi minimi: *Pods read/write* + *Catalog read*.
- **Bot Telegram**: scrivi a [@BotFather](https://t.me/BotFather), `/newbot`, e copia il token.
- **Account Cloudflare** gratuito.
- Questo repository **pubblico** su GitHub. Il pod scarica da lì il server e la pagina è servita da GitHub Pages: dentro c'è solo codice, nessun segreto.

## 1. Pagina di chat (GitHub Pages)

1. Su GitHub: *Settings → Pages → Build and deployment → Source: **GitHub Actions***.
2. Fai un push qualsiasi su `web/` (o avvia a mano il workflow *Pubblica la pagina di chat* dalla scheda *Actions*).
3. La pagina sarà su `https://<utente>.github.io/ephemeral-llm-bot/`.

## 2. Impronta del server del pod

```powershell
python scripts/pin_server.py
```

Stampa `SERVER_URL` e `SERVER_SHA256`, e controlla che GitHub serva esattamente quel file. **Rieseguilo ogni volta che `pod/server.py` cambia** e aggiorna le due variabili nel Worker.

## 3. Worker su Cloudflare

Dal pannello Cloudflare:

1. **Storage & Databases → KV → Create**: nome `STATE`.
2. **Workers & Pages → Create → Worker**: nome `ephemeral-llm-bot` → *Deploy*.
3. **Edit code**: cancella tutto, incolla il contenuto di `worker/worker.js` → *Deploy*.
4. **Settings → Bindings → Add → KV namespace**: nome variabile `STATE`, namespace `STATE`.
5. **Settings → Variables and Secrets**. Il tipo *Secret* è cifrato e non più leggibile; *Text* è una variabile normale.

   | Nome | Tipo | Valore |
   |---|---|---|
   | `TELEGRAM_BOT_TOKEN` | Secret | token di BotFather |
   | `RUNPOD_API_KEY` | Secret | chiave RunPod |
   | `TELEGRAM_WEBHOOK_SECRET` | Secret | vedi passo 4 |
   | `TELEGRAM_USER_ID` | Secret | vedi passo 5 (lascialo vuoto per ora) |
   | `WEB_URL` | Text | URL della pagina del passo 1, con la `/` finale |
   | `SERVER_URL` | Text | dal passo 2 |
   | `SERVER_SHA256` | Text | dal passo 2 |
   | `IDLE_MINUTES` | Text | `20` (minuti di inattività prima dello spegnimento) |
   | `MAX_HOURS` | Text | `4` (durata massima di una sessione) |
   | `MAX_CONTEXT` | Text | `32768` (token di contesto, facoltativo) |
   | `MAX_HOURLY_USD` | Text | `40` (spesa oraria massima accettata, facoltativo) |

   Il modello non si imposta qui: lo scegli a ogni `/start`. Per cambiare i preset aggiungi `MODELS` con un JSON come `[{"alias":"qwen7b","name":"Qwen2.5 7B","model":"huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2"}]`.

6. **Settings → Trigger events → Cron**: `*/10 * * * *` (controllo di sicurezza ogni 10 minuti).
7. Copia l'URL del Worker, ad esempio `https://ephemeral-llm-bot.<account>.workers.dev`.

## 4. Collega Telegram al Worker

Nel file `.env` aggiungi `TELEGRAM_BOT_TOKEN=...`, poi:

```powershell
python scripts/setup_telegram.py https://ephemeral-llm-bot.<account>.workers.dev
```

La prima volta genera un `TELEGRAM_WEBHOOK_SECRET`: mettilo nel `.env` e come Secret nel Worker. Il Worker rifiuta qualunque richiesta senza quel segreto, quindi solo Telegram può parlargli.

## 5. Il tuo ID Telegram

Scrivi qualsiasi cosa al bot: finché `TELEGRAM_USER_ID` è vuoto, risponde solo con il tuo ID. Mettilo nel Worker come Secret `TELEGRAM_USER_ID`. Da quel momento il bot risponde **solo a te** e ignora in silenzio tutti gli altri.

## 6. Uso

- `/start`: scegli un modello dai pulsanti, oppure scrivi `/start utente/modello` per uno qualsiasi di Hugging Face (formato safetensors). Il bot legge la dimensione del modello, sceglie la GPU europea adatta (anche più GPU per i modelli grandi), ti mostra **costo orario e tempo di avvio** e aspetta che tu prema **Avvia**.
- Arriva poi il messaggio con il pulsante **Apri la chat privata**. La pagina mostra l'avanzamento e si collega da sola quando il modello è pronto.
- A fine sessione (Termina, inattività, `/stop`) il bot ti scrive **motivo, durata e costo stimato**.
  Poi verifica su RunPod che il pod sia davvero eliminato e aggiorna il messaggio con **✅ Pod eliminato**. Se RunPod non lo conferma, riprova ogni 10 minuti; dopo 3 tentativi ti manda un **⚠️ allarme** con l'ID del pod da eliminare a mano.
- `/status`: stato del pod e costo stimato.
- `/modelli`: elenco dei preset.
- `/stop`: distrugge subito il pod e cancella il messaggio con il link.
- Nella pagina, **Termina** fa autodistruggere il pod.

Consigli:
- Apri il link nel **tuo browser** (tieni premuto il pulsante → *Apri nel browser*) e non nel browser interno di Telegram.
- Se la pagina dice **"Sessione già in uso"** e non sei stato tu: `/stop` subito.
- Ricaricare la pagina mantiene la sessione (nella stessa scheda), ma la conversazione si perde: non viene mai salvata.
