/**
 * Bot Telegram (telecomando) su Cloudflare Workers.
 *
 * Non gira in continuazione: Cloudflare lo esegue solo quando Telegram consegna un
 * messaggio (webhook), quando un pod avvisa che la sessione è finita e, ogni 10 minuti,
 * per il controllo di sicurezza (cron).
 * Le conversazioni non passano mai da qui: il bot crea il pod, manda il link e lo distrugge.
 *
 * Binding richiesti (vedi docs/SETUP.md):
 *   KV:        STATE
 *   Secret:    TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, TELEGRAM_USER_ID, RUNPOD_API_KEY
 *   Variabili: WEB_URL, SERVER_URL, SERVER_SHA256
 *   Opzionali: IDLE_MINUTES (20), MAX_HOURS (4), MAX_CONTEXT (32768), MAX_HOURLY_USD (40),
 *              MODELS (JSON con i preset), VLLM_EXTRA_ARGS
 */

const RUNPOD = "https://api.runpod.io/v2";
const HF = "https://huggingface.co";
const POD_NAME = "ephemeral-llm";
const PROTOCOL = "ephemeral-llm/v1";
const AVAILABLE = new Set(["HIGH", "MEDIUM", "LOW"]);
const GONE = new Set(["TERMINATED", "EXITED", "ERROR"]);
const GPU_COUNTS = [1, 2, 4, 8];

const DEFAULT_MODELS = [
  { alias: "qwen7b", name: "Qwen2.5 7B abliterated", model: "huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2" },
  { alias: "qwen9b", name: "Qwen3.5 9B abliterated", model: "huihui-ai/Huihui-Qwen3.5-9B-abliterated" },
  { alias: "qwen27b", name: "Qwen3.8 27B abliterated", model: "huihui-ai/Huihui-Qwen3.8-27B-abliterated" },
];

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
    const url = new URL(request.url);
    if (request.method !== "POST") return new Response("", { status: 404 });
    if (url.pathname === "/pod-event" || url.pathname === "/pod-ended") return podEvent(request, env, ctx);

    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("", { status: 403 });
    }
    const update = await request.json();
    // Risponde subito a Telegram e lavora in background (evita doppi /start da ritrasmissioni)
    ctx.waitUntil(onUpdate(update, env, url.origin).catch((e) => console.log("errore:", e.message)));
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
  if (!data.ok && !["deleteMessage", "answerCallbackQuery"].includes(method)) {
    throw new Error(`Telegram ${method}: ${data.description}`);
  }
  return data.result;
}

