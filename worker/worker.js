/**
 * Bot Telegram (telecomando) su Cloudflare Workers.
 *
 * Non gira in continuazione: Cloudflare lo esegue solo quando Telegram consegna un
 * messaggio (webhook) e, ogni 10 minuti, per il controllo di sicurezza (cron).
 * Le conversazioni non passano mai da qui: il bot crea il pod, manda il link e lo distrugge.
 *
 * Binding richiesti (vedi wrangler.toml e README):
 *   KV:       STATE
 *   Secret:   TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, TELEGRAM_USER_ID, RUNPOD_API_KEY
 *   Variabili: WEB_URL, SERVER_URL, SERVER_SHA256, MODEL, MIN_VRAM_GB, IDLE_MINUTES,
 *              MAX_HOURS, VLLM_ARGS
 */

const RUNPOD = "https://api.runpod.io/v2";
const POD_NAME = "ephemeral-llm";
const AVAILABLE = new Set(["HIGH", "MEDIUM", "LOW"]);
const GONE = new Set(["TERMINATED", "EXITED", "ERROR"]);

// Script di avvio del pod: scarica il server, ne verifica l'impronta e lo esegue.
const BOOT = `set -e
python3 - <<'PY'
import hashlib, os, urllib.request
data = urllib.request.urlopen(os.environ["SERVER_URL"], timeout=60).read()
if hashlib.sha256(data).hexdigest() != os.environ["SERVER_SHA256"]:
    raise SystemExit("server.py: impronta SHA-256 diversa da quella attesa, avvio annullato")
open("/srv.py", "wb").write(data)
PY
python3 -c "import fastapi, uvicorn, httpx, cryptography" 2>/dev/null || pip install -q fastapi uvicorn httpx cryptography
exec python3 /srv.py`;

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return new Response("", { status: 404 });
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("", { status: 403 });
    }
    const update = await request.json();
    // Risponde subito a Telegram e lavora in background (evita doppi /start da ritrasmissioni)
    ctx.waitUntil(onUpdate(update, env).catch((e) => console.log("errore:", e.message)));
    return new Response("ok");
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(watchdog(env));
  },
};

// ---------------- Telegram ----------------

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!data.ok && method !== "deleteMessage") throw new Error(`Telegram ${method}: ${data.description}`);
  return data.result;
}

