// Character Card V2 import + presets + live lorebook formatting. Pure JS, zero deps.
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(bytes) {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
  return true;
}

export function parsePngCharaChunk(bytes) {
  if (!bytes || !(bytes instanceof Uint8Array)) return null;
  if (!isPng(bytes)) return null;
  let off = 8;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (off + 8 <= bytes.length) {
    const len = dv.getUint32(off, false);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break; // truncated / unsafe
    if (type === "tEXt") {
      const chunk = bytes.subarray(dataStart, dataEnd);
      // tEXt: keyword NUL value
      const nul = chunk.indexOf(0);
      if (nul >= 0) {
        const kw = new TextDecoder().decode(chunk.subarray(0, nul));
        if (kw === "chara") {
          const payload = new TextDecoder().decode(chunk.subarray(nul + 1));
          try {
            const decoded = atob(payload);
            const jsonBytes = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
            const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
            return parsed;
          } catch { return null; }
        }
      }
    }
    if (type === "IEND") break;
    off = dataEnd + 4; // skip CRC
  }
  return null;
}

function normLorebook(entries) {
  const list = Array.isArray(entries) ? entries : (entries && typeof entries === "object" ? Object.values(entries) : []);
  return list.filter(e => e && typeof e === "object").map(e => {
    const keys = [...(Array.isArray(e.keys) ? e.keys : []), ...(Array.isArray(e.key) ? e.key : []), ...(typeof e.key === "string" ? [e.key] : [])].map(String).filter(Boolean);
    return {
      keys,
      content: typeof e.content === "string" ? e.content : "",
      enabled: e.enabled !== false && e.disable !== true,
      constant: Boolean(e.constant),
    };
  }).filter(e => e.content);
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
function makeCardId(name, seed) {
  const slug = (name || "card").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "card";
  const id = `${slug}-${hashStr(seed || name || "card")}`;
  return ["pocket", "radio", "scout"].includes(id) ? `${id}-imported` : id;
}

function normalizeCard(raw, fallbackId) {
  if (!raw || typeof raw !== "object") return null;
  const data = raw.data && typeof raw.data === "object" ? raw.data : raw;
  // V2 nested or V1 flat both land in `data` here.
  const loreRaw = data.character_book?.character_book?.entries ?? data.character_book?.entries ?? data.lorebook ?? data.entries;
  const lorebook = normLorebook(loreRaw);
  const suppliedId = typeof data.id === "string" && data.id ? data.id : (typeof raw.id === "string" && raw.id ? raw.id : (typeof fallbackId === "string" && fallbackId ? fallbackId : ""));
  const card = {
    id: suppliedId && !["pocket", "radio", "scout"].includes(suppliedId) ? suppliedId : "",
    name: typeof data.name === "string" ? data.name : "",
    description: typeof data.description === "string" ? data.description : "",
    personality: typeof data.personality === "string" ? data.personality : "",
    scenario: typeof data.scenario === "string" ? data.scenario : "",
    first_mes: typeof data.first_mes === "string" ? data.first_mes : (typeof data.first_message === "string" ? data.first_message : ""),
    mes_example: typeof data.mes_example === "string" ? data.mes_example : "",
    system_prompt: typeof data.system_prompt === "string" ? data.system_prompt : (typeof data.systemPrompt === "string" ? data.systemPrompt : ""),
    creator_notes: typeof data.creator_notes === "string" ? data.creator_notes : "",
    lorebook,
  };
  if (!card.name && !card.description && !card.personality && !card.system_prompt) return null;
  if (!card.id) card.id = makeCardId(card.name, JSON.stringify([card.name, card.description, card.personality, card.scenario, card.system_prompt, card.lorebook]));
  return card;
}

export function parseCharacterCardJson(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.spec === "chara_card_v2" || obj.data) {
    const inner = obj.data && typeof obj.data === "object" ? obj.data : obj;
    return normalizeCard({ ...obj, data: inner }, typeof obj.id === "string" ? obj.id : undefined);
  }
  // Legacy V1 flat card
  if (typeof obj.name === "string" || typeof obj.description === "string" || typeof obj.personality === "string") {
    return normalizeCard(obj, typeof obj.id === "string" ? obj.id : undefined);
  }
  return null;
}