const say = (env, chatId, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", ...extra });

const edit = (env, chatId, messageId, text, extra = {}) =>
  tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", ...extra });

async function onUpdate(update, env, origin) {
  const msg = update.message || update.callback_query?.message;
  const from = update.message?.from || update.callback_query?.from;
  if (!msg || !from || msg.chat.type !== "private") return;

  // Primo avvio: senza TELEGRAM_USER_ID il bot dice solo a chi scrive qual è il suo ID
  if (!env.TELEGRAM_USER_ID) {
    await say(env, msg.chat.id, `Il tuo ID Telegram è <code>${from.id}</code>.\nImpostalo come secret TELEGRAM_USER_ID nel Worker.`);
    return;
  }
  if (String(from.id) !== String(env.TELEGRAM_USER_ID)) return;   // tutti gli altri: silenzio

  const chatId = msg.chat.id;
  try {
    if (update.callback_query) {
      await tg(env, "answerCallbackQuery", { callback_query_id: update.callback_query.id });
      await onButton(env, chatId, msg.message_id, update.callback_query.data || "", origin);
      return;
    }
    if (!msg.text) return;
    const [command, ...args] = msg.text.trim().split(/\s+/);
    const name = command.split("@")[0].toLowerCase();
    if (name === "/start") await startCommand(env, chatId, args[0]);
    else if (name === "/stop") await stopSession(env, chatId);
    else if (name === "/status") await status(env, chatId);
    else if (name === "/modelli") await listModels(env, chatId);
    else await help(env, chatId);
  } catch (e) {
    await say(env, chatId, `⚠️ ${escapeHtml(e.message)}`);
  }
}

async function help(env, chatId) {
  await say(env, chatId, [
    "<b>Comandi</b>",
    "/start — scegli il modello e accendi una GPU privata",
    "/start <code>utente/modello</code> — qualsiasi modello di Hugging Face",
    "/stop — distrugge subito il pod",
    "/status — stato e costo della sessione",
    "/modelli — elenco dei preset",
  ].join("\n"));
}

// ---------------- scelta del modello ----------------

function presets(env) {
  return env.MODELS ? JSON.parse(env.MODELS) : DEFAULT_MODELS;
}

async function listModels(env, chatId) {
  await say(env, chatId, presets(env)
    .map((p) => `• <b>${escapeHtml(p.name)}</b> — <code>/start ${escapeHtml(p.alias)}</code>\n  <code>${escapeHtml(p.model)}</code>`)
    .join("\n"));
}

async function startCommand(env, chatId, arg) {
  const missing = missingConfig(env);
  if (missing.length) {
    await say(env, chatId, `⚙️ Configurazione incompleta del Worker. Mancano:\n${missing.map((m) => `• <code>${escapeHtml(m)}</code>`).join("\n")}`);
    return;
  }
  if (await activeSession(env)) {
    await say(env, chatId, "C'è già una sessione attiva. Usa /status per vederla o /stop per chiuderla.");
    return;
  }
  if (!arg) {
    await say(env, chatId, "Quale modello vuoi usare?\n<i>Oppure</i> <code>/start utente/modello</code> <i>per uno qualsiasi di Hugging Face.</i>", {
      reply_markup: { inline_keyboard: presets(env).map((p) => [{ text: p.name, callback_data: `p:${p.alias}` }]) },
    });
    return;
  }
  const preset = presets(env).find((p) => p.alias.toLowerCase() === arg.toLowerCase());
  const wait = await say(env, chatId, "🔎 Calcolo GPU e costo…");
  await proposePlan(env, chatId, wait.message_id, preset?.model || arg, preset?.name);
}

async function onButton(env, chatId, messageId, data, origin) {
  if (data.startsWith("p:")) {
    const preset = presets(env).find((p) => p.alias === data.slice(2));
    if (!preset) return;
    await edit(env, chatId, messageId, "🔎 Calcolo GPU e costo…");
    await proposePlan(env, chatId, messageId, preset.model, preset.name);
  } else if (data === "go") {
    const pending = await env.STATE.get("pending", "json");
    await env.STATE.delete("pending");
    if (!pending || Date.now() - pending.at > 15 * 60000) {
      await edit(env, chatId, messageId, "Proposta scaduta: rifai /start.");
      return;
    }
    if (await activeSession(env)) {
      await edit(env, chatId, messageId, "C'è già una sessione attiva. /status o /stop.");
      return;
    }
    await launch(env, chatId, messageId, pending.spec, origin);
  } else if (data === "no") {
    await env.STATE.delete("pending");
    await edit(env, chatId, messageId, "Annullato.");
  }
}

/** Legge il modello da Hugging Face e stima memoria GPU, disco e tempi. */
async function modelSpec(env, id) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(id)) {
    throw new Error("Scrivi il modello come utente/nome, ad esempio huihui-ai/Qwen2.5-7B-Instruct-abliterated-v2, oppure usa /modelli.");
  }
  const r = await fetch(`${HF}/api/models/${id}?blobs=true`);
  if (!r.ok) throw new Error(`Modello ${id} non trovato su Hugging Face (o privato).`);
  const info = await r.json();
  if (info.gated) throw new Error("Il modello richiede l'accettazione di una licenza su Hugging Face: non supportato.");

  const bytes = (info.siblings || [])
    .filter((f) => f.rfilename.endsWith(".safetensors"))
    .reduce((n, f) => n + (f.size || 0), 0);
  if (!bytes) throw new Error("Il modello non ha file .safetensors: vLLM non può caricarlo (i GGUF non sono supportati).");

  let config = {};
  const c = await fetch(`${HF}/${id}/resolve/main/config.json`);
  if (c.ok) config = await c.json();
  const native = config.max_position_embeddings || config.text_config?.max_position_embeddings || 8192;
  const context = Math.min(native, Number(env.MAX_CONTEXT || 32768));

  const weightsGB = bytes / 1e9;
  return {
    model: id,
    weightsGB: Math.round(weightsGB * 10) / 10,
    context,
    // pesi + margine per contesto e runtime, con vLLM che usa il 90% della memoria
    minVram: Math.ceil((weightsGB * 1.1 + 4) / 0.9),
    disk: Math.ceil(weightsGB * 1.1 + 40),
    // Stime prudenti: download da Hugging Face a ~150 MB/s più avvio e compilazione.
    // Il timeout di caricamento assume il caso lento (~100 MB/s) con ampio margine.
    loadMinutes: Math.ceil(20 + weightsGB / 0.1 / 60),
    etaMinutes: Math.ceil(4 + weightsGB / 0.15 / 60),
  };
}

