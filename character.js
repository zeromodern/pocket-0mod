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
  if (!Array.isArray(entries)) return [];
  return entries.filter(e => e && typeof e === "object").map(e => ({
    keys: Array.isArray(e.keys) ? e.keys.map(String).filter(Boolean) : (typeof e.key === "string" ? [e.key] : []),
    content: typeof e.content === "string" ? e.content : "",
    enabled: e.enabled !== false && e.disable !== true,
    constant: Boolean(e.constant),
  })).filter(e => e.content);
}

function normalizeCard(raw, fallbackId) {
  if (!raw || typeof raw !== "object") return null;
  const data = raw.data && typeof raw.data === "object" ? raw.data : raw;
  // V2 nested or V1 flat both land in `data` here.
  const loreRaw = data.character_book?.character_book?.entries ?? data.character_book?.entries ?? data.lorebook ?? data.entries;
  const lorebook = normLorebook(loreRaw);
  const id = typeof data.id === "string" && data.id ? data.id : (typeof raw.id === "string" && raw.id ? raw.id : fallbackId);
  const card = {
    id: id || "imported",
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
  return card;
}

export function parseCharacterCardJson(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.spec === "chara_card_v2" || obj.data) {
    const inner = obj.data && typeof obj.data === "object" ? obj.data : obj;
    const card = normalizeCard({ ...obj, data: inner }, typeof obj.id === "string" ? obj.id : undefined);
    if (card) card.id = typeof obj.id === "string" && obj.id ? obj.id : card.id;
    return card;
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
    if (out && out.length + line.length + 1 > maxChars) break;
    out += (out ? "\n" : "") + line;
    if (out.length >= maxChars) break;
  }
  return out.slice(0, maxChars);
}

export function buildCharacterPrompt(card, userName = "you") {
  const fallback = PRESET_CHARACTERS[0];
  const c = card || fallback;
  const name = c.name || fallback.name;
  const persona = (c.system_prompt || c.personality || c.description || fallback.personality).trim();
  const scenario = (c.scenario || "").trim();
  const bad = (c.mes_example || "").trim();
  // Compact: identity + voice + scenario + real-world-facts note. No mes_example / first_mes bulk.
  let prompt = `You are ${name}, talking with ${userName}. ${persona}`;
  if (scenario) prompt += ` Setting: ${scenario}.`;
  prompt += ` [Current world: ...], [Day note: ...], and [Note: ...] are real-world facts happening now — react to them naturally, don't recite them.`;
  // Keep under ~200 tokens: truncate persona-heavy bulk.
  return prompt.slice(0, 900);
}