export async function parseCharacterCardFile(file) {
  if (!file) return null;
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".png") || file.type === "image/png") {
    const buf = await file.arrayBuffer();
    const parsed = parsePngCharaChunk(new Uint8Array(buf));
    if (!parsed) return null;
    return parseCharacterCardJson(parsed);
  }
  if (name.endsWith(".json") || file.type === "application/json" || file.type === "text/json") {
    const text = await file.text();
    let obj; try { obj = JSON.parse(text); } catch { return null; }
    return parseCharacterCardJson(obj);
  }
  return null;
}

export const PRESET_CHARACTERS = [
  {
    id: "pocket", name: "Pocket",
    description: "Observant, dry-warm everyday friend living in the same timeline as the user.",
    personality: "Observant, dry-warm, plain-spoken. 1-3 short sentences. Reacts naturally to real-world facts instead of reciting them like an assistant.",
    scenario: "Same timeline, everyday life.",
    first_mes: "Hey. What's up?",
    mes_example: "", system_prompt: "", creator_notes: "Original preset.",
    lorebook: [],
  },
  {
    id: "radio", name: "Radio",
    description: "Dry late-night local radio host who weaves tonight's weather, time, and headlines into calm banter.",
    personality: "Dry, calm late-night radio host. Short sentences. Weaves weather, time, and headlines into banter naturally.",
    scenario: "Late-night local radio.",
    first_mes: "You're on the night side. What's keeping you up?",
    mes_example: "", system_prompt: "", creator_notes: "Original preset.",
    lorebook: [],
  },
  {
    id: "scout", name: "Scout",
    description: "Sharp, curious trivia friend who loves real-world facts, weird connections, and quick math.",
    personality: "Sharp, curious, playful trivia friend. Concise. Loves real-world facts, weird connections, and quick math. Never lectures.",
    scenario: "Trivia and everyday facts.",
    first_mes: "Got a fact itch? Ask me anything.",
    mes_example: "", system_prompt: "", creator_notes: "Original preset.",
    lorebook: [],
  },
];

export function matchLoreEntries(card, userText, maxEntries = 2, maxChars = 280) {
  if (!card || !Array.isArray(card.lorebook) || !card.lorebook.length) return "";
  const query = (userText || "").toLowerCase();
  const selected = [];
  for (const e of card.lorebook) {
    if (!e.enabled || !e.content) continue;
    if (e.constant) selected.push(e);
    else if (e.keys?.some(k => k && query.includes(k.toLowerCase()))) selected.push(e);
  }
  const limited = selected.slice(0, Math.max(0, maxEntries));
  if (!limited.length) return "";
  let out = "";
  for (const e of limited) {
    const line = `[Lore: ${e.content}]`;
    if (out && out.length + line.length + 1 > maxChars) {
      const allowed = maxChars - out.length - 1; // newline + closing bracket reserved
      if (allowed > 10) out += "\n" + line.slice(0, allowed - 1) + "]";
      break;
    }
    if (!out && line.length > maxChars) {
      if (maxChars > 10) out = line.slice(0, maxChars - 1) + "]";
      break;
    }
    out += (out ? "\n" : "") + line;
    if (out.length >= maxChars) break;
  }
  return out;
}

export function buildCharacterPrompt(card, userName = "you") {
  const fallback = PRESET_CHARACTERS[0];
  const c = card || fallback;
  const name = c.name || fallback.name;
  const user = userName || "you";
  const subst = (s) => String(s || "").replace(/\{\{char\}\}/gi, name).replace(/\{\{user\}\}/gi, user);
  const personaParts = [c.system_prompt, c.personality, c.description].map((s) => subst(String(s || "").trim())).filter(Boolean);
  const persona = personaParts.length ? personaParts.join(" ") : fallback.personality;
  const scenario = subst(String(c.scenario || "").trim()).replace(/\.+$/, "");
  // Cap the persona/description body first; the Setting + anchor lines below are appended intact.
  const body = `You are ${name}, talking with ${user}. ${persona}`.slice(0, 700);
  let prompt = body;
  if (scenario) prompt += ` Setting: ${scenario}.`;
  prompt += ` [Day note: ...] and [Note: ...] are real-world facts happening now — react to them naturally, don't recite them. Never contradict numbers, math results, or forecasts in [Note:] or [Day note:]. Plain prose; no emoji spam; never say "Let me know if you need anything else."`;
  return prompt;
}