async function proposePlan(env, chatId, messageId, modelId, name) {
  let spec, options;
  try {
    spec = await modelSpec(env, modelId);
    spec.name = name || modelId.split("/")[1];
    options = await gpuOptions(env, spec.minVram);
  } catch (e) {
    await edit(env, chatId, messageId, `⚠️ ${escapeHtml(e.message)}`);
    return;
  }
  const cap = Number(env.MAX_HOURLY_USD || 40);
  const best = options.find((o) => o.price <= cap);
  if (!best) {
    const cheapest = options[0];
    await edit(env, chatId, messageId, cheapest
      ? `⚠️ <b>${escapeHtml(spec.name)}</b> (${spec.weightsGB} GB) richiede ${gpuLabel(cheapest)} a ${cheapest.price} $/h, oltre il limite di ${cap} $/h (MAX_HOURLY_USD).`
      : `⚠️ Nessuna GPU in Europa con ${spec.minVram} GB di memoria libera ora per <b>${escapeHtml(spec.name)}</b> (${spec.weightsGB} GB).`);
    return;
  }

  await env.STATE.put("pending", JSON.stringify({ spec, at: Date.now() }));
  const lines = [
    `<b>${escapeHtml(spec.name)}</b>`,
    `<code>${escapeHtml(spec.model)}</code>`,
    "",
    `Pesi ${spec.weightsGB} GB · contesto ${spec.context.toLocaleString("it-IT")} token`,
    `GPU ${gpuLabel(best)} · <b>${best.price} $/h</b> · ${escapeHtml(best.dcs.join(", "))}`,
    etaLine(spec, await lastBoot(env, spec.model)),
  ];
  if (spec.weightsGB > 100) lines.push("", "⚠️ Modello molto grande: download lungo e costo alto anche durante l'avvio.");
  await edit(env, chatId, messageId, lines.join("\n"), {
    reply_markup: { inline_keyboard: [[{ text: `▶️ Avvia (${best.price} $/h)`, callback_data: "go" }, { text: "Annulla", callback_data: "no" }]] },
  });
}

/** Ultimo tempo di avvio misurato per questo modello (salvato quando arriva l'avviso "pronto"). */
async function lastBoot(env, modelId) {
  const boots = (await env.STATE.get("boots", "json")) || {};
  return boots[modelId] || null;
}

function etaLine(spec, last) {
  const estimate = `Pronto in circa ${spec.etaMinutes}–${spec.etaMinutes * 2} min`;
  return last ? `${estimate} (l'ultima volta: ${last.minutes} min su ${escapeHtml(last.gpu)})` : `${estimate} (stima, la prima volta può variare parecchio)`;
}

const gpuLabel = (o) => `${o.count > 1 ? `${o.count}× ` : ""}${o.gpu}`;

// ---------------- sessione ----------------

function missingConfig(env) {
  const missing = ["RUNPOD_API_KEY", "WEB_URL", "SERVER_URL", "SERVER_SHA256"].filter((k) => !env[k]);
  for (const k of ["WEB_URL", "SERVER_URL"]) {
    if (env[k] && !/^https:\/\/\S+$/.test(env[k])) missing.push(`${k} (deve iniziare con https://)`);
  }
  if (!env.STATE) missing.push("binding KV STATE");
  return missing;
}

async function getSession(env) {
  return (await env.STATE.get("session", "json")) || null;
}

