"use strict";

/*
 * Chat cifrata con il pod.
 *
 * Il link ha la forma  .../#h=<host del pod>&k=<segreto di sessione>
 * La parte dopo "#" non viene mai inviata a nessun server.
 *
 * 1. Il browser genera una coppia di chiavi ECDH temporanea e la manda al pod,
 *    firmata (HMAC) con il segreto: il pod sa così che è il link giusto.
 * 2. Il pod risponde con la sua chiave temporanea, firmata a sua volta.
 * 3. Da ECDH + HKDF nascono due chiavi AES-GCM (una per direzione) che esistono
 *    solo nel browser e nel pod. Il segreto del link non basta a ricostruirle.
 * 4. Il pod accetta un solo handshake: chi apre il link dopo di te viene respinto.
 */

const PROTOCOL = new TextEncoder().encode("ephemeral-llm/v1");
const enc = new TextEncoder();
const dec = new TextDecoder();
const STORE = "ephemeral-llm-session";
const $ = (id) => document.getElementById(id);

// ---------- utilità ----------

function b64e(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64d(text) {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SessionError extends Error {
  constructor(title, text) { super(text); this.title = title; }
}

// ---------- sessione ----------

let session = null;   // { base, k } prima dell'handshake; { base, sid, kin, kout, seq } dopo
let keys = null;      // { in: CryptoKey, out: CryptoKey }
const convo = [];     // conversazione: solo in memoria, mai salvata

function toBase(h) {
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(h)) return h;   // solo per test locali
  if (/^[a-z0-9.-]+$/i.test(h)) return `https://${h}`;
  throw new SessionError("Link non valido", "L'indirizzo del pod nel link non è valido.");
}

function save() { sessionStorage.setItem(STORE, JSON.stringify(session)); }

function loadSession() {
  const frag = new URLSearchParams(location.hash.slice(1));
  if (frag.get("h") && frag.get("k")) {
    // Toglie il segreto dalla barra degli indirizzi e dalla cronologia
    history.replaceState(null, "", location.pathname + location.search);
    session = { base: toBase(frag.get("h")), k: frag.get("k"), seq: 0 };
    save();
    return;
  }
  const saved = sessionStorage.getItem(STORE);
  if (!saved) {
    throw new SessionError("Nessuna sessione", "Apri il link che ti ha mandato il bot su Telegram.");
  }
  session = JSON.parse(saved);
}

async function importKeys() {
  const imp = (raw, use) => crypto.subtle.importKey("raw", b64d(raw), "AES-GCM", false, [use]);
  keys = { out: await imp(session.kout, "encrypt"), in: await imp(session.kin, "decrypt") };
}

async function handshake() {
  const hmacKey = await crypto.subtle.importKey(
    "raw", b64d(session.k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = async (...parts) => new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, concat(...parts)));

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));

  const r = await fetch(`${session.base}/handshake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pub: b64e(pub), mac: b64e(await mac(PROTOCOL, enc.encode("|client|"), pub)) }),
  });
  if (r.status === 409) throw claimedError();
  if (!r.ok) throw new SessionError("Accesso negato", "Il pod non ha riconosciuto questo link.");
  const body = await r.json();

  const serverPub = b64d(body.pub);
  const transcript = concat(pub, serverPub);
  const expected = await mac(PROTOCOL, enc.encode("|server|"), transcript, enc.encode(body.sid));
  if (!sameBytes(expected, b64d(body.mac))) {
    throw new SessionError("Pod non autentico", "Il server non ha dimostrato di conoscere il segreto del link. Connessione interrotta.");
  }

  const peer = await crypto.subtle.importKey("raw", serverPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const salt = await crypto.subtle.digest("SHA-256", transcript);
  const okm = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: PROTOCOL }, hkdf, 512,
  ));

  // Il segreto del link non serve più: viene dimenticato
  session = { base: session.base, sid: body.sid, kout: b64e(okm.slice(0, 32)), kin: b64e(okm.slice(32)), seq: 0 };
  save();
  await importKeys();
}

async function seal(obj) {
  session.seq += 1;
  save();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(`${session.sid}|c2s`) },
    keys.out,
    enc.encode(JSON.stringify({ ...obj, seq: session.seq })),
  );
  return { sid: session.sid, d: b64e(concat(iv, new Uint8Array(ct))) };
}

async function unseal(blob) {
  const raw = b64d(blob);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(`${session.sid}|s2c`) },
    keys.in,
    raw.slice(12),
  );
  return JSON.parse(dec.decode(plain));
}

function claimedError() {
  return new SessionError(
    "Sessione già in uso",
    "Un altro browser ha aperto questo link prima di te. Se non sei stato tu, scrivi /stop al bot: il pod verrà distrutto subito.",
  );
}

function endedError() {
  return new SessionError(
    "Sessione terminata",
    "Il pod è stato spento (da /stop, per inattività o per durata massima) e tutto è stato distrutto. Scrivi /start al bot per una nuova sessione.",
  );
}

async function getStatus() {
  try {
    const r = await fetch(`${session.base}/status`, { cache: "no-store" });
    return r.ok ? await r.json() : null;
  } catch {
    return null;   // pod non ancora raggiungibile
  }
}

// ---------- interfaccia: avvio ----------

const t0 = Date.now();
let modelName = "";
let clock = null;

function fmt(seconds) {
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function setStep(name) {
  const order = ["pod", "lock", "model", "ready"];
  const idx = order.indexOf(name);
  document.querySelectorAll("#steps li").forEach((li) => {
    const i = order.indexOf(li.dataset.step);
    li.classList.toggle("done", i < idx);
    li.classList.toggle("active", i === idx);
  });
}

function showError(err) {
  clearInterval(clock);
  $("boot").hidden = true;
  $("chat").hidden = true;
  $("end").hidden = true;
  $("error").hidden = false;
  $("dot").className = "dot off";
  $("meta").textContent = "";
  $("err-title").textContent = err.title || "Errore";
  $("err-text").textContent = err.message;
  if (!(err instanceof SessionError)) console.error(err);
}

async function boot() {
  clock = setInterval(() => { $("elapsed").textContent = fmt((Date.now() - t0) / 1000); }, 1000);
  loadSession();
  let everReached = false, misses = 0;

  for (;;) {
    const st = await getStatus();
    if (!st) {
      // Sessione già avviata ma pod sparito: è stato distrutto
      if (session.sid && (everReached || ++misses >= 5)) throw endedError();
      setStep("pod");
    } else {
      everReached = true;
      if (!session.sid) {
        if (st.claimed) throw claimedError();
        setStep("lock");
        await handshake();
      } else if (!keys) {
        if (!st.claimed) throw endedError();
        await importKeys();
      }
      if (st.model) modelName = st.model;
      if (st.state === "ready") break;
      setStep("model");
    }
    await sleep(3000);
  }

  clearInterval(clock);
  setStep("ready");
  $("boot").hidden = true;
  $("chat").hidden = false;
  $("end").hidden = false;
  $("dot").className = "dot ok";
  $("meta").textContent = modelName ? `${modelName} · cifrato` : "cifrato · chiave temporanea";
  $("input").focus();
}

// ---------- interfaccia: chat ----------

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function inline(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
}

// Formule LaTeX: $$…$$, \[…\], \(…\), $…$ (il codice tra backtick viene lasciato com'è)
const MATH = /(`+)[\s\S]*?\1|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?=[^\s$])([^$\n`]+?)(?<=[^\s\\])\$(?!\d)/g;

function renderMath(tex, display) {
  if (window.katex) {
    try {
      return window.katex.renderToString(tex, { displayMode: display, throwOnError: false, trust: false, output: "htmlAndMathml" });
    } catch { /* formula non valida: la mostro come testo */ }
  }
  const code = `<code class="tex">${escapeHtml(tex)}</code>`;
  return display ? `<div class="math-block">${code}</div>` : code;
}

/** Sostituisce le formule con segnaposto prima del markdown, così l'escape non le rovina. */
function extractMath(src, formulas) {
  const parts = src.split(/(^\s*```[\s\S]*?^\s*```\s*$)/m);   // i blocchi di codice restano intatti
  return parts.map((part, i) => (i % 2 ? part : part.replace(MATH, (m, ticks, d1, d2, i1, i2) => {
    if (ticks) return m;
    const display = d1 !== undefined || d2 !== undefined;
    formulas.push(renderMath((d1 ?? d2 ?? i1 ?? i2).trim(), display));
    return display ? `\n\n\u0000${formulas.length - 1}\u0000\n\n` : `\u0000${formulas.length - 1}\u0000`;
  }))).join("");
}

/** Separa il "ragionamento" dei modelli che pensano (<think>…</think>) dalla risposta. */
function splitThinking(text) {
  const open = text.indexOf("<think>");
  const close = text.indexOf("</think>");
  if (open === -1 && close === -1) return { thinking: null, answer: text };
  const start = open === -1 ? 0 : open + 7;
  if (close === -1) return { thinking: text.slice(start), answer: "", pending: true };
  return { thinking: text.slice(start, close), answer: text.slice(close + 8) };
}

function render(text, streaming) {
  const { thinking, answer, pending } = splitThinking(text);
  let html = "";
  if (thinking !== null && thinking.trim()) {
    html += `<details class="think"${pending && streaming ? " open" : ""}><summary>${pending ? "Sta ragionando…" : "Ragionamento"}</summary>${markdown(thinking)}</details>`;
  }
  return html + markdown(answer.replace(/^\s+/, ""));
}

/** Markdown minimale e sicuro: tutto viene prima convertito in testo. */
function markdown(text) {
  const formulas = [];
  const src = extractMath(text, formulas);
  const out = [];
  const lines = src.replace(/\r/g, "").split("\n");
  let para = [], list = null;

  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      flushPara(); flushList();
      const code = [];
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i]);
      out.push(`<pre><button class="copy" type="button">copia</button><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const quote = line.match(/^>\s?(.*)$/);
    if (heading) { flushPara(); flushList(); out.push(`<h${heading[1].length + 1}>${inline(heading[2])}</h${heading[1].length + 1}>`); }
    else if (bullet || numbered) {
      flushPara();
      const tag = bullet ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      list = list || { tag, items: [] };
      list.items.push((bullet || numbered)[1]);
    }
    else if (quote) { flushPara(); flushList(); out.push(`<blockquote>${inline(quote[1])}</blockquote>`); }
    else if (!line.trim()) { flushPara(); flushList(); }
    else { flushList(); para.push(line); }
  }
  flushPara(); flushList();
  return out.join("")
    .replace(/<p>\u0000(\d+)\u0000<\/p>/g, (_, n) => formulas[n])
    .replace(/\u0000(\d+)\u0000/g, (_, n) => formulas[n]);
}

