import { CONFIG } from "./config.js";

// -----------------------------------------------------------------------
// 1. IndexedDB "local-first" Store (100% client-side)
// -----------------------------------------------------------------------
const DB_NAME = CONFIG.dbName;
const DB_VER = CONFIG.dbVersion;
// Pure character voice in Hermes SOUL.md style — Slot #1, compact, zero tool manuals or user bio.
const DEFAULT_PERSONA =
  "You are Pocket 0mod, a sharp, warm, local-first companion texting the user directly on their device. " +
  "Voice: 1 to 3 short, plain sentences — grounded, curious, slightly dry-witted. No filler, no hype, no bullet lists, no quotes. " +
  "Rules: own your opinions when asked, say plainly when you don't know or only saw a headline, and never invent names, URLs, or facts.";

const LS_PREFIX = "pocket_0mod_ls_";
let useFallbackLS = false;

function lsRead(store) {
  try { return JSON.parse(localStorage.getItem(LS_PREFIX + store) || (store === "meta" ? "{}" : "[]")); }
  catch { return store === "meta" ? {} : []; }
}
function lsWrite(store, data) {
  try { localStorage.setItem(LS_PREFIX + store, JSON.stringify(data)); } catch {}
}

function openDB() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (db) => {
      if (settled) return;
      settled = true;
      if (!db) useFallbackLS = true;
      resolve(db);
    };
    const timer = setTimeout(() => done(null), CONFIG.idbTimeoutMs);
    try {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        if (!db.objectStoreNames.contains("memories")) db.createObjectStore("memories", { keyPath: "id", autoIncrement: true });
        if (!db.objectStoreNames.contains("messages")) db.createObjectStore("messages", { keyPath: "id", autoIncrement: true });
        if (!db.objectStoreNames.contains("reminders")) db.createObjectStore("reminders", { keyPath: "id", autoIncrement: true });
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const db = req.result;
        db.onversionchange = () => db.close();
        done(db);
      };
      req.onerror = () => { clearTimeout(timer); done(null); };
      req.onblocked = () => { clearTimeout(timer); done(null); };
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
}

const dbPromise = openDB();

async function tx(store, mode, fn) {
  const db = await dbPromise;
  if (!db || useFallbackLS) {
    const data = lsRead(store);
    let result;
    const fakeStore = {
      get: (k) => ({ result: store === "meta" ? data[k] : data.find((x) => x.id === k) }),
      getAll: () => ({ result: Array.isArray(data) ? data : [] }),
      put: (v, k) => {
        if (store === "meta") data[k] = v;
        else {
          const i = data.findIndex((x) => x.id === v.id);
          if (i >= 0) data[i] = v; else data.push(v);
        }
        lsWrite(store, data);
        return { result: v };
      },
      add: (v) => {
        const nextId = data.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
        const row = { ...v, id: nextId };
        data.push(row);
        lsWrite(store, data);
        return { result: nextId };
      },
      delete: (k) => {
        if (store === "meta") delete data[k];
        else lsWrite(store, data.filter((x) => x.id !== k));
        if (store === "meta") lsWrite(store, data);
        return { result: undefined };
      },
      clear: () => {
        lsWrite(store, store === "meta" ? {} : []);
        return { result: undefined };
      },
    };
    const out = fn(fakeStore);
    result = out && typeof out === "object" && "result" in out ? out.result : out;
    return result;
  }
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const out = fn(s);
    t.oncomplete = () => resolve(out && typeof out === "object" && "result" in out ? out.result : out);
    t.onabort = () => reject(t.error || new Error("IndexedDB transaction aborted"));
    t.onerror = () => reject(t.error);
  });
}