/** Sessione ancora viva; se il pod non c'è più, ripulisce. */
async function activeSession(env) {
  const session = await getSession(env);
  if (!session) return null;
  const pod = await getPod(env, session.podId);
  if (pod && !GONE.has(pod.status)) return session;
  await clearSession(env, session);
  return null;
}

async function launch(env, chatId, messageId, spec, origin) {
  await edit(env, chatId, messageId, `⏳ Avvio di <b>${escapeHtml(spec.name)}</b>…`);
  const secret = randomB64(32);
  let pod;
  try {
    pod = await createPod(env, secret, spec, `${origin}/pod-event`);
  } catch (e) {
    await edit(env, chatId, messageId, `⚠️ ${escapeHtml(e.message)}`);
    return;
  }

  const session = {
    podId: pod.id, chatId, linkMsgId: messageId, secret,
    startedAt: Date.now(), price: pod.price, gpu: gpuLabel(pod), dc: pod.dcs.join(", "),
    model: spec.name, modelId: spec.model,
  };
  await env.STATE.put("session", JSON.stringify(session));

  const link = `${env.WEB_URL}#h=${pod.id}-8000.proxy.runpod.net&k=${secret}`;
  await edit(env, chatId, messageId, [
    `🔐 <b>${escapeHtml(spec.name)}</b> in avvio`,
    `${escapeHtml(session.gpu)} · ${pod.price} $/h · ${escapeHtml(session.dc)}`,
    "",
    `${etaLine(spec, await lastBoot(env, spec.model))}. Puoi aprire il link subito: la pagina si collega da sola, e qui ti avviso quando il modello è pronto.`,
    "",
    "• Il link vale <b>una sola volta</b>: il primo browser che lo apre occupa la sessione.",
    `• Si spegne da solo dopo ${env.IDLE_MINUTES || 20} min di inattività (max ${env.MAX_HOURS || 4} h).`,
    "• /stop distrugge tutto subito.",
  ].join("\n"), {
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
  await endAndConfirm(env, chatId, endMessage(session, "/stop"), deleted);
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
    `<b>${escapeHtml(session.model || "Modello")}</b>: ${model}`,
    `<b>Pod</b>: ${escapeHtml(pod ? pod.status : "inesistente")}`,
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
  const ms = Date.now() - session.startedAt;
  const min = Math.round(ms / 60000);
  const duration = min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
  return `Durata ${duration} · costo stimato ${((ms / 3600000) * session.price).toFixed(2)} $`;
}

/** Riepilogo di fine sessione, calcolato una volta sola (durata e costo restano fermi). */
function endMessage(session, reason) {
  const lines = [`🧨 <b>Sessione terminata</b> (${escapeHtml(reason)})`];
  if (session) lines.push(`${escapeHtml(session.model || "")} · ${escapeHtml(session.gpu)}`, costLine(session));
  return lines.join("\n");
}

const CONFIRM = {
  pending: "⏳ Verifico su RunPod che il pod sia stato eliminato…",
  ok: "✅ <b>Pod eliminato</b>, verificato su RunPod. Nulla è stato conservato.",
  retry: "⏳ RunPod non conferma ancora l'eliminazione: ho rinnovato la richiesta e ricontrollo ogni 10 minuti.",
};
const MAX_ATTEMPTS = 3;   // dopo 3 controlli periodici falliti (~30 min) arriva l'allarme

const isGone = (pod) => !pod || pod.status === "TERMINATED";

async function podsStillAlive(env, ids) {
  const alive = [];
  for (const id of ids) if (!isGone(await getPod(env, id))) alive.push(id);
  return alive;
}

/**
 * Manda il riepilogo e verifica davvero l'eliminazione: interroga RunPod finché i pod
 * risultano eliminati, poi modifica il messaggio con la conferma. Se non succede entro
 * pochi secondi, il controllo periodico continua a riprovare (vedi watchdog).
 */
async function endAndConfirm(env, chatId, summary, podIds) {
  const sent = await say(env, chatId, `${summary}\n\n${CONFIRM.pending}`);
  const interval = Number(env.VERIFY_INTERVAL_MS || 4000);
  let alive = podIds;
  for (let i = 0; i < 5 && alive.length; i++) {
    await sleep(interval);
    alive = await podsStillAlive(env, alive);
  }
  if (!alive.length) {
    await edit(env, chatId, sent.message_id, `${summary}\n\n${CONFIRM.ok}`);
    return;
  }
  for (const id of alive) await runpod(env, `/pods/${id}`, { method: "DELETE" });
  await env.STATE.put("verify", JSON.stringify({ podIds: alive, chatId, messageId: sent.message_id, summary, attempts: 0 }));
  await edit(env, chatId, sent.message_id, `${summary}\n\n${CONFIRM.retry}`);
}

/** Ripresa della verifica dal controllo periodico. */
async function continueVerification(env) {
  const v = await env.STATE.get("verify", "json");
  if (!v) return;
  const alive = await podsStillAlive(env, v.podIds);
  if (!alive.length) {
    await env.STATE.delete("verify");
    await edit(env, v.chatId, v.messageId, `${v.summary}\n\n${CONFIRM.ok}`);
    if (v.alerted) await say(env, v.chatId, "✅ Il pod che risultava ancora attivo ora è eliminato.");
    return;
  }
  for (const id of alive) await runpod(env, `/pods/${id}`, { method: "DELETE" });
  v.podIds = alive;
  v.attempts += 1;
  if (v.attempts >= MAX_ATTEMPTS && !v.alerted) {
    v.alerted = true;
    await say(env, v.chatId, [
      "⚠️ <b>Attenzione: il pod risulta ancora attivo</b> dopo più tentativi di eliminazione, e potrebbe costare.",
      ...alive.map((id) => `• <code>${escapeHtml(id)}</code>`),
      "Eliminalo a mano da console.runpod.io → Pods. Io continuo a riprovare ogni 10 minuti.",
    ].join("\n"));
  }
  await env.STATE.put("verify", JSON.stringify(v));
}

/**
 * Avvisi firmati dal pod con il segreto di sessione:
 *   "ready" → il modello è carico: avviso su Telegram e tempo di avvio memorizzato
 *   "ended" → la sessione finisce (inattività, Termina, errori): riepilogo e verifica eliminazione
 */
async function podEvent(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return new Response("", { status: 400 }); }
  const event = body.event || "ended";
  const detail = body.detail ?? body.reason;
  const session = await getSession(env);
  if (!session || !session.secret || body.pod !== session.podId || typeof detail !== "string" || !["ready", "ended"].includes(event)) {
    return new Response("", { status: 404 });
  }
  const expected = await hmacHex(session.secret, `${PROTOCOL}|${event}|${body.pod}|${detail}`);
  if (!safeEqual(expected, String(body.mac || ""))) return new Response("", { status: 403 });

  if (event === "ready") {
    ctx.waitUntil(modelReady(env, session).catch((e) => console.log("errore:", e.message)));
    return new Response("ok");
  }
  ctx.waitUntil((async () => {
    const summary = endMessage(session, detail);
    await clearSession(env, session);
    // Il pod si sta eliminando da solo: chiedo comunque l'eliminazione e poi verifico
    const ids = await deleteAllPods(env);
    await endAndConfirm(env, session.chatId, summary, [...new Set([session.podId, ...ids])]);
  })().catch((e) => console.log("errore:", e.message)));
  return new Response("ok");
}

async function modelReady(env, session) {
  if (session.readyAt) return;   // già segnalato
  session.readyAt = Date.now();
  await env.STATE.put("session", JSON.stringify(session));
  const minutes = Math.round((session.readyAt - session.startedAt) / 6000) / 10;
  if (session.modelId) {
    const boots = (await env.STATE.get("boots", "json")) || {};
    boots[session.modelId] = { minutes, gpu: session.gpu, at: session.readyAt };
    await env.STATE.put("boots", JSON.stringify(boots));
  }
  await say(env, session.chatId, `✅ <b>${escapeHtml(session.model || "Modello")}</b> pronto in ${minutes} min. Apri la chat dal pulsante qui sopra.`);
}

/** Controllo periodico: rete di sicurezza se l'autodistruzione del pod non è riuscita. */
async function watchdog(env) {
  await continueVerification(env);
  const session = await getSession(env);
  if (!session) return;
  const pod = await getPod(env, session.podId);
  const tooOld = Date.now() - session.startedAt > (Number(env.MAX_HOURS || 4) + 0.25) * 3600000;
  const gone = !pod || GONE.has(pod.status);

  if (!gone && !tooOld) return;
  const summary = endMessage(session, tooOld ? "durata massima raggiunta" : "pod spento");
  const ids = await deleteAllPods(env);
  await clearSession(env, session);
  await endAndConfirm(env, session.chatId, summary, [...new Set([session.podId, ...ids])]);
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

/** Combinazioni (GPU × numero) in UE con abbastanza memoria: meno GPU prima, poi più economiche. */
async function gpuOptions(env, minVram) {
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
    const unit = gpu.price?.secure;
    if (!gpu.secure || unit == null || !gpu.memory) continue;
    const count = GPU_COUNTS.find((n) => gpu.memory * n >= minVram);
    if (!count) continue;
    const free = (gpu.dataCenters || [])
      .filter((dc) => eu.has(dc.id) && AVAILABLE.has(String(dc.availability || "").toUpperCase()))
      .map((dc) => dc.id);
    if (free.length) options.push({ price: Math.round(unit * count * 100) / 100, gpu: gpu.id, count, dcs: free });
  }
  // Prima le soluzioni con meno GPU (dividere il modello tra più schede lo rallenta), poi il prezzo
  return options.sort((a, b) => a.count - b.count || a.price - b.price);
}

async function createPod(env, secret, spec, notifyUrl) {
  const cap = Number(env.MAX_HOURLY_USD || 40);
  const options = (await gpuOptions(env, spec.minVram)).filter((o) => o.price <= cap);
  if (!options.length) throw new Error(`Nessuna GPU in Europa con ${spec.minVram} GB libera ora. Riprova tra poco.`);

  let lastError;
  for (const opt of options) {
    const args = [`--max-model-len ${spec.context}`];
    if (opt.count > 1) args.push(`--tensor-parallel-size ${opt.count}`);
    if (env.VLLM_EXTRA_ARGS) args.push(env.VLLM_EXTRA_ARGS);
    const body = {
      name: POD_NAME,
      cloud: "SECURE",
      dataCenterIds: opt.dcs,
      image: "vllm/vllm-openai:latest",
      gpu: { id: opt.gpu, count: opt.count },
      disk: spec.disk,
      ports: ["8000/http"],
      env: {
        SESSION_SECRET: secret,
        ALLOWED_ORIGIN: new URL(env.WEB_URL).origin,
        NOTIFY_URL: notifyUrl,
        SERVER_URL: env.SERVER_URL,
        SERVER_SHA256: env.SERVER_SHA256,
        MODEL: spec.model,
        VLLM_ARGS: args.join(" "),
        IDLE_MINUTES: String(env.IDLE_MINUTES || 20),
        MAX_HOURS: String(env.MAX_HOURS || 4),
        LOAD_TIMEOUT_MINUTES: String(spec.loadMinutes),
      },
      entrypoint: ["bash", "-c"],
      cmd: [BOOT],
    };
    try {
      const pod = await runpod(env, "/pods", { method: "POST", body: JSON.stringify(body) });
      return { id: pod.id, ...opt };
    } catch (e) {
      // GPU esaurita nel frattempo o combinazione non disponibile: provo la prossima
      if (e.status === 400 || e.status === 409 || e.status === 503) { lastError = e; continue; }
      throw e;
    }
  }
  throw new Error(`Nessuna delle GPU candidate è disponibile in questo momento. Riprova tra poco.${lastError ? `\n(${lastError.message.slice(0, 200)})` : ""}`);
}

const getPod = (env, id) => runpod(env, `/pods/${id}`);

async function deleteAllPods(env) {
  const mine = items(await runpod(env, "/pods")).filter((p) => p.name === POD_NAME && p.status !== "TERMINATED");
  for (const p of mine) await runpod(env, `/pods/${p.id}`, { method: "DELETE" });
  return mine.map((p) => p.id);
}

// ---------------- utilità ----------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomB64(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64d(text) {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function hmacHex(secretB64, message) {
  const key = await crypto.subtle.importKey("raw", b64d(secretB64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// Esportate per i test
export const _test = { onUpdate, watchdog, gpuOptions, modelSpec, BOOT, PROTOCOL, MAX_ATTEMPTS };