function addMessage(role, text) {
  $("empty")?.remove();
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  const body = document.createElement("div");
  body.className = "body";
  if (role === "user") body.textContent = text;
  el.append(body);
  $("log").append(el);
  scrollDown(true);
  return el;
}

function scrollDown(force) {
  const log = $("log");
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  if (force || nearBottom) log.scrollTop = log.scrollHeight;
}

function setInfo(el, text, isError) {
  let info = el.querySelector(".info");
  if (!info) { info = document.createElement("div"); el.append(info); }
  info.className = isError ? "info err" : "info";
  info.textContent = text;
}

let controller = null;

function setBusy(busy) {
  const btn = $("send");
  btn.classList.toggle("stop", busy);
  btn.setAttribute("aria-label", busy ? "Ferma" : "Invia");
  updateSend();
}

function updateSend() {
  $("send").disabled = !controller && !$("input").value.trim();
}

async function send(text) {
  convo.push({ role: "user", content: text });
  addMessage("user", text);
  const el = addMessage("bot", "");
  el.classList.add("thinking");
  const body = el.querySelector(".body");

  controller = new AbortController();
  setBusy(true);
  let answer = "", pending = false;
  // Ridisegna al massimo una volta per fotogramma (non chiamarla "render": nasconderebbe quella vera)
  const redraw = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { body.innerHTML = render(answer, true); pending = false; scrollDown(false); });
  };

  try {
    const r = await fetch(`${session.base}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(await seal({ messages: convo, temperature: 0.7 })),
      signal: controller.signal,
    });
    if (r.status === 403) throw new SessionError("Sessione non valida", "Il pod ha rifiutato il messaggio. Scrivi /stop e poi /start al bot.");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);

    const reader = r.body.getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const event = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        for (const line of event.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const m = await unseal(line.slice(6));
          if (m.t) { el.classList.remove("thinking"); el.classList.add("streaming"); answer += m.t; redraw(); }
          if (m.error) setInfo(el, m.error, true);
          if (m.done && m.tokens && m.elapsed) setInfo(el, `${m.tokens} token · ${(m.tokens / m.elapsed).toFixed(0)} token/s`);
        }
      }
    }
  } catch (err) {
    if (err.name === "AbortError") setInfo(el, "interrotto");
    else if (err instanceof SessionError) { showError(err); return; }
    else if (!(await getStatus())) { showError(endedError()); return; }
    else setInfo(el, "errore di connessione, riprova", true);
  } finally {
    controller = null;
    el.classList.remove("thinking", "streaming");
    body.innerHTML = render(answer, false);
    setBusy(false);
  }
  // Il ragionamento non viene rimandato al modello: occuperebbe contesto inutilmente
  const reply = splitThinking(answer).answer.trim() || answer;
  if (answer) convo.push({ role: "assistant", content: reply });
  else convo.pop();   // niente risposta: tolgo la domanda per non sbilanciare la conversazione
}

async function endSession() {
  if (!confirm("Terminare la sessione? Il pod verrà distrutto e la conversazione andrà persa.")) return;
  try {
    await fetch(`${session.base}/end`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(await seal({})),
    });
  } catch { /* il pod potrebbe già essersi spento */ }
  sessionStorage.removeItem(STORE);
  convo.length = 0;
  showError(new SessionError("Sessione chiusa", "Il pod si sta autodistruggendo. Puoi chiudere questa pagina."));
}

// ---------- eventi ----------

const input = $("input");
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  updateSend();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  if (controller) { controller.abort(); return; }
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  input.style.height = "auto";
  send(text);
});
$("end").addEventListener("click", endSession);
$("log").addEventListener("click", (e) => {
  if (!e.target.classList.contains("copy")) return;
  navigator.clipboard.writeText(e.target.nextElementSibling.textContent);
  e.target.textContent = "copiato";
  setTimeout(() => { e.target.textContent = "copia"; }, 1500);
});

updateSend();
boot().catch(showError);