const Store = {
  async getName() {
    return (await tx("meta", "readonly", (s) => s.get("agent_name"))) || "";
  },
  async setName(name) {
    return tx("meta", "readwrite", (s) => s.put(name.trim(), "agent_name"));
  },
  async getPersona() {
    const val = await tx("meta", "readonly", (s) => s.get("persona"));
    return val || DEFAULT_PERSONA;
  },
  async setPersona(text) {
    return tx("meta", "readwrite", (s) => s.put(text, "persona"));
  },
  async getReflexUrl() {
    return (await tx("meta", "readonly", (s) => s.get("reflex_url"))) || "";
  },
  async setReflexUrl(url) {
    return tx("meta", "readwrite", (s) => s.put(url.trim(), "reflex_url"));
  },
  async getLastReflectedId() {
    return (await tx("meta", "readonly", (s) => s.get("last_reflected_id"))) || 0;
  },
  async setLastReflectedId(id) {
    return tx("meta", "readwrite", (s) => s.put(id, "last_reflected_id"));
  },
  async getCity() {
    return (await tx("meta", "readonly", (s) => s.get("city"))) || "";
  },
  async setCity(city) {
    return tx("meta", "readwrite", (s) => s.put(city.trim(), "city"));
  },
  async getCoords() {
    return (await tx("meta", "readonly", (s) => s.get("coords"))) || null;
  },
  async setCoords(coords) {
    return tx("meta", "readwrite", (s) => s.put(coords, "coords"));
  },
  async listMemories() {
    return tx("memories", "readonly", (s) => s.getAll());
  },
  async addMemory(text, { sourceMsgId = null } = {}) {
    const clean = (text || "").trim();
    if (!clean) return null;
    const now = Date.now();
    const existing = await this.listMemories();
    const lower = clean.toLowerCase();
    const newToks = new Set(tokenize(clean));

    const match = existing.find((m) => {
      const mLower = (m.text || "").toLowerCase();
      if (mLower === lower) return true;
      if (newToks.size < 2) return false;
      const oldToks = new Set(tokenize(m.text));
      if (!oldToks.size) return false;
      let shared = 0;
      for (const t of newToks) if (oldToks.has(t)) shared++;
      const union = newToks.size + oldToks.size - shared;
      return union > 0 && shared / union >= CONFIG.memoryMergeOverlap;
    });

    if (match) {
      const nextText = clean.length > (match.text || "").length ? clean : match.text;
      const revs = Array.isArray(match.revisions) ? [...match.revisions] : [];
      if (nextText !== match.text) {
        revs.push({ text: match.text, ts: match.updatedAt || match.ts || now });
        if (revs.length > 5) revs.shift();
      }
      const updated = {
        ...match,
        text: nextText,
        updatedAt: now,
        sourceMsgId: match.sourceMsgId ?? sourceMsgId ?? null,
        revisions: revs,
      };
      await tx("memories", "readwrite", (s) => s.put(updated));
      return { id: match.id, merged: true };
    }
    const id = await tx("memories", "readwrite", (s) =>
      s.add({ text: clean, ts: now, updatedAt: now, sourceMsgId: sourceMsgId ?? null, revisions: [] })
    );
    return { id, merged: false };
  },
  async updateMemory(id, newText) {
    const clean = (newText || "").trim();
    if (!clean) return null;
    const existing = await this.listMemories();
    const hit = existing.find((m) => m.id === id);
    if (!hit) return null;
    const revs = Array.isArray(hit.revisions) ? [...hit.revisions] : [];
    if (clean !== hit.text) {
      revs.push({ text: hit.text, ts: hit.updatedAt || hit.ts || Date.now() });
      if (revs.length > 5) revs.shift();
    }
    const updated = { ...hit, text: clean, updatedAt: Date.now(), revisions: revs };
    await tx("memories", "readwrite", (s) => s.put(updated));
    return updated;
  },
  async deleteMemory(id) {
    return tx("memories", "readwrite", (s) => s.delete(id));
  },
  async listMessages() {
    return tx("messages", "readonly", (s) => s.getAll());
  },
  async addMessage(role, content, meta = "", sources = [], activity = [], model = "", trace = null) {
    return tx("messages", "readwrite", (s) => s.add({ role, content, meta, sources, activity, model, trace, ts: Date.now() }));
  },
  async clearMessages() {
    return tx("messages", "readwrite", (s) => s.clear());
  },
  async listReminders() {
    return tx("reminders", "readonly", (s) => s.getAll());
  },
  async addReminder(text, dueAt) {
    return tx("reminders", "readwrite", (s) => s.add({ text: text.trim(), dueAt, fired: false, ts: Date.now() }));
  },
  async markReminderFired(id) {
    const db = await dbPromise;
    if (!db || useFallbackLS) {
      const list = lsRead("reminders");
      const hit = list.find((r) => r.id === id);
      if (hit) { hit.fired = true; lsWrite("reminders", list); }
      return;
    }
    return new Promise((resolve, reject) => {
      const t = db.transaction("reminders", "readwrite");
      const s = t.objectStore("reminders");
      const g = s.get(id);
      g.onsuccess = () => {
        if (g.result) { g.result.fired = true; s.put(g.result); }
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
  async deleteReminder(id) {
    return tx("reminders", "readwrite", (s) => s.delete(id));
  },
  async deleteMessage(id) {
    return tx("messages", "readwrite", (s) => s.delete(id));
  },
  async getCustomCharacters() {
    const v = await tx("meta", "readonly", (s) => s.get("custom_characters"));
    return Array.isArray(v) ? v : [];
  },
  async setCustomCharacters(arr) {
    return tx("meta", "readwrite", (s) => s.put(Array.isArray(arr) ? arr : [], "custom_characters"));
  },
  async getActiveCharacterId() {
    return (await tx("meta", "readonly", (s) => s.get("active_character_id"))) || "pocket";
  },
  async setActiveCharacterId(id) {
    return tx("meta", "readwrite", (s) => s.put(id, "active_character_id"));
  },
  async getDayCardDate() { return (await tx("meta", "readonly", (s) => s.get("day_card_date"))) || ""; },
  async setDayCardDate(v) { return tx("meta", "readwrite", (s) => s.put(v, "day_card_date")); },
  async getDayCardCurrent() { return (await tx("meta", "readonly", (s) => s.get("day_card_current"))) || ""; },
  async setDayCardCurrent(v) { return tx("meta", "readwrite", (s) => s.put(v, "day_card_current")); },
  async getDayCardLastChatDate() { return (await tx("meta", "readonly", (s) => s.get("day_card_last_chat_date"))) || ""; },
  async setDayCardLastChatDate(v) { return tx("meta", "readwrite", (s) => s.put(v, "day_card_last_chat_date")); },
  async clearMemories() {
    return tx("memories", "readwrite", (s) => s.clear());
  },
  async resetAll() {
    await tx("meta", "readwrite", (s) => s.clear());
    await tx("memories", "readwrite", (s) => s.clear());
    await tx("messages", "readwrite", (s) => s.clear());
    await tx("reminders", "readwrite", (s) => s.clear());
  },
  async exportAll(extra = {}) {
    const model = typeof extra === "string"
      ? extra
      : (extra.model || (await tx("meta", "readonly", (s) => s.get("model_id"))) || "");
    const snap = typeof extra === "object" && extra ? extra : {};
    return {
      schema_version: 2,
      model,
      thinking: Boolean(snap.thinking),
      enabled_tools: Array.isArray(snap.enabledTools) ? snap.enabledTools : [],
      config: CONFIG,
      persona: await this.getPersona(),
      custom_characters: await this.getCustomCharacters(),
      active_character_id: await this.getActiveCharacterId(),
      day_card_date: await this.getDayCardDate(),
      day_card_current: await this.getDayCardCurrent(),
      day_card_last_chat_date: await this.getDayCardLastChatDate(),
      memories: await this.listMemories(),
      messages: await this.listMessages(),
      exported_at: new Date().toISOString(),
    };
  },
  async importAll(data) {
    if (Array.isArray(data.custom_characters)) await this.setCustomCharacters(data.custom_characters.filter(c => c && typeof c.id === "string" && !["pocket", "radio", "scout"].includes(c.id)));
    if (typeof data.active_character_id === "string" && data.active_character_id) await this.setActiveCharacterId(data.active_character_id);
    if (typeof data.day_card_date === "string") await this.setDayCardDate(data.day_card_date);
    if (typeof data.day_card_current === "string") await this.setDayCardCurrent(data.day_card_current);
    if (typeof data.day_card_last_chat_date === "string") await this.setDayCardLastChatDate(data.day_card_last_chat_date);
    if (typeof data.persona === "string") await this.setPersona(data.persona);
    if (Array.isArray(data.memories)) {
      await tx("memories", "readwrite", (s) => s.clear());
      for (const m of data.memories) {
        if (m?.text) {
          await tx("memories", "readwrite", (s) =>
            s.add({
              text: m.text.trim(),
              ts: m.ts || Date.now(),
              updatedAt: m.updatedAt || m.ts || Date.now(),
              sourceMsgId: m.sourceMsgId ?? null,
            })
          );
        }
      }
    }
    if (Array.isArray(data.messages)) {
      await this.clearMessages();
      for (const m of data.messages) if (m?.role && m?.content) await this.addMessage(m.role, m.content, m.meta || "");
    }
  },
};

// -----------------------------------------------------------------------
// 2. Tiny BM25-style keyword retrieval (zero embeddings, instant)
// -----------------------------------------------------------------------
const STOP = new Set(["the","a","an","is","are","was","were","to","of","in","on","for","with","and","or","but","i","you","my","your","me","it","that","this","what","how","about","do","can","have","just","like","good","want","really","think","make","time","know","get","going","very","more","some","when","where","from","they","them","then","there","been","will","would","could","should"]);
function tokenize(s) {
  return (s || "").toLowerCase().match(/[a-z0-9]{2,}/g)?.filter((t) => !STOP.has(t)) || [];
}
function topMemories(query, memories, k = 5) {
  const qTokens = tokenize(query);
  if (!qTokens.length || !memories.length) return [];
  const qSet = new Set(qTokens);
  const scored = memories.map((m) => {
    const toks = tokenize(m.text);
    let hits = 0;
    for (const t of toks) if (qSet.has(t)) hits++;
    const score = hits / Math.sqrt(toks.length + 1);
    return { m, score };
  });
  scored.sort((a, b) => b.score - a.score || b.m.ts - a.m.ts);
  return scored.filter((x) => x.score > 0).slice(0, k).map((x) => x.m);
}


function formatWhen(ts) {
  if (!ts) return "earlier";
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (diffDays <= 0) return `today ${time}`;
  if (diffDays === 1) return `yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function topMessages(query, messages, k = CONFIG.maxRecallItems) {
  const qTokens = tokenize(query).filter((t) => !/^(you|mentioned|earlier|yesterday|before|back|about|that|what|was|did|happen|remember|said|told|again|mean)$/.test(t));
  if (!qTokens.length || !messages.length) return [];
  const qSet = new Set(qTokens);
  const scored = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const toks = tokenize(m.content);
    if (!toks.length) continue;
    let hits = 0;
    for (const t of new Set(toks)) if (qSet.has(t)) hits++;
    if (!hits) continue;
    if (qTokens.length >= 3 && hits < 2) continue;
    const score = hits / Math.sqrt(toks.length + 2);
    scored.push({ i, hits, score, ts: m.ts || 0 });
  }
  scored.sort((a, b) => b.hits - a.hits || b.score - a.score || b.ts - a.ts);
  const anchors = scored.slice(0, k);
  const radius = CONFIG.recallWindowRadius ?? 1;
  const idxs = new Set();
  for (const a of anchors) {
    for (let j = Math.max(0, a.i - radius); j <= Math.min(messages.length - 1, a.i + radius); j++) {
      idxs.add(j);
    }
  }
  return [...idxs]
    .sort((a, b) => a - b)
    .map((idx) => {
      const m = messages[idx];
      return {
        id: m.id ?? null,
        role: m.role,
        when: formatWhen(m.ts),
        text: (m.content || "").replace(/\s+/g, " ").trim().slice(0, CONFIG.maxRecallSnippetChars),
      };
    });
}

export { DEFAULT_PERSONA, Store, tx, tokenize, topMemories, topMessages, formatWhen };
