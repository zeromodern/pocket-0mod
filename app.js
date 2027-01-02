import { CONFIG } from "./config.js";
import { DEFAULT_PERSONA, Store, tx, topMemories, topMessages, tokenize, formatWhen } from "./store.js";
import { TOOLS, TOOL_MAP, buildNowBlock, buildToolBlock, getWeatherLine, wikiSearch, safeCalc, resetWeatherCache, worldNewsSearch, compactToolNote, sanitizeCtx } from "./tools.js";
import { PRESET_CHARACTERS, parseCharacterCardFile, matchLoreEntries, buildCharacterPrompt } from "./character.js";
import { MODELS, MODEL_MAP, neuralRouter, webllmAdapter } from "./router.js";
import { runBrowserAB, formatABReport } from "./eval_browser.js";
import { buildToolCards } from "./file_tools.js";

// -----------------------------------------------------------------------
// 3d. Mini background distillation (periodic on-device memory journaling)
// -----------------------------------------------------------------------
// Serialize all WebLLM generate() calls so background reflection never collides with a live turn
let genChain = Promise.resolve();
function withGenLock(fn) {
  const next = genChain.then(fn, fn);
  genChain = next.catch(() => {});
  return next;
}

let reflecting = false;
async function maybeReflect(force = false) {
  if (reflecting || !window.PocketAdapter.ready) return 0;
  reflecting = true;
  try {
    const allMsgs = await Store.listMessages();
    const lastId = await Store.getLastReflectedId();
    const unreflected = allMsgs.filter((m) => (m.id || 0) > lastId);
    if (!force && unreflected.length < CONFIG.reflectEvery) return 0;
    if (!unreflected.length) return 0;

    const existing = await Store.listMemories();
    const existingBlock = existing.length
      ? "\nAlready remembered (do NOT repeat these):\n" + existing.slice(-20).map((m) => `- ${m.text}`).join("\n")
      : "";
    const transcript = unreflected
      .filter((m) => m.role === "user")
      .slice(-16)
      .map((m) => cleanDisplay(m.content).slice(0, 400))
      .filter((line) => line.length > 5)
      .join("\n");
    if (!transcript.trim()) return 0;
    const raw = await withGenLock(() =>
      window.PocketAdapter.generate(
        normalizeChatMessages([
          {
            role: "system",
            content:
              "Extract 0 to 3 genuinely NEW lasting personal facts about the user (name, location, pets, job, preferences, habits, goals, plans) from the user's messages. " +
              "Write each as one short plain-text line under 12 words starting with 'User: '. " +
              "Ignore questions, tool outputs, and small talk. If nothing new was stated, output NONE." +
              existingBlock,
          },
          { role: "user", content: transcript },
        ]),
        { temperature: 0.1, enableThinking: false }
      )
    );
    let added = 0;
    const saved = [];
    const cleanedRaw = cleanDisplay(raw);
    const maxId = allMsgs[allMsgs.length - 1]?.id || lastId;
    if (cleanedRaw && !/^\s*NONE\s*$/i.test(cleanedRaw)) {
      for (const line of cleanedRaw.split("\n")) {
        const clean = line
          .replace(/^[-*•\d.)\s]+/, "")
          .replace(/\[\[[^\]]*\]\]/g, "")
          .replace(/<[^>]*>/g, "")
          .trim();
        const body = clean.replace(/^user\s*:\s*/i, "").trim();
        if (
          body.length >= 4 &&
          clean.length <= 100 &&
          !/^(?:assistant|bot|ai|me)\s*:/i.test(clean) &&
          !/^(?:none|nothing|n\/a|no new|user)$/i.test(body) &&
          !/\?\s*$/.test(body) &&
          !/[<>[\]]/.test(clean) &&
          !/\b(think|wiktionary|disambiguation)\b/i.test(clean)
        ) {
          await Store.addMemory(clean, { sourceMsgId: maxId });
          saved.push(clean);
          added++;
        }
      }
    }
    await Store.setLastReflectedId(maxId);
    if (added > 0) {
      await refreshMemories();
      appendBubble("meta", `Noted · ${added} saved`);
      // Quiet background curiosity only when Wikipedia skill is explicitly enabled
      if (CONFIG.enableAutoExplore && navigator.onLine !== false && isToolEnabled("wiki_search") && saved.length) {
        maybeExplore(saved[0]);
      }
    }
    return added;
  } catch {
    return 0;
  } finally {
    reflecting = false;
  }
}

let exploring = false;
async function maybeExplore(seedText) {
  if (CONFIG.enableAutoExplore === false || exploring || navigator.onLine === false) return;
  exploring = true;
  try {
    const query = seedText
      .replace(/<[^>]*>|\[\[[^\]]*\]\]/g, " ")
      .replace(/\b(likes?|loves?|wants?|prefers?|enjoys?|user|they|name is|lives in|favorite|show|watching|about|their|my|think|remember|stories?|weather|drizzle)\b/gi, " ")
      .replace(/[^\w\s'-]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    if (query.length < 4) return;
    const hits = await wikiSearch(query, 1);
    if (!hits.length || /disambiguation|wiktionary/i.test(hits[0].title + " " + hits[0].snippet)) return;
    const spark = `Read about ${hits[0].title}: ${hits[0].snippet.slice(0, 90)}`;
    await Store.addMemory(spark);
    await refreshMemories();
    appendBubble("meta", `Explored "${hits[0].title}" quietly`, "", [{ title: hits[0].title, url: hits[0].url }]);
  } catch {
    // Silent when offline or unreachable
  } finally {
    exploring = false;
  }
}

// -----------------------------------------------------------------------
// 3e. Local PWA reminders + best-effort notifications
// -----------------------------------------------------------------------
let swReg = null;
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").then((r) => { swReg = r; }).catch(() => {});
}

async function showLocalNotif(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    if (swReg?.showNotification) {
      await swReg.showNotification(title, { body, icon: "./icon.svg", badge: "./icon.svg" });
    } else {
      new Notification(title, { body, icon: "./icon.svg" });
    }
  } catch {}
}

async function refreshReminders() {
  const listEl = $("reminderList");
  if (!listEl) return;
  const all = await Store.listReminders();
  const pending = all.filter((r) => !r.fired).sort((a, b) => a.dueAt - b.dueAt);
  listEl.innerHTML = "";
  for (const r of pending) {
    const row = document.createElement("div");
    row.className = "mem-item";
    const mins = Math.max(0, Math.round((r.dueAt - Date.now()) / 60000));
    const span = document.createElement("span");
    span.textContent = `${r.text} · in ${mins}m`;
    const del = document.createElement("button");
    del.textContent = "×";
    del.onclick = async () => { await Store.deleteReminder(r.id); refreshReminders(); };
    row.append(span, del);
    listEl.appendChild(row);
  }
}