const say = (env, chatId, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", ...extra });

async function onUpdate(update, env) {
  const msg = update.message;
  if (!msg || !msg.text || msg.chat.type !== "private") return;

  // Primo avvio: senza TELEGRAM_USER_ID il bot dice solo a chi scrive qual è il suo ID
  if (!env.TELEGRAM_USER_ID) {
    await say(env, msg.chat.id, `Il tuo ID Telegram è <code>${msg.from.id}</code>.\nImpostalo come secret TELEGRAM_USER_ID nel Worker.`);
    return;
  }
  if (String(msg.from.id) !== String(env.TELEGRAM_USER_ID)) return;   // tutti gli altri: silenzio

  const command = msg.text.trim().split(/[\s@]/)[0].toLowerCase();
  const chatId = msg.chat.id;
  try {
    if (command === "/start") await startSession(env, chatId);
    else if (command === "/stop") await stopSession(env, chatId);
    else if (command === "/status") await status(env, chatId);
    else await help(env, chatId);
  } catch (e) {
    await say(env, chatId, `⚠️ ${escapeHtml(e.message)}`);
  }
}

async function help(env, chatId) {
  await say(env, chatId, [
    "<b>Comandi</b>",
    "/start — accende una GPU privata e ti manda il link alla chat",
    "/stop — distrugge subito il pod",
    "/status — stato e costo della sessione",
  ].join("\n"));
}

// ---------------- sessione ----------------

async function getSession(env) {
  return (await env.STATE.get("session", "json")) || null;
}

function missingConfig(env) {
  const missing = ["RUNPOD_API_KEY", "WEB_URL", "SERVER_URL", "SERVER_SHA256"].filter((k) => !env[k]);
  for (const k of ["WEB_URL", "SERVER_URL"]) {
    if (env[k] && !/^https:\/\/\S+$/.test(env[k])) missing.push(`${k} (deve iniziare con https://)`);
  }
  if (!env.STATE) missing.push("binding KV STATE");
  return missing;
}

async function startSession(env, chatId) {
  const missing = missingConfig(env);
  if (missing.length) {
    await say(env, chatId, `⚙️ Configurazione incompleta del Worker. Mancano:\n${missing.map((m) => `• <code>${escapeHtml(m)}</code>`).join("\n")}`);
    return;
  }
  const existing = await getSession(env);
  if (existing) {
    const pod = await getPod(env, existing.podId);
    if (pod && !GONE.has(pod.status)) {
      await say(env, chatId, "C'è già una sessione attiva. Usa /status per vederla o /stop per chiuderla.");
      return;
    }
    await clearSession(env, existing);
  }

  const wait = await say(env, chatId, "⏳ Cerco la GPU europea più economica…");
  const secret = randomB64(32);
  let pod;
  try {
    pod = await createPod(env, secret);
  } catch (e) {
    await tg(env, "editMessageText", { chat_id: chatId, message_id: wait.message_id, text: `⚠️ ${e.message}` });
    return;
  }

  const session = {
    podId: pod.id, chatId, linkMsgId: wait.message_id,
    startedAt: Date.now(), price: pod.price, gpu: pod.gpu, dc: pod.dcs.join(", "),
  };
  await env.STATE.put("session", JSON.stringify(session));

  const link = `${env.WEB_URL}#h=${pod.id}-8000.proxy.runpod.net&k=${secret}`;
  await tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: wait.message_id,
    parse_mode: "HTML",
    text: [
      "🔐 <b>GPU privata in avvio</b>",
      `${escapeHtml(pod.gpu)} · ${pod.price} $/h · ${escapeHtml(session.dc)}`,
      "",
      "Il modello impiega 5–10 minuti a caricarsi. Puoi aprire il link subito: la pagina si collega da sola.",
      "",
      "• Il link vale <b>una sola volta</b>: il primo browser che lo apre occupa la sessione.",
      `• Si spegne da solo dopo ${env.IDLE_MINUTES || 20} min di inattività (max ${env.MAX_HOURS || 4} h).`,
      "• /stop distrugge tutto subito.",
    ].join("\n"),
    reply_markup: { inline_keyboard: [[{ text: "Apri la chat privata", url: link }]] },
  });
}

async function stopSession(env, chatId) {
  const session = await getSession(env);
  const deleted = await deleteAllPods(env);
  if (session) await clearSession(env, session);
  if (!deleted.length) {
    await say(env, chatId, "Nessun pod attivo.");
    return;
  }
  await say(env, chatId, `🧨 Pod distrutto.${session ? " " + costLine(session) : ""}`);
}

async function status(env, chatId) {
  const session = await getSession(env);
  if (!session) {
    await say(env, chatId, "Nessuna sessione attiva. /start per avviarne una.");
    return;
  }
  const pod = await getPod(env, session.podId);
  let model = "non raggiungibile";
  try {
    const r = await fetch(`https://${session.podId}-8000.proxy.runpod.net/status`);
    if (r.ok) {
      const s = await r.json();
      model = `${s.state === "ready" ? "pronto" : "in caricamento"}, ${s.claimed ? "link già usato" : "link non ancora usato"}`;
    }
  } catch { /* pod ancora in avvio */ }
  await say(env, chatId, [
    `<b>Pod</b>: ${escapeHtml(pod ? pod.status : "inesistente")}`,
    `<b>Modello</b>: ${model}`,
    `<b>GPU</b>: ${escapeHtml(session.gpu)} · ${escapeHtml(session.dc)}`,
    costLine(session),
  ].join("\n"));
}

async function clearSession(env, session) {
  if (session.linkMsgId) {
    await tg(env, "deleteMessage", { chat_id: session.chatId, message_id: session.linkMsgId });
  }
  await env.STATE.delete("session");
}

function costLine(session) {
  const hours = (Date.now() - session.startedAt) / 3600000;
  return `Durata ${Math.round(hours * 60)} min · costo stimato ${(hours * session.price).toFixed(2)} $`;
}