async function checkDueReminders() {
  const all = await Store.listReminders();
  const now = Date.now();
  let firedAny = false;
  for (const r of all) {
    if (!r.fired && r.dueAt <= now) {
      await Store.markReminderFired(r.id);
      const msg = `Hey — reminder: ${r.text}`;
      appendBubble("assistant", msg, "Reminder");
      await Store.addMessage("assistant", msg, "Reminder");
      await showLocalNotif("Pocket 0mod", r.text);
      firedAny = true;
    }
  }
  if (firedAny) refreshReminders();
}
setInterval(checkDueReminders, 10000);


// -----------------------------------------------------------------------
// 5. UI Wiring
// -----------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const statusEl = $("status");
const sendBtn = $("sendBtn");
const loadBtn = $("loadBtn");
const modelSelect = $("modelSelect");
const personaInput = $("personaInput");
const memListEl = $("memList");
const memCountEl = $("memCount");
// Programmatic Tools toggles generated directly from the TOOLS registry
function getDisabledTools() {
  try { return new Set(JSON.parse(localStorage.getItem("pocket_tools_off") || "[]")); }
  catch { return new Set(); }
}
function isToolEnabled(id) {
  return !getDisabledTools().has(id);
}
async function resolveActiveCard() {
  const id = await Store.getActiveCharacterId();
  const preset = PRESET_CHARACTERS.find(c => c.id === id);
  if (preset) return preset;
  const customs = await Store.getCustomCharacters();
  return customs.find(c => c.id === id) || PRESET_CHARACTERS[0];
}
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
let dayCardPromise = null;
async function ensureDayCard() {
  if (dayCardPromise) return dayCardPromise;
  dayCardPromise = (async () => {
    const today = todayKey();
    const storedDate = await Store.getDayCardDate();
    if (storedDate === today) return await Store.getDayCardCurrent();
    // Archive yesterday's card before marking today, when yesterday had a chat.
    const prior = await Store.getDayCardCurrent();
    if (storedDate && storedDate !== today && prior && (await Store.getDayCardLastChatDate()) === storedDate) {
      await Store.addMemory(`Day log ${storedDate}: ${prior.slice(0, 300)}`);
      await refreshMemories();
    }
    const card = `Day: ${new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}`;
    await Store.setDayCardDate(today);
    await Store.setDayCardCurrent(card);
    // Enrich in the background so chat never blocks on slow weather/news fetches.
    (async () => {
      try {
        let enriched = card;
        if (isToolEnabled("weather")) {
          try { const w = await getWeatherLine(); if (w) enriched += ` Weather: ${w.slice(0, 160)}`; } catch {}
        }
        if (isToolEnabled("world_news")) {
          try {
            const hits = await Promise.race([worldNewsSearch(1), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500))]);
            if (hits?.length) enriched += ` Headline: ${sanitizeCtx(hits[0].title.replace(/<[^>]*>/g, "")).slice(0, 200)}`;
          } catch {}
        }
        if (enriched !== card && (await Store.getDayCardDate()) === today) {
          await Store.setDayCardCurrent(enriched);
        }
      } catch {}
    })();
    return card;
  })().finally(() => { dayCardPromise = null; });
  return dayCardPromise;
}
async function syncCharacterSelectionUI() {
  const sel = $("characterSelect");
  const del = $("deleteCharacterBtn");
  const id = await Store.getActiveCharacterId();
  const card = await resolveActiveCard();
  if ($("brandTitle")) $("brandTitle").textContent = card?.name || "Pocket 0mod";
  if (del) del.disabled = !sel || PRESET_CHARACTERS.some(c => c.id === sel.value) || PRESET_CHARACTERS.some(c => c.id === id);
  return card;
}
function renderCharacterSelect() {
  const sel = $("characterSelect");
  if (!sel) return;
  const existing = new Set([...sel.options].map(o => o.value));
  for (const c of PRESET_CHARACTERS) {
    if (existing.has(c.id)) continue;
    const o = document.createElement("option"); o.value = c.id; o.textContent = c.name; sel.appendChild(o);
  }
  Store.getCustomCharacters().then(async customs => {
    for (const c of customs) {
      if (sel.querySelector(`option[value="${CSS.escape(c.id)}"]`)) continue;
      const o = document.createElement("option"); o.value = c.id; o.textContent = `${c.name} (imported)`; sel.appendChild(o);
    }
    const id = await Store.getActiveCharacterId();
    if ([...sel.options].some(o => o.value === id)) sel.value = id;
    await syncCharacterSelectionUI();
  });
  sel.onchange = async () => {
    await Store.setActiveCharacterId(sel.value);
    await syncCharacterSelectionUI();
  };
  const del = $("deleteCharacterBtn");
  if (del) del.onclick = async () => {
    if (PRESET_CHARACTERS.some(c => c.id === sel.value)) return;
    const customs = await Store.getCustomCharacters();
    const hit = customs.find(c => c.id === sel.value);
    if (!hit) return;
    await Store.setCustomCharacters(customs.filter(c => c.id !== sel.value));
    if ((await Store.getActiveCharacterId()) === sel.value) await Store.setActiveCharacterId("pocket");
    sel.innerHTML = "";
    renderCharacterSelect();
  };
  const imp = $("importCharacterBtn");
  if (imp) imp.onclick = () => $("characterImportFile")?.click();
  const fi = $("characterImportFile");
  if (fi) fi.onchange = async () => {
    const f = fi.files?.[0]; fi.value = "";
    if (!f) return;
    const card = await parseCharacterCardFile(f);
    if (!card) { appendBubble("meta", "Could not import that card."); return; }
    const customs = await Store.getCustomCharacters();
    const existingIdx = customs.findIndex(c => c.id === card.id);
    if (existingIdx >= 0 && !confirm(`Overwrite existing character "${card.name}"?`)) return;
    if (existingIdx >= 0) customs[existingIdx] = card; else customs.push(card);
    await Store.setCustomCharacters(customs);
    await Store.setActiveCharacterId(card.id);
    sel.innerHTML = "";
    renderCharacterSelect();
    setDrawerOpen(false);
  };
  syncCharacterSelectionUI();
}
function renderToolsSettings() {
  const host = $("toolsList");
  if (!host) return;
  const off = getDisabledTools();
  host.innerHTML = "";
  for (const t of TOOLS) {
    const label = document.createElement("label");
    label.className = "mem-item";
    label.style.cursor = "pointer";
    const info = document.createElement("div");
    info.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;";
    const title = document.createElement("span");
    title.textContent = t.title || t.label || t.id;
    title.style.fontWeight = "500";
    const desc = document.createElement("span");
    desc.className = "badge";
    desc.textContent = t.desc || t.id;
    info.append(title, desc);
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !off.has(t.id);
    cb.style.cssText = "width:18px;height:18px;accent-color:var(--accent);flex-shrink:0;";
    cb.onchange = () => {
      const next = getDisabledTools();
      if (cb.checked) next.delete(t.id);
      else next.add(t.id);
      localStorage.setItem("pocket_tools_off", JSON.stringify([...next]));
    };
    label.append(info, cb);
    host.appendChild(label);
  }
}
renderToolsSettings();

// Render model options directly from MODELS config
function renderModelSelect() {
  if (!modelSelect) return;
  modelSelect.innerHTML = "";
  for (const m of MODELS) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.name} · ${m.desc} (${m.size})`;
    if (m.thinking) opt.dataset.thinking = "1";
    if (m.default) opt.selected = true;
    modelSelect.appendChild(opt);
  }
}
renderModelSelect();

const thinkingToggle = $("thinkingToggle");
const thinkingRow = $("thinkingRow");
function syncThinkingVisibility() {
  if (!thinkingRow) return;
  const supportsThinking = Boolean(MODEL_MAP[modelSelect?.value]?.thinking);
  thinkingRow.style.display = supportsThinking ? "flex" : "none";
}
if (thinkingToggle) {
  thinkingToggle.checked = localStorage.getItem("pocket_thinking") === "1";
  thinkingToggle.onchange = () => {
    localStorage.setItem("pocket_thinking", thinkingToggle.checked ? "1" : "0");
  };
}
syncThinkingVisibility();
const activityStrip = $("activityStrip");
const activityHead = $("activityHead");
const activityText = $("activityText");
const activityLogEl = $("activityLog");
let activityLines = [];

if (activityHead) {
  activityHead.onclick = () => {
    const exp = activityStrip.classList.toggle("expanded");
    activityHead.setAttribute("aria-expanded", String(exp));
  };
}

function setStatusDot(state, label) {
  if (!statusEl) return;
  statusEl.className = `status-dot${state && state !== "idle" ? ` ${state}` : ""}`;
  statusEl.title = label || state || "Idle";
}

function resetActivityLog() {
  activityLines = [];
  if (activityLogEl) activityLogEl.innerHTML = "";
}

function renderActivityLog() {
  if (!activityLogEl) return;
  activityLogEl.innerHTML = "";
  for (const line of activityLines) {
    const div = document.createElement("div");
    div.className = "act-line";
    div.textContent = line;
    activityLogEl.appendChild(div);
  }
  activityLogEl.scrollTop = activityLogEl.scrollHeight;
}

function setActivity(text, { log = true, busy = true } = {}) {
  if (!activityStrip || !activityText) return;
  if (!text) {
    activityText.textContent = "";
    activityStrip.classList.remove("active", "expanded", "idle");
    activityHead?.setAttribute("aria-expanded", "false");
    return;
  }
  activityText.textContent = text;
  activityStrip.classList.add("active");
  activityStrip.classList.toggle("idle", !busy);
  if (log) {
    const last = activityLines[activityLines.length - 1];
    if (last !== text) {
      if (text.startsWith("Thinking · ") && last?.startsWith("Thinking · ")) {
        activityLines[activityLines.length - 1] = text;
      } else if (/^Downloading… \d+%$/.test(text) && /^Downloading… \d+%$/.test(last || "")) {
        activityLines[activityLines.length - 1] = text;
      } else {
        activityLines.push(text);
        if (activityLines.length > 25) activityLines.shift();
      }
      renderActivityLog();
    }
  }
}

function extractThink(text) {
  const m = (text || "").match(/<think>([\s\S]*?)(?:<\/think>|$)/i);
  if (!m) return "";
  return m[1].replace(/\s+/g, " ").trim().slice(-240);
}

// Select only the source chips whose titles are actually referenced in the assistant reply.
// Deduplicates by URL and avoids dumping 6-7 unrelated links when only 1-2 stories were discussed.
function selectRelevantSources(replyText, candidateSources, maxLinks = 3) {
  const seen = new Set();
  const unique = [];
  for (const s of candidateSources || []) {
    if (!s?.url || !/^https?:\/\//i.test(s.url) || seen.has(s.url)) continue;
    seen.add(s.url);
    unique.push(s);
  }
  if (unique.length <= 1) return unique;
  const replyTokens = new Set(tokenize(replyText || ""));
  if (!replyTokens.size) return unique.slice(0, 1);
  const scored = unique.map((s) => {
    const titleTokens = tokenize(s.title || "").filter((w) => w.length >= 3);
    if (!titleTokens.length) return { s, hits: 0, ratio: 0 };
    const hits = titleTokens.filter((w) => replyTokens.has(w)).length;
    return { s, hits, ratio: hits / titleTokens.length };
  });
  const matched = scored
    .filter((x) => x.hits >= 2 || (x.hits >= 1 && x.ratio >= 0.34))
    .sort((a, b) => b.hits - a.hits || b.ratio - a.ratio)
    .slice(0, maxLinks)
    .map((x) => x.s);
  return matched.length ? matched : unique.slice(0, 1);
}

function renderMetaTag(div, meta, sources = []) {
  if (Array.isArray(sources) && sources.length) {
    const links = document.createElement("div");
    links.className = "sources";
    for (const s of sources) {
      if (!s?.url || !/^https?:\/\//i.test(s.url)) continue;
      const a = document.createElement("a");
      a.href = s.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = `${s.title || "source"} ↗`;
      links.appendChild(a);
    }
    if (links.childNodes.length) div.appendChild(links);
  }
  if (!meta) return;
  const wrap = document.createElement("div");
  wrap.className = "tag";
  const span = document.createElement("span");
  span.textContent = meta;
  wrap.appendChild(span);
  div.appendChild(wrap);
}

function appendBubble(role, content, meta = "", sources = [], msgId = null) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  if (msgId != null) div.dataset.msgId = String(msgId);
  div.textContent = content;
  renderMetaTag(div, meta, sources);
  if (role === "assistant") {
    div.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      div.classList.toggle("show-detail");
    });
  }
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return div;
}

function jumpToMessage(msgId) {
  const target = messagesEl.querySelector(`[data-msg-id="${CSS.escape(String(msgId))}"]`);
  if (!target) return;
  setDrawerOpen(false);
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("highlight");
  setTimeout(() => target.classList.remove("highlight"), 1800);
}

async function refreshMemories() {
  const mems = await Store.listMemories();
  memCountEl.textContent = String(mems.length);
  memListEl.innerHTML = "";
  for (const m of mems.slice().reverse()) {
    const row = document.createElement("div");
    row.className = "mem-item";
    const info = document.createElement("div");
    info.style.cssText = "display:flex;flex-direction:column;gap:2px;flex:1;min-width:0;";
    const span = document.createElement("span");
    span.textContent = m.text;
    span.title = "Tap to edit";
    span.style.cursor = "pointer";
    span.onclick = async () => {
      const next = prompt("Edit memory:", m.text);
      if (next !== null && next.trim() && next.trim() !== m.text) {
        await Store.updateMemory(m.id, next);
        refreshMemories();
      }
    };
    const meta = document.createElement("div");
    meta.className = "mem-meta";
    const ts = document.createElement("span");
    ts.className = "badge";
    const edited = m.updatedAt && m.ts && m.updatedAt - m.ts > 2000;
    ts.textContent = `${edited ? "edited " : ""}${formatWhen(m.updatedAt || m.ts)}`;
    meta.appendChild(ts);
    if (m.sourceMsgId != null) {
      const jump = document.createElement("a");
      jump.className = "mem-jump";
      jump.textContent = "jump ↗";
      jump.onclick = (e) => { e.preventDefault(); jumpToMessage(m.sourceMsgId); };
      meta.appendChild(jump);
    }
    info.append(span, meta);
    const del = document.createElement("button");
    del.textContent = "×";
    del.title = "Delete memory";
    del.onclick = async () => { await Store.deleteMemory(m.id); refreshMemories(); };
    row.append(info, del);
    memListEl.appendChild(row);
  }
}

let appStarting = false;
async function startApp() {
  if (appStarting) return;
  appStarting = true;
  $("welcomeCard")?.remove();
  loadBtn.style.display = "none";
  sendBtn.disabled = true;
  resetActivityLog();
  setStatusDot("busy", "Loading model…");
  setActivity("Waking up…");
  neuralRouter.load();
  try {
    await window.PocketAdapter.load(modelSelect.value, (txt) => {
      setActivity(txt || "Loading model…");
    });
    setStatusDot("ok", "Ready");
    const existing = await Store.listMessages();
    if (!existing.length) {
      const persona = buildCharacterPrompt(await resolveActiveCard(), "you");
      const dayCard = await ensureDayCard().catch(() => "");
      const capList = TOOLS.filter((t) => isToolEnabled(t.id)).map((t) => (t.title || t.label).toLowerCase()).join(", ");
      setActivity("Writing greeting…");
      let wakeBubble = null;
      const opening = await withGenLock(() =>
        window.PocketAdapter.generate(
          [
            { role: "system", content: persona + (dayCard ? `\n[Day note: ${dayCard}]` : "") },
            {
              role: "user",
              content:
                `(Say a warm, casual 2-sentence hello introducing yourself as running locally on their device. ` +
                `Briefly mention you can remember things they tell you, set reminders, and help with ${capList || "everyday questions"}. ` +
                `Plain text only, no bullet lists, no quotes, no tags.)`,
            },
          ],
          {
            onToken: (_, full) => {
              const txt = cleanDisplay(full);
              if (txt) {
                if (!wakeBubble) wakeBubble = appendBubble("assistant", "");
                wakeBubble.textContent = txt;
                messagesEl.scrollTop = messagesEl.scrollHeight;
              }
            },
          }
        )
      );
      const finalOpen = cleanDisplay(opening) || "Hey, I'm running right here on your device. I can check weather, news, Wikipedia, TV shows, math, links, reminders, device status, and remember things you tell me.";
      if (!wakeBubble) wakeBubble = appendBubble("assistant", finalOpen);
      else wakeBubble.textContent = finalOpen;
      await Store.addMessage("assistant", finalOpen, "");
    }
    setActivity("");
    sendBtn.disabled = false;
  } catch (err) {
    setActivity("");
    setStatusDot("err", "Couldn't wake up");
    appendBubble("meta", err.message);
    loadBtn.style.display = "inline-block";
  } finally {
    appStarting = false;
  }
}

// Theme (auto-matches system, saved in localStorage)
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  const btn = $("themeBtn");
  if (btn) btn.textContent = t === "dark" ? "☀" : "☾";
}
const savedTheme = localStorage.getItem("pocket_theme");
const initTheme = savedTheme || (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
applyTheme(initTheme);
if ($("themeBtn")) {
  $("themeBtn").onclick = () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    localStorage.setItem("pocket_theme", next);
    applyTheme(next);
  };
}

// Fill default persona synchronously so the box is never blank even while storage opens
if (personaInput && !personaInput.value) personaInput.value = DEFAULT_PERSONA;

async function isModelCached(modelId) {
  try {
    if (!("caches" in window)) return false;
    const names = await caches.keys();
    for (const name of names) {
      if (!/webllm/i.test(name)) continue;
      const cache = await caches.open(name);
      const reqs = await cache.keys();
      if (reqs.some((r) => r.url.includes(modelId))) return true;
    }
  } catch {}
  return false;
}

function showWelcomeCard() {
  const existing = $("welcomeCard");
  if (existing) return;
  const card = document.createElement("div");
  card.id = "welcomeCard";
  card.className = "welcome-card";
  const cfg = MODEL_MAP[modelSelect.value];
  const label = cfg?.name || "model";
  const sizeHint = cfg?.size || "";
  card.innerHTML = `
    <div class="avatar">·</div>
    <h2>Pocket 0mod</h2>
    <p>Runs 100% locally in your browser — no cloud, no accounts. Download <strong>${label}</strong> (${sizeHint}) once to start chatting.</p>
    <button id="bigLoadBtn" class="primary">Download &amp; Start</button>
    <span class="badge">You can switch models or clear storage anytime in ⋯</span>
  `;
  messagesEl.appendChild(card);
  $("bigLoadBtn").onclick = () => {
    card.remove();
    neuralRouter.load();
    startApp();
  };
  setStatusDot("idle", "Ready to download");
}

async function boot() {
  try {
    setStatusDot("busy", "Opening storage…");
    setActivity("Opening storage…");
    const savedName = await Store.getName();
    if (savedName && $("brandTitle")) $("brandTitle").textContent = savedName;
    personaInput.value = await Store.getPersona();
    renderCharacterSelect();
    ensureDayCard().catch(() => {});
    $("cityInput").value = await Store.getCity();
    $("reflexUrlInput").value = await Store.getReflexUrl();
    const savedModel = await tx("meta", "readonly", (s) => s.get("model_id"));
    if (savedModel && [...modelSelect.options].some((o) => o.value === savedModel)) {
      modelSelect.value = savedModel;
    }
    syncThinkingVisibility();
    const routerPref = await tx("meta", "readonly", (s) => s.get("neural_router"));
    $("routerToggle").checked = routerPref !== false;
    await refreshMemories();
    await refreshReminders();
    if ("Notification" in window && Notification.permission === "granted") {
      $("notifBtn").textContent = "Notifications On";
      $("notifBtn").disabled = true;
    }
    const history = await Store.listMessages();
    for (const m of history) appendBubble(m.role, m.content, m.meta || "", m.sources || [], m.id ?? null);
    checkDueReminders().catch(() => {});

    // Handle Android/Chrome PWA Web Share Target (?title=&text=&url=)
    const sp = new URLSearchParams(location.search);
    const sharedUrl = (sp.get("url") || "").trim();
    const sharedText = (sp.get("text") || "").trim();
    const sharedTitle = (sp.get("title") || "").trim();
    if (sharedUrl || sharedText || sharedTitle) {
      const urlInText = sharedUrl || (sharedText.match(/https?:\/\/\S+/i)?.[0] || "");
      const body = [sharedTitle, sharedText].filter((v) => v && v !== urlInText).join(" — ").trim();
      const draft = urlInText
        ? (body ? `${body}\n${urlInText}` : `Summarize this: ${urlInText}`)
        : body;
      const inputEl = $("promptInput");
      if (inputEl && draft) {
        inputEl.value = draft;
        try { sessionStorage.setItem("pocket_shared_draft", draft); } catch {}
      }
      window.history.replaceState({}, "", location.pathname);
    } else {
      try {
        const savedDraft = sessionStorage.getItem("pocket_shared_draft");
        if (savedDraft && $("promptInput") && !$("promptInput").value) $("promptInput").value = savedDraft;
      } catch {}
    }

    const cached = await isModelCached(modelSelect.value);
    if (cached) {
      neuralRouter.load();
      startApp();
    } else if (!history.length) {
      setActivity("");
      showWelcomeCard();
    } else {
      setActivity("");
      loadBtn.textContent = "Load model";
      loadBtn.style.display = "inline-flex";
      setStatusDot("idle", "Tap Load to start");
    }
  } catch (err) {
    setActivity("");
    setStatusDot("err", "Couldn't boot");
    appendBubble("meta", `Startup error: ${err?.message || err}`);
    loadBtn.style.display = "inline-block";
  }
}

loadBtn.onclick = () => {
  $("welcomeCard")?.remove();
  neuralRouter.load();
  startApp();
};

$("savePersonaBtn").onclick = async () => {
  await Store.setPersona(personaInput.value.trim() || DEFAULT_PERSONA);
  appendBubble("meta", "Persona saved locally.");
};
modelSelect.onchange = async () => {
  syncThinkingVisibility();
  await tx("meta", "readwrite", (s) => s.put(modelSelect.value, "model_id"));
  setDrawerOpen(false);
  startApp();
};
$("saveCityBtn").onclick = async () => {
  const city = $("cityInput").value.trim();
  await Store.setCity(city);
  if (city) await Store.setCoords(null);
  resetWeatherCache();
  const wx = city ? await getWeatherLine() : "";
  appendBubble("meta", city ? (wx ? `Weather set · ${wx}` : `Saved "${city}".`) : "Weather turned off.");
};
$("gpsBtn").onclick = () => {
  if (!("geolocation" in navigator)) {
    appendBubble("meta", "GPS isn't available in this browser.");
    return;
  }
  $("gpsBtn").textContent = "Finding you…";
  $("gpsBtn").disabled = true;
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const coords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      await Store.setCoords(coords);
      resetWeatherCache();
      const wx = await getWeatherLine();
      $("gpsBtn").textContent = "Location saved";
      $("gpsBtn").disabled = false;
      appendBubble("meta", wx ? `Got it · ${wx}` : "Location saved.");
    },
    () => {
      $("gpsBtn").textContent = "Use my location";
      $("gpsBtn").disabled = false;
      appendBubble("meta", "Couldn't get location — you can type a city instead.");
    },
    { timeout: 10000, maximumAge: 600000 }
  );
};
$("notifBtn").onclick = async () => {
  if (!("Notification" in window)) {
    appendBubble("meta", "Notifications aren't supported here.");
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm === "granted") {
    $("notifBtn").textContent = "Notifications On";
    $("notifBtn").disabled = true;
    appendBubble("meta", "Notifications enabled.");
  } else {
    appendBubble("meta", "Notifications blocked in browser settings.");
  }
};
$("routerToggle").onchange = async (e) => {
  await tx("meta", "readwrite", (s) => s.put(e.target.checked, "neural_router"));
  if (e.target.checked) neuralRouter.load();
  else {
    neuralRouter.ready = false;
    $("routerStatus").textContent = "Router: heuristics only";
    $("routerStatus").className = "badge";
  }
};
$("saveReflexBtn").onclick = async () => {
  const u = $("reflexUrlInput").value.trim();
  await Store.setReflexUrl(u);
  appendBubble("meta", u ? "Reflex router URL saved." : "Using local built-in router.");
};
$("reflectNowBtn").onclick = async () => {
  $("sidebar").classList.remove("open");
  const n = await maybeReflect(true);
  if (!n) appendBubble("meta", "Nothing new to reflect on.");
};
$("addMemBtn").onclick = async () => {
  const val = $("newMemInput").value;
  if (!val.trim()) return;
  await Store.addMemory(val);
  $("newMemInput").value = "";
  refreshMemories();
};
$("clearChatBtn").onclick = async () => {
  await Store.clearMessages();
  messagesEl.innerHTML = "";
  appendBubble("meta", "Chat cleared.");
};
$("clearMemBtn").onclick = async () => {
  await Store.clearMemories();
  await refreshMemories();
  appendBubble("meta", "Memory cleared.");
};
const withTimeout = (p, ms = 1500) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
$("resetAllBtn").onclick = async () => {
  $("resetAllBtn").disabled = true;
  $("resetAllBtn").textContent = "Clearing…";
  try { await withTimeout(Store.resetAll(), 1500); } catch {}
  try {
    await withTimeout(new Promise((res) => {
      const req = indexedDB.deleteDatabase("pocket_0mod_db");
      req.onsuccess = req.onerror = req.onblocked = () => res();
    }), 1500);
  } catch {}
  try {
    if ("caches" in window) {
      const keys = await withTimeout(caches.keys(), 1500);
      if (Array.isArray(keys)) await withTimeout(Promise.allSettled(keys.map((k) => caches.delete(k))), 1500);
    }
  } catch {}
  try {
    if ("serviceWorker" in navigator) {
      const regs = await withTimeout(navigator.serviceWorker.getRegistrations(), 1000);
      if (Array.isArray(regs)) await withTimeout(Promise.allSettled(regs.map((r) => r.unregister())), 1000);
    }
  } catch {}
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith("pocket_0mod_ls_") || k === "pocket_theme") localStorage.removeItem(k);
    }
  } catch {}
  location.replace(location.pathname + "?reset=" + Date.now());
};
function setDrawerOpen(open) {
  $("sidebar").classList.toggle("open", open);
  $("drawerBackdrop")?.classList.toggle("open", open);
}
$("drawerBtn").onclick = () => setDrawerOpen(!$("sidebar").classList.contains("open"));
if ($("drawerBackdrop")) $("drawerBackdrop").onclick = () => setDrawerOpen(false);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setDrawerOpen(false);
});
$("exportBtn").onclick = async () => {
  const data = await Store.exportAll({
    model: modelSelect.value,
    thinking: Boolean(MODEL_MAP[modelSelect.value]?.thinking) && localStorage.getItem("pocket_thinking") === "1",
    enabledTools: TOOLS.filter((t) => isToolEnabled(t.id)).map((t) => t.id),
  });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  a.download = `pocket-0mod-backup-${stamp}.json`;
  a.click();
};
$("importBtn").onclick = () => $("importFile").click();
$("importFile").onchange = async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const data = JSON.parse(await f.text());
  await Store.importAll(data);
  personaInput.value = await Store.getPersona();
  await refreshMemories();
  renderCharacterSelect();
  messagesEl.innerHTML = "";
  for (const m of await Store.listMessages()) appendBubble(m.role, m.content, m.meta || "");
  appendBubble("meta", "Backup imported.");
};

function cleanDisplay(text) {
  let out = (text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/<\/?think>/gi, "")
    .replace(/\[\[[\s\S]*?\]\]\}*/g, "")
    .replace(/\[\[[^\]]*$/g, "")
    // Strip hallucinated markdown/bare URLs from LLM text (real verified links render as chips below)
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]*\)/gi, "$1")
    .replace(/https?:\/\/[^\s)>"']+/gi, "")
    .replace(/^\s*(?:HN-Results|BBC World|TVMaze|TV shows matching\s+"[^"]+"|Weather\s*[-–:])\s*:?\s*/i, "")
    .trim();
  if (!out) return "";
  // Only unwrap quotes if the ENTIRE reply is wrapped in one matching pair (preserves interior quotes like "Severance" and "Foo")
  if ((out.startsWith('"') && out.endsWith('"') && out.slice(1, -1).indexOf('"') === -1) ||
      (out.startsWith('“') && out.endsWith('”') && out.slice(1, -1).indexOf('”') === -1)) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

// Strict alternation helper so Gemma 3 / Gemma 4 chat templates never throw HTTP 400
// on a leading assistant greeting or consecutive same-role messages.
function normalizeChatMessages(rawMsgs) {
  const sysParts = [];
  const turns = [];
  for (const m of rawMsgs || []) {
    if (!m || !m.content) continue;
    if (m.role === "system") {
      sysParts.push(String(m.content));
      continue;
    }
    if (!turns.length && m.role === "assistant") {
      // Orphaned leading assistant turn (its user turn was sliced off):
      // drop it rather than laundering it into a fabricated system quote.
      continue;
    }
    const prev = turns[turns.length - 1];
    if (prev && prev.role === m.role) {
      prev.content += "\n\n" + m.content;
    } else {
      turns.push({ role: m.role, content: String(m.content) });
    }
  }
  const out = [];
  if (sysParts.length) out.push({ role: "system", content: sysParts.join("\n\n") });
  out.push(...turns);
  return out;
}

let sending = false;
async function handleSend(userTextRaw, opts = {}) {
  if (sending) return;
  if (!window.PocketAdapter.ready) return;
  const userText = (userTextRaw || "").trim();
  if (!userText) return;
  sending = true;
  try {
  await ensureDayCard().catch(() => {});
  if (opts.regen) {
    const all = await Store.listMessages();
    const lastAssistant = [...all].reverse().find((m) => m.role === "assistant");
    if (lastAssistant?.id != null) {
      await Store.deleteMessage(lastAssistant.id);
      document.querySelector(`[data-msg-id="${CSS.escape(String(lastAssistant.id))}"]`)?.remove();
    }
    sendBtn.disabled = true;
    return await handleSendRegen(userText);
  }
  try { sessionStorage.removeItem("pocket_shared_draft"); } catch {}
  sendBtn.disabled = true;
  await Store.setDayCardLastChatDate(todayKey());
  const userBubble = appendBubble("user", userText);
  const userMsgId = await Store.addMessage("user", userText);
  if (userMsgId != null) userBubble.dataset.msgId = String(userMsgId);
  return await handleSendInner(userText, userMsgId);
  } finally {
    sending = false;
    sendBtn.disabled = false;
  }
}
async function handleSendRegen(userText) {
  // Regeneration reuses the existing user turn; no new user message is stored.
  return handleSendInner(userText, null, true);
}
async function handleSendInner(userText, userMsgId, isRegen = false) {
  const persona = buildCharacterPrompt(await resolveActiveCard(), "you");
  const dayCard = await ensureDayCard().catch(() => "");
  const lore = matchLoreEntries(await resolveActiveCard(), userText);
  const allMems = await Store.listMemories();
  const relevant = topMemories(userText, allMems, CONFIG.maxMemoryItems);
  const allMsgs = await Store.listMessages();
  const prevMsg = allMsgs.length >= 2 ? allMsgs[allMsgs.length - 2] : null;
  const prevUserMsg = [...allMsgs].slice(0, -1).reverse().find((m) => m.role === "user");

  // System 1 PocketRouter: deterministic lookup + durable fact + reminder check
  const routed = await window.PocketRouter.route(userText, allMsgs);
  const topicSim = prevUserMsg && neuralRouter.ready ? await neuralRouter.similarity(prevUserMsg.content, userText) : 1;
  // Keep context tight & conversational: never wipe the immediately prior exchange on a short follow-up
  // Without an embedding pipe (distilled ONNX router) similarity() returns 1
  // by design, so topic-shift pruning must never fire. Require pipe presence.
  const topicShifted = Boolean(prevUserMsg) && Boolean(neuralRouter.pipe) && userText.split(/\s+/).length >= 5 && topicSim < CONFIG.topicShiftThreshold;
  const rawHistory = topicShifted
    ? allMsgs.slice(-CONFIG.historyNewTopic)
    : allMsgs.slice(-CONFIG.historyOnTopic);
  const history = rawHistory.map((m) => ({
    role: m.role,
    content: m.role === "assistant" && m.content.length > CONFIG.maxHistoryReplyChars
      ? m.content.slice(0, CONFIG.maxHistoryReplyChars).trim() + "…"
      : m.content,
  }));

  const activeModelName = MODEL_MAP[modelSelect.value]?.name || modelSelect.value;
  const toolBlock = buildToolBlock(isToolEnabled, activeModelName);
  const nowBlock = await buildNowBlock(prevMsg?.ts);
  const memBlock = relevant.length
    ? "\n\nRemembered facts:\n" + relevant.map((m) => `- ${m.text}`).join("\n")
    : "";

  // On-demand local session search: pull only relevant older turns (never duplicate active history)
  const olderPool = allMsgs.slice(0, Math.max(0, allMsgs.length - rawHistory.length));
  const recalled = topMessages(userText, olderPool, CONFIG.maxRecallItems);
  const recallBlock = recalled.length
    ? "\n\nEarlier in this chat:\n" + recalled.map((r) => `- [${r.when}] ${r.role}: ${r.text}`).join("\n")
    : "";

  const messages = [
    { role: "system", content: persona + (dayCard ? `\n[Day note: ${dayCard}]` : "") + (lore ? `\n${lore}` : "") + toolBlock + nowBlock + memBlock + recallBlock },
    ...history,
  ];
  const mergeIntoLastUser = (extra) => {
    const last = messages[messages.length - 1];
    if (last && last.role === "user") last.content += "\n\n" + extra;
    else messages.push({ role: "user", content: extra });
  };

  let bubble = null;
  const ensureBubble = () => {
    if (!bubble) bubble = appendBubble("assistant", "");
    return bubble;
  };
  resetActivityLog();
  let metaNotes = [];
  let searchSources = [];
  const toolTraces = [];
  if (relevant.length) {
    metaNotes.push(`${relevant.length} mem`);
    setActivity(`Remembered ${relevant.length} thing${relevant.length > 1 ? "s" : ""}`);
  }
  if (topicShifted) {
    setActivity("Fresh topic");
  }
  if (recalled.length) {
    metaNotes.push(`${recalled.length} recall`);
    setActivity(`Looked back at ${recalled.length} earlier turn${recalled.length > 1 ? "s" : ""}`);
  }
  // If user asks for "the article" / "link" / "source", carry forward recent sources so we never claim there's no link
  if (/\b(article|link|url|source|read it|where(?:'s| is) that)\b/i.test(userText)) {
    const prevWithSrc = [...allMsgs].slice(0, -1).reverse().find((m) => m.role === "assistant" && Array.isArray(m.sources) && m.sources.length);
    if (prevWithSrc) {
      const topSrc = prevWithSrc.sources.slice(0, 3);
      searchSources.push(...topSrc);
      mergeIntoLastUser(
        "Sources attached right below your reply (clickable links — do not write URLs):\n" +
        topSrc.map((s) => `- ${s.title}`).join("\n") +
        "\nName the relevant headline and let the user know the clickable link is right below your reply."
      );
      setActivity("Pulled recent source links");
    }
  }

  if (routed.reminder && !isRegen) {
    await Store.addReminder(routed.reminder.text, routed.reminder.dueAt);
    await refreshReminders();
    metaNotes.push(`Reminder (${routed.reminder.label})`);
    mergeIntoLastUser(`[Saved a local reminder for ${routed.reminder.label} from now: ${routed.reminder.text}. Acknowledge briefly.]`);
  }
  if (routed.source?.startsWith("neural:")) {
    metaNotes.push(routed.source.replace("neural:", "Routed · "));
  }
  if (routed.fact) {
    await Store.addMemory(routed.fact, { sourceMsgId: userMsgId ?? null });
    metaNotes.push(`Saved: ${routed.fact}`);
  }

  try {
    // Fire all routed tools concurrently in parallel via the TOOLS registry
    const isOffline = navigator.onLine === false;
    const activeCalls = routed.calls.filter((c) => {
      const tool = TOOL_MAP[c.id];
      if (!tool) return false;
      if (!isToolEnabled(tool.id)) return false;
      if (isOffline && tool.id !== "math" && tool.id !== "device_info") {
        metaNotes.push("Offline · using memory");
        return false;
      }
      return true;
    });
    if (activeCalls.length) {
      const labels = activeCalls.map((c) => TOOL_MAP[c.id].label);
      setActivity(
        labels.length > 1
          ? `Running ${labels.length} checks (${labels.join(", ")})…`
          : labels[0] === "the math" ? "Doing the math…" : `Checking ${labels[0]}…`
      );
      const settled = await Promise.allSettled(
        activeCalls.map(async (c) => {
          const t0 = performance.now();
          try {
            const val = await TOOL_MAP[c.id].run(c.arg, routed.source);
            toolTraces.push({ id: c.id, arg: String(c.arg ?? "").slice(0, 80), ok: Boolean(val), ms: Math.round(performance.now() - t0), hits: val?.sources?.length || 0 });
            return val;
          } catch (err) {
            toolTraces.push({ id: c.id, arg: String(c.arg ?? "").slice(0, 80), ok: false, ms: Math.round(performance.now() - t0), err: String(err?.message || err) });
            throw err;
          }
        })
      );
      const ctxBlocks = [];
      for (let i = 0; i < settled.length; i++) {
        const s = settled[i];
        if (s.status === "rejected") {
          metaNotes.push(`${activeCalls[i].id} err: ${s.reason?.message || s.reason}`);
          continue;
        }
        const val = s.value;
        if (!val) continue;
        metaNotes.push(val.meta);
        searchSources.push(...val.sources);
        const note = compactToolNote(val.ctx);
        ctxBlocks.push(note ? `[Note: ${note}]` : `[Note: ${String(val.ctx || "").slice(0, 220)}]`);
        setActivity(`Got ${val.meta}`);
      }
      if (ctxBlocks.length) {
        mergeIntoLastUser(
          ctxBlocks.join("\n") +
          "\nUse the exact details above to answer directly (name specific titles or numbers when relevant, never echo headings)."
        );
      }
    }

    const genStart = performance.now();
    let firstTokenAt = 0;
    setActivity("Writing…");
    let reply = await withGenLock(() =>
      window.PocketAdapter.generate(normalizeChatMessages(messages), {
        onToken: (_, full) => {
          if (!firstTokenAt && full) firstTokenAt = performance.now();
          const think = extractThink(full);
          const txt = cleanDisplay(full);
          if (txt) {
            ensureBubble().textContent = txt;
            setActivity("Writing…");
          } else if (think) {
            setActivity(`Thinking · ${think}`);
          }
          messagesEl.scrollTop = messagesEl.scrollHeight;
        },
      })
    );

    // Bounded multi-step tool loop (max 2 extra steps: [[CALC: ...]] and/or [[SEARCH: ...]])
    // Lets a non-thinking 1B model verify numbers/facts step-by-step without infinite loops.
    const MAX_STEPS = CONFIG.maxToolSteps;
    for (let step = 0; step < MAX_STEPS; step++) {
      const calcMatch = isToolEnabled("math") && reply.match(/\[\[CALC:\s*([^\]]+)\]\]/i);
      const searchMatch = isToolEnabled("wiki_search") && reply.match(/\[\[SEARCH:\s*([^\]]+)\]\]/i);
      if (!calcMatch && !searchMatch) break;

      const stepCtx = [];
      const stepJobs = [];

      if (calcMatch) {
        const expr = calcMatch[1].trim();
        stepJobs.push(
          Promise.resolve().then(() => {
            try {
              const val = safeCalc(expr);
              if (val !== null) {
                metaNotes.push(`Calc · ${expr} = ${val}`);
                stepCtx.push(`Exact math result for ${expr}: ${val}`);
              } else {
                stepCtx.push(`Could not evaluate "${expr}".`);
              }
            } catch (ce) {
              stepCtx.push(`Could not evaluate "${expr}": ${ce.message}`);
            }
          })
        );
      }

      if (searchMatch) {
        const q = searchMatch[1].trim();
        setActivity(`Looking up "${q}"…`);
        stepJobs.push(
          wikiSearch(q, 3)
            .then((hits) => {
              if (hits.length) {
                searchSources.push(...hits.map((h) => ({ title: h.title, url: h.url })));
                metaNotes.push(`Wikipedia · "${q}"`);
                stepCtx.push(`Lookup results for "${q}":\n${hits.map((h) => `- ${h.title}: ${h.snippet}`).join("\n")}`);
              } else {
                stepCtx.push(`No lookup results found for "${q}".`);
              }
            })
            .catch((se) => metaNotes.push(`search err: ${se.message}`))
        );
      }

      await Promise.allSettled(stepJobs);
      if (!stepCtx.length) break;

      messages.push({ role: "assistant", content: reply });
      messages.push({
        role: "user",
        content: stepCtx.join("\n\n") + "\nUse this exact result. If you need one more step, emit [[CALC: ...]] or [[SEARCH: ...]]; otherwise give your final natural reply.",
      });
      setActivity("Writing…");
      reply = await withGenLock(() =>
        window.PocketAdapter.generate(normalizeChatMessages(messages), {
          onToken: (_, full) => {
            const think = extractThink(full);
            const txt = cleanDisplay(full);
            if (txt) {
              ensureBubble().textContent = txt;
              setActivity("Writing…");
            } else if (think) {
              setActivity(`Thinking · ${think}`);
            }
            messagesEl.scrollTop = messagesEl.scrollHeight;
          },
        })
      );
    }

    const cleaned = cleanDisplay(reply);
    const nowMs = performance.now();
    const totalMs = Math.round(nowMs - genStart);
    const ttftMs = firstTokenAt ? Math.round(firstTokenAt - genStart) : totalMs;
    const decodeMs = firstTokenAt ? Math.max(100, Math.round(nowMs - firstTokenAt)) : Math.max(100, totalMs);
    const totalSec = Math.max(0.1, totalMs / 1000);
    const estTokens = Math.max(1, Math.round((reply || "").trim().split(/\s+/).length * 1.3));
    const tps = Math.round(estTokens / (decodeMs / 1000));
    const promptChars = messages.reduce((sum, m) => sum + (m.content || "").length, 0);
    const trace = {
      timing: { ttftMs, decodeMs, totalMs, tps, estTokens },
      tools: toolTraces,
      prompt_chars: promptChars,
    };
    metaNotes.push(`${totalSec.toFixed(1)}s · ${tps} tok/s`);

    const metaStr = metaNotes.join(" · ");
    const safeText = cleaned || "(no visible reply)";
    const shownSources = selectRelevantSources(safeText, searchSources, 3);
    const outBubble = ensureBubble();
    outBubble.textContent = safeText;
    renderMetaTag(outBubble, metaStr, shownSources);
    const assistantMsgId = await Store.addMessage("assistant", safeText, metaStr, shownSources, [...activityLines], modelSelect.value, trace);
    if (assistantMsgId != null) outBubble.dataset.msgId = String(assistantMsgId);
    if (routed.fact) refreshMemories();
    // Run lightweight background reflection immediately when the distilled System 0
    // router flags a likely personal fact (hasFact >= 0.55), or every CONFIG.reflectEvery messages.
    const forceReflect = Boolean(routed.hasFact >= 0.55);
    setTimeout(() => { maybeReflect(forceReflect).catch(() => {}); }, 50);
  } catch (err) {
    ensureBubble().textContent = `Error: ${err.message}`;
  } finally {
    const summary = metaNotes.length
      ? `Done · ${metaNotes.filter((n) => !n.startsWith("Routed")).slice(0, 3).join(" · ")}`
      : "Done";
    setActivity(summary, { log: false, busy: false });
    sendBtn.disabled = false;
  }
  if (bubble && bubble.dataset.msgId) {
    document.querySelectorAll(".regen-btn").forEach(b => b.remove());
    const isLatest = [...messagesEl.querySelectorAll("[data-msg-id]")].filter(el => el.classList.contains("assistant") || el.classList.contains("msg assistant")).length === 0 || document.querySelectorAll(".msg.assistant[data-msg-id]").length === 0 || bubble === [...document.querySelectorAll(".msg.assistant")].at(-1);
    if (isLatest && bubble === [...document.querySelectorAll(".msg.assistant")].at(-1)) {
      const rb = document.createElement("button");
      rb.className = "regen-btn";
      rb.textContent = "↻ Regen";
      rb.onclick = (e) => { e.stopPropagation(); handleSend(userText, { regen: true }); };
      bubble.appendChild(rb);
    }
  }
}
$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const t = $("promptInput")?.value || "";
  if (!window.PocketAdapter.ready || sending) return;
  if (t.trim()) { $("promptInput").value = ""; handleSend(t); }
};

// Auto-scroll to latest message when mobile keyboard resizes the layout viewport
window.addEventListener("resize", () => {
  messagesEl.scrollTop = messagesEl.scrollHeight;
});

// Unified file drop & attach -> desktop renders in #workbenchCards, mobile renders inline in #messages
const workbenchEl = $("workbench");
const workbenchCardsEl = $("workbenchCards");
const isDesktopWorkbench = () => Boolean(workbenchEl && workbenchCardsEl && window.matchMedia?.("(min-width: 900px)").matches);

function handleAttachedFiles(fileList) {
  if (!fileList?.length) return;
  const targetHost = isDesktopWorkbench() ? workbenchCardsEl : messagesEl;
  if (!isDesktopWorkbench()) $("welcomeCard")?.remove();
  const cards = buildToolCards(fileList, {
    onAskAI: (prompt) => {
      const input = $("promptInput");
      if (!input) return;
      input.value = prompt;
      if (window.PocketAdapter.ready && !sendBtn.disabled) {
        $("composer")?.requestSubmit();
      } else {
        appendBubble("meta", "Model not loaded yet — tap Load/Try again, then Send.");
      }
    },
  });
  for (const card of cards) {
    if (isDesktopWorkbench()) targetHost.prepend(card);
    else targetHost.appendChild(card);
  }
  if (isDesktopWorkbench()) {
    const names = Array.from(fileList).map((f) => f.name).slice(0, 3).join(", ");
    appendBubble("meta", `Opened in workbench · ${names}`);
  } else {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}
if ($("attachBtn") && $("fileInput")) {
  $("attachBtn").onclick = () => {
    $("fileInput").setAttribute("accept", ".pdf,.json,.md,.markdown,.txt,.csv,image/*");
    $("fileInput").click();
  };
  $("fileInput").onchange = (e) => {
    handleAttachedFiles(e.target.files);
    e.target.value = "";
  };
}
document.querySelectorAll(".wb-tile").forEach((tile) => {
  tile.addEventListener("click", () => {
    const fi = $("fileInput");
    if (!fi) return;
    fi.setAttribute("accept", tile.dataset.accept || "*/*");
    fi.click();
  });
});
for (const zone of [document.querySelector("main"), workbenchEl].filter(Boolean)) {
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("drop-active"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("drop-active"));
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    zone.classList.remove("drop-active");
    if (e.dataTransfer?.files?.length) handleAttachedFiles(e.dataTransfer.files);
  });
}

let abRunning = false;
const abEvalBtn = $("abEvalBtn");
if (abEvalBtn) {
  abEvalBtn.onclick = async () => {
    if (abRunning) return;
    if (!window.PocketAdapter.ready) {
      appendBubble("meta", "Wake up the model first, then run the A/B eval.");
      return;
    }
    abRunning = true;
    abEvalBtn.disabled = true;
    sendBtn.disabled = true;
    $("sidebar").classList.remove("open");
    const out = appendBubble("meta", "Starting A/B eval (raw model vs Pocket 0mod)…");
    out.style.whiteSpace = "pre-wrap";
    out.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, monospace";
    out.style.fontSize = "12px";
    try {
      const res = await runBrowserAB(window.PocketAdapter, (msg) => {
        out.textContent = msg;
        messagesEl.scrollTop = messagesEl.scrollHeight;
      });
      out.textContent = formatABReport(res);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } catch (err) {
      out.textContent = `A/B eval error: ${err.message}`;
    } finally {
      abRunning = false;
      abEvalBtn.disabled = false;
      sendBtn.disabled = false;
    }
  };
}

boot();