/** Controllo periodico: rete di sicurezza se l'autodistruzione del pod non è riuscita. */
async function watchdog(env) {
  const session = await getSession(env);
  if (!session) return;
  const pod = await getPod(env, session.podId);
  const tooOld = Date.now() - session.startedAt > (Number(env.MAX_HOURS || 4) + 0.25) * 3600000;
  const gone = !pod || GONE.has(pod.status);

  if (!gone && !tooOld) return;
  await deleteAllPods(env);
  await clearSession(env, session);
  const reason = tooOld ? "durata massima raggiunta" : "inattività o chiusura dalla pagina";
  await say(env, session.chatId, `🧨 Sessione terminata (${reason}). Pod distrutto. ${costLine(session)}`);
}

// ---------------- RunPod ----------------

async function runpod(env, path, init = {}) {
  const r = await fetch(`${RUNPOD}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}`, "Content-Type": "application/json" },
  });
  if (r.status === 404) return null;
  const text = await r.text();
  if (!r.ok) {
    const err = new Error(`RunPod ${r.status}: ${text.slice(0, 300)}`);
    err.status = r.status;
    err.body = text;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

function items(data) {
  if (Array.isArray(data)) return data;
  for (const v of Object.values(data || {})) if (Array.isArray(v)) return v;
  throw new Error("RunPod: formato di risposta inatteso");
}

async function cheapestOptions(env) {
  const minVram = Number(env.MIN_VRAM_GB || 24);
  const [dcs, gpus] = await Promise.all([
    runpod(env, "/catalog/datacenters"),
    runpod(env, "/catalog/gpus?cloud=SECURE&include=AVAILABILITY&product=POD"),
  ]);
  const eu = new Set(
    items(dcs)
      .filter((dc) => String(dc.region || "").toUpperCase().startsWith("EU") || dc.id.toUpperCase().startsWith("EU"))
      .map((dc) => dc.id),
  );
  const options = [];
  for (const gpu of items(gpus)) {
    const price = gpu.price?.secure;
    if (!gpu.secure || price == null || (gpu.memory || 0) < minVram) continue;
    const free = (gpu.dataCenters || [])
      .filter((dc) => eu.has(dc.id) && AVAILABLE.has(String(dc.availability || "").toUpperCase()))
      .map((dc) => dc.id);
    if (free.length) options.push({ price, gpu: gpu.id, dcs: free });
  }
  return options.sort((a, b) => a.price - b.price);
}

async function createPod(env, secret) {
  const options = await cheapestOptions(env);
  if (!options.length) throw new Error(`Nessuna GPU Secure Cloud in Europa con almeno ${env.MIN_VRAM_GB || 24} GB libera ora. Riprova tra poco.`);

  for (const opt of options) {
    const body = {
      name: POD_NAME,
      cloud: "SECURE",
      dataCenterIds: opt.dcs,
      image: "vllm/vllm-openai:latest",
      gpu: { id: opt.gpu, count: 1 },
      disk: 60,
      ports: ["8000/http"],
      env: {
        SESSION_SECRET: secret,
        ALLOWED_ORIGIN: new URL(env.WEB_URL).origin,
        SERVER_URL: env.SERVER_URL,
        SERVER_SHA256: env.SERVER_SHA256,
        MODEL: env.MODEL || "huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2",
        VLLM_ARGS: env.VLLM_ARGS || "--max-model-len 8192",
        IDLE_MINUTES: String(env.IDLE_MINUTES || 20),
        MAX_HOURS: String(env.MAX_HOURS || 4),
      },
      entrypoint: ["bash", "-c"],
      cmd: [BOOT],
    };
    try {
      const pod = await runpod(env, "/pods", { method: "POST", body: JSON.stringify(body) });
      return { id: pod.id, ...opt };
    } catch (e) {
      if (e.status === 400 && /no longer any instances/i.test(e.body || "")) continue;   // esaurita: provo la prossima
      throw e;
    }
  }
  throw new Error("Tutte le GPU candidate si sono esaurite durante la creazione. Riprova tra poco.");
}

const getPod = (env, id) => runpod(env, `/pods/${id}`);

async function deleteAllPods(env) {
  const mine = items(await runpod(env, "/pods")).filter((p) => p.name === POD_NAME && p.status !== "TERMINATED");
  for (const p of mine) await runpod(env, `/pods/${p.id}`, { method: "DELETE" });
  return mine.map((p) => p.id);
}

// ---------------- utilità ----------------

function randomB64(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// Esportate per i test
export const _test = { onUpdate, watchdog, cheapestOptions, BOOT };
