import { CONFIG } from "./config.js";
import { Store, tokenize } from "./store.js";

// -----------------------------------------------------------------------
// 3. Keyless Wikipedia Search (CORS *, works from static GH Pages)
// -----------------------------------------------------------------------
async function fetchJson(url, ms = CONFIG.fetchTimeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Strip ALL control tags ([[...]]) and <think> markers from untrusted web/RSS/API text
const sanitizeCtx = (s) => String(s || "")
  .replace(/\[\[[\s\S]*?\]\]/g, "")
  .replace(/<\/?think>/gi, "")
  .replace(/<\/?[a-z]+-[a-z-]+>/gi, "")
  .trim();

async function wikiSearch(query, limit = 3) {
  const url =
    "https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&origin=*" +
    `&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`;
  const data = await fetchJson(url);
  const hits = data?.query?.search || [];
  return hits.map((h) => ({
    title: h.title,
    snippet: sanitizeCtx(h.snippet.replace(/<[^>]+>/g, "")),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title.replace(/ /g, "_"))}`,
  }));
}

async function weatherByCoords(lat, lon, label = "Here") {
  const w = await fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=5&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto`);
  const cur = w?.current || {};
  const temp = Math.round(cur.temperature_2m);
  if (!Number.isFinite(temp)) return null;
  const cond = WMO[cur.weather_code] || "mild";
  const d = w?.daily || {};
  const days = (d.time || []).slice(0, 5).map((iso, i) => {
    const dt = new Date(iso + "T12:00:00");
    const day = dt.toLocaleDateString("en-US", { weekday: "short" });
    const hi = Math.round(d.temperature_2m_max?.[i]);
    const lo = Math.round(d.temperature_2m_min?.[i]);
    const rain = d.precipitation_probability_max?.[i];
    return `${day} ${hi}/${lo}°F${rain != null ? ` (${rain}% rain)` : ""}`;
  });
  const summary = `${label} now: ${temp}°F, ${cond}, wind ${Math.round(cur.wind_speed_10m || 0)} mph. Next 5 days: ${days.join(" | ")}`;
  return {
    title: `${label} ${temp}°F`,
    snippet: sanitizeCtx(summary),
    url: `https://open-meteo.com/`,
  };
}

async function weatherLookup(city) {
  if (city === "__GPS__") {
    const c = await Store.getCoords();
    if (!c) return null;
    return weatherByCoords(c.lat, c.lon, "Nearby");
  }
  const geo = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city)}`);
  const hit = geo?.results?.[0];
  if (!hit) return null;
  const place = [hit.name, hit.admin1, hit.country_code].filter(Boolean).join(", ");
  const w = await weatherByCoords(hit.latitude, hit.longitude, hit.name);
  return w ? { ...w, snippet: w.snippet.replace(`${hit.name}:`, `${place}:`) } : null;
}

async function hnSearch(query, limit = 3) {
  const url = query
    ? `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=${limit}&query=${encodeURIComponent(query)}`
    : `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${limit}`;
  const data = await fetchJson(url);
  return (data?.hits || []).slice(0, limit).map((h) => ({
    title: h.title || "HN story",
    snippet: sanitizeCtx(`${h.title || ""} (${h.points ?? 0} pts, ${h.num_comments ?? 0} comments)`),
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
  }));
}

async function worldNewsSearch(limit = 4) {
  const feed = "https://feeds.bbci.co.uk/news/world/rss.xml";
  const data = await fetchJson(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(feed)}`);
  return (data?.items || []).slice(0, limit).map((item) => ({
    title: sanitizeCtx(item.title || "Headline"),
    snippet: sanitizeCtx(`${item.title || ""} — ${(item.description || "").replace(/<[^>]+>/g, "").slice(0, 140)}`),
    url: item.link || "https://www.bbc.com/news/world",
  }));
}

async function tvSearch(query, limit = 3) {
  const data = await fetchJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(query)}`);
  return (data || []).slice(0, limit).map((item) => {
    const s = item.show || {};
    const desc = (s.summary || "").replace(/<[^>]+>/g, "").slice(0, 180);
    const year = (s.premiered || "").slice(0, 4);
    const rating = s.rating?.average ? `${s.rating.average}/10` : "";
    const genres = (s.genres || []).join(", ");
    const meta = [year, s.status, rating, genres].filter(Boolean).join(" · ");
    return {
      title: s.name || "Show",
      snippet: sanitizeCtx(`${s.name}${meta ? ` (${meta})` : ""}: ${desc}`),
      url: s.url || `https://www.tvmaze.com/`,
    };
  });
}

// -----------------------------------------------------------------------
// 3b. Subtle ambient context: local time, elapsed gap, optional Open-Meteo weather
// -----------------------------------------------------------------------
let weatherCache = { city: "", text: "", ts: 0 };
function resetWeatherCache() { weatherCache = { city: "", text: "", ts: 0 }; }
const WMO = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast",
  45: "foggy", 48: "foggy", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 71: "light snow", 73: "snow",
  75: "heavy snow", 80: "rain showers", 81: "rain showers", 95: "thunderstorms",
};

async function getWeatherLine() {
  const coords = await Store.getCoords();
  const city = await Store.getCity();
  const cacheKey = coords && typeof coords.lat === "number" ? `gps:${coords.lat.toFixed(2)},${coords.lon.toFixed(2)}` : city;
  if (!cacheKey) return "";
  if (weatherCache.city === cacheKey && Date.now() - weatherCache.ts < CONFIG.weatherCacheMs) {
    return weatherCache.text;
  }
  try {
    const w = coords && typeof coords.lat === "number" ? await weatherByCoords(coords.lat, coords.lon, "Nearby") : await weatherLookup(city);
    const text = w ? w.snippet : "";
    weatherCache = { city: cacheKey, text, ts: Date.now() };
    return text;
  } catch {
    return "";
  }
}

function formatGap(prevTs) {
  if (!prevTs) return "just woke up";
  const mins = Math.round((Date.now() - prevTs) / 60000);
  if (mins < 5) return "just now";
  if (mins < 60) return `${mins} minutes since last message`;
  const hrs = Math.round(mins / 60);
  if (hrs < 36) return `${hrs} hour${hrs === 1 ? "" : "s"} since last message`;
  const days = Math.round(hrs / 24);
  return `${days} days since last message`;
}

async function buildNowBlock(lastTs) {
  const nowStr = new Date().toLocaleString(undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
  const gap = formatGap(lastTs);
  return `\n\n[Current time: ${nowStr}. ${gap}.]`;
}


// -----------------------------------------------------------------------
// 3c. Pocket Router (System 1 reflex mirroring remote reflex)
//     Optional LAN clef-flash endpoint + instant local heuristic fallback.
// -----------------------------------------------------------------------
function extractLookupQuery(userText, allMsgs) {
  const cleaned = userText
    .replace(/^(ok|hey|can you|please|go|just)\s+/i, "")
    .replace(/\b(look\s+up|look\s+about|search|for|google|wikipedia|wiki|check\s+online|who\s+(?:is|was|are|were|wrote|discovered|invented|built|made|directed|founded|won|created)|in\s+what\s+year|what\s+(?:is|was|are|were|element|country|city|year|capital)|where\s+(?:is|was|are)|when\s+(?:did|was)|which|did|does|happen|the|a|an|famous|one|about|has|have)\b/gi, " ")
    .replace(/[^\w\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length >= 2) return cleaned;
  const prevUser = allMsgs.slice(0, -1).reverse().find((m) => m.role === "user")?.content || "";
  return prevUser.replace(/[^\w\s-]/g, " ").trim().slice(0, 60);
}

function extractReminder(userText) {
  const m = userText.match(/\bremind\s+me\s+in\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s+(?:to\s+)?(.+)/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const u = m[2].toLowerCase();
  const mult = u.startsWith("h") ? 3600000 : u.startsWith("m") ? 60000 : 1000;
  const text = m[3].replace(/[.!?]+$/, "").trim();
  if (!n || !text) return null;
  return { text, dueAt: Date.now() + n * mult, label: `${n}${u[0]}` };
}

function extractDurableFact(userText) {
  const m = userText.match(/\b(?:my name is|i'?m called|call me|i live in|i work (?:as|at|in)|my favorite \w+ is|remember(?: that)?)\s+([^.!?;\n,]{2,60})/i);
  if (m) return m[0].replace(/^remember(?: that)?\s+/i, "").trim();
  const city = userText.match(/\bi'?m (?:just )?in ([A-Z][a-zA-Z.'-]+(?:\s+[A-Z][a-zA-Z.'-]+)?)\b/);
  if (city && !/^(The|My|Hurry|Trouble|Bed|Pain|Class|Work|Line|Love|Here)$/.test(city[1])) {
    return `User is in ${city[1].trim()}`;
  }
  return "";
}

// Safe pure-JS arithmetic parser (no eval / no Function — zero arbitrary JS execution)
function safeCalc(expr) {
  const src = String(expr || "")
    .replace(/\$/g, "")
    .replace(/(\d+(?:\.\d+)?)\s*%\s*(?:of|tip\s+on)\s*(\d+(?:\.\d+)?)/gi, "(($1/100)*$2)")
    .replace(/(\d+(?:\.\d+)?)\s*%/g, "($1/100)")
    .replace(/×/g, "*").replace(/÷/g, "/").replace(/\^/g, "**")
    .replace(/\bpi\b/gi, String(Math.PI)).replace(/\be\b/g, String(Math.E));
  const tokens = src.match(/\d+(?:\.\d+)?|[a-zA-Z_]+|\*\*|[()+\-*/.,]/g);
  if (!tokens || !tokens.length) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const FNS = {
    sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log10, ln: Math.log,
    min: Math.min, max: Math.max, pow: Math.pow,
  };
  function parseExpr() {
    let left = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const op = next();
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function parseTerm() {
    let left = parsePow();
    while (peek() === "*" || peek() === "/") {
      const op = next();
      const right = parsePow();
      left = op === "*" ? left * right : left / right;
    }
    return left;
  }
  function parsePow() {
    let base = parseUnary();
    if (peek() === "**") {
      next();
      return Math.pow(base, parsePow());
    }
    return base;
  }
  function parseUnary() {
    if (peek() === "-") { next(); return -parseUnary(); }
    if (peek() === "+") { next(); return parseUnary(); }
    return parsePrimary();
  }
  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error("Unexpected end");
    if (t === "(") {
      next();
      const v = parseExpr();
      if (next() !== ")") throw new Error("Missing )");
      return v;
    }
    if (/^\d/.test(t)) return parseFloat(next());
    const fn = FNS[t.toLowerCase()];
    if (fn) {
      next();
      if (next() !== "(") throw new Error("Expected (");
      const args = [parseExpr()];
      while (peek() === ",") { next(); args.push(parseExpr()); }
      if (next() !== ")") throw new Error("Missing )");
      return fn(...args);
    }
    throw new Error(`Unsupported token: ${t}`);
  }
  const val = parseExpr();
  if (pos !== tokens.length || !Number.isFinite(val)) return null;
  return Number.isInteger(val) ? String(val) : Number(val.toPrecision(10)).toString();
}

function extractMathExpr(userText) {
  const tip = userText.match(/(\d+(?:\.\d+)?)\s*%\s*(?:tip\s+)?(?:on|of)\s*\$?\s*(\d+(?:\.\d+)?)/i);
  if (tip) return `${tip[1]}% of ${tip[2]}`;
  // Skip bare year/date/phone ranges like 2020-2024 or 555-1234 unless explicit math verb
  const hasMathVerb = /^(what(?:'s| is)?|calculate|compute|solve|eval(?:uate)?|math:?)\s+/i.test(userText);
  if (!hasMathVerb && /^\D*\d{3,4}-\d{2,4}(?:-\d{2,4})?\D*$/.test(userText)) return "";
  const cleaned = userText
    .replace(/^(what(?:'s| is)?|calculate|compute|solve|eval(?:uate)?|math:?)\s+/i, "")
    .replace(/[?=]/g, " ")
    .replace(/\bplus\b/gi, "+").replace(/\bminus\b/gi, "-")
    .replace(/\btimes\b|\bmultiplied by\b/gi, "*").replace(/\bdivided by\b/gi, "/")
    .trim();
  if (/\d/.test(cleaned) && /[+\-*/^%]|sqrt|sin|cos|tan|log|ln|pow|abs|round/i.test(cleaned)) {
    const m = cleaned.match(/[\d$.,+\-*/^%() \t]+|(?:sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln|min|max|pow)\([^)]+\)/gi);
    const expr = cleaned.replace(/\b[a-z]{3,}\b(?!\s*\()/gi, (w) => (w.toLowerCase() === "pi" ? w : "")).trim();
    if (/\d/.test(expr) && /[+\-*/^%]|sqrt|sin|cos|tan|log|ln|pow|abs|round/i.test(expr)) {
      return expr.replace(/\s+/g, " ");
    }
    if (m) return m.join("").trim();
  }
  return "";
}

function extractWeatherCity(userText) {
  if (/\bunder\s+the\s+weather\b/i.test(userText)) return "";
  const m = userText.match(/\b(?:weather|temperature|temp|forecast)\s+(?:in|for|at)\s+([A-Za-z][A-Za-z\s.'-]{1,40}?)(?:[?.!,]|$|\s+today|\s+tomorrow|\s+right now|\s+in\s+(?:fahrenheit|celsius|f|c)\b|\s+and\b|\s+or\b|\s+also\b)/i);
  if (m) return m[1].trim();
  const m2 = userText.match(/\b(?:in|for|at)\s+([A-Z][a-zA-Z.'-]+(?:\s+[A-Z][a-zA-Z.'-]+)?)(?:[?.!,]|$|\s+today|\s+tomorrow|\s+right now|\s+in\s+(?:fahrenheit|celsius|f|c)\b|\s+and\b|\s+or\b|\s+also\b)/);
  if (m2 && !/^(Fahrenheit|Celsius|English|America|Europe|Asia|Hacker|World|News)$/i.test(m2[1])) return m2[1].trim();
  if (/\b(weather|forecast|temperature|how hot|how cold|raining)\b/i.test(userText)) return "__DEFAULT__";
  return "";
}

function extractHNQuery(userText) {
  if (!/\b(hacker\s*news|hn\b|tech\s+news|ai\s+news|trending\s+in\s+tech|what'?s\s+trending|in\s+tech)\b/i.test(userText)) return null;
  const m = userText.match(/\b(?:about|on|for)\s+([A-Za-z0-9\s.-]{2,40}?)(?:[?.!,]|$)/i);
  const q = m ? m[1].trim() : "";
  if (!q || /^(?:in\s+|on\s+|about\s+|going\s+)?(?:hacker\s*news|hn|tech|tech\s*news|ai\s*news|the\s+news)$/i.test(q) || /^in\s+/i.test(q)) return "";
  return q;
}

function extractWorldNews(userText) {
  return /\b(world\s+news|in\s+the\s+news|latest\s+news|breaking\s+news|headlines|current\s+events|what'?s\s+happening\s+in\s+the\s+world)\b/i.test(userText);
}

function extractTVQuery(userText) {
  if (/\b(favorite|best|popular|trending|good|new)\s+(tv\s+)?show(s)?\b/i.test(userText)) {
    const m = userText.match(/\b(?:called|like|about)\s+([A-Za-z0-9\s:'&-]{2,35})/i);
    return m ? m[1].trim() : "";
  }
  const m = userText.match(/\b(?:tv\s+show|show|series|watching|watch|episode|tvmaze|recommend.*show)\s+(?:called\s+|about\s+|on\s+)?["']?([A-Za-z0-9\s:'&-]{2,45}?)["']?(?:[?.!,]|$|\s+good|\s+worth|\s+about)/i);
  if (m) {
    const q = m[1].replace(/^(a|an|the|any|some|that|this)\s+/i, "").trim();
    if (q.length >= 2 && !/^(to|it|me|you|now|later|yet|ever|is|are|was)$/i.test(q)) return q;
  }
  return "";
}


// -----------------------------------------------------------------------
// 3c. Declarative TOOLS registry + PocketRouter (System 1 decision engine)
//     Add a new source by appending ONE object to TOOLS.
//     PocketRouter, MiniLM prototypes, and Promise.allSettled all read it.
// -----------------------------------------------------------------------
function isPrivateHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    h === "0.0.0.0" ||
    h === "::1"
  );
}

async function fetchPageExcerpt(url, maxChars = 1200) {
  if (!/^https?:\/\//i.test(url || "")) return null;
  try {
    const u = new URL(url);
    if (isPrivateHost(u.hostname)) return null;
  } catch {
    return null;
  }
  const res = await fetch(`https://r.jina.ai/${url}`, {
    signal: AbortSignal.timeout(Math.max(6000, CONFIG.fetchTimeoutMs)),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = await res.text();
  const clean = raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^(?:Title|URL Source|Published Time|Markdown Content):.*$/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return null;
  return sanitizeCtx(clean.slice(0, maxChars));
}

function extractUrl(userText, allMsgs) {
  const explicit = (userText || "").match(/https?:\/\/[^\s<>)"']+/i);
  if (explicit) return explicit[0].replace(/[.,!?;:]+$/, "");
  if (/\b(tell me more|what'?s up with that|read (?:it|that|the article|this)|summarize (?:it|that|this)|what(?:'s| is) (?:in|on) (?:the |that )?(?:article|link|page|story)|what(?:'s| is) the (?:article|link|source)|link to it|where(?:'s| is) (?:the |that )?(?:link|article|source)|more detail|open (?:it|that))\b/i.test(userText || "")) {
    const prev = [...(allMsgs || [])].slice(0, -1).reverse().find((m) => m.role === "assistant" && Array.isArray(m.sources) && m.sources.length);
    return prev?.sources?.[0]?.url || null;
  }
  return null;
}

const TOOLS = [
  {
    id: "math",
    label: "the math",
    title: "Calculator",
    desc: "Exact arithmetic & percentages",
    prototypes: [
      "calculate this math equation or percentage",
      "how much is a tip on a bill",
      "solve an arithmetic expression with numbers",
      "what is the square root or power of a number",
    ],
    match: (t) => extractMathExpr(t) || null,
    neuralQuery: () => null,
    async run(expr) {
      let val = null;
      try { val = safeCalc(expr); } catch { return null; }
      if (val === null) return null;
      return {
        meta: `Calc · ${expr} = ${val}`,
        sources: [],
        ctx: `Exact math result for ${expr}: ${val}`,
      };
    },
  },
  {
    id: "weather",
    label: "the weather",
    title: "Weather",
    desc: "Open-Meteo 5-day forecast",
    prototypes: [
      "what is the weather forecast today",
      "what is the current temperature in degrees right now",
      "should I bring an umbrella or jacket outside",
      "is it going to rain or snow later",
      "how hot or cold is it outside right now",
    ],
    match: (t) => extractWeatherCity(t) || null,
    neuralQuery: (t) => extractWeatherCity(t) || "__DEFAULT__",
    async run(city) {
      const coords = await Store.getCoords();
      const target = city === "__DEFAULT__"
        ? (coords && typeof coords.lat === "number" ? "__GPS__" : await Store.getCity())
        : city;
      if (!target) return null;
      const w = await weatherLookup(target);
      if (!w) return null;
      return {
        meta: target === "__GPS__" ? "Weather · Nearby" : `Weather · ${target}`,
        sources: [{ title: w.title, url: w.url }],
        ctx: `Live weather forecast:\n${w.snippet}`,
      };
    },
  },
  {
    id: "hacker_news",
    label: "Hacker News",
    title: "Hacker News",
    desc: "Trending tech & AI stories",
    prototypes: [
      "anything interesting or wild happening in tech news today",
      "what is trending on hacker news right now",
      "latest AI software startup news stories",
      "what are developers talking about today",
    ],
    match: (t) => extractHNQuery(t),
    neuralQuery: (t) => extractHNQuery(t) || "",
    async run(q) {
      const hits = await hnSearch(q, 3);
      if (!hits.length) return null;
      return {
        meta: `HN${q ? ` · "${q}"` : ""}`,
        sources: hits.map((h) => ({ title: h.title.slice(0, 48), url: h.url })),
        ctx: `Top Hacker News stories right now (clickable links appear automatically below your reply — do not write URLs):\n${hits.map((h) => `- ${sanitizeCtx(h.title)}`).join("\n")}`,
      };
    },
  },
  {
    id: "world_news",
    label: "BBC News",
    title: "World News",
    desc: "BBC World headlines",
    prototypes: [
      "what is going on in the world news today",
      "give me the latest headlines and breaking news",
      "anything crazy happening globally right now",
      "catch me up on current events",
    ],
    match: (t) => (extractWorldNews(t) ? true : null),
    neuralQuery: () => true,
    async run() {
      const hits = await worldNewsSearch(4);
      if (!hits.length) return null;
      return {
        meta: "BBC World",
        sources: hits.map((h) => ({ title: h.title.slice(0, 48), url: h.url })),
        ctx: `Latest BBC World headlines (clickable links appear automatically below your reply — do not write URLs):\n${hits.map((h) => `- ${h.snippet.slice(0, 140)}`).join("\n")}`,
      };
    },
  },
  {
    id: "tv_show",
    label: "TV shows",
    title: "TV Shows",
    desc: "TVMaze series lookup",
    prototypes: [
      "have you seen a good TV show or series lately",
      "I am binge watching a great drama or sci-fi show",
      "tell me about a television series and its episodes",
      "recommend a TV show worth watching",
    ],
    match: (t) => extractTVQuery(t) || null,
    neuralQuery: (t) => {
      const direct = extractTVQuery(t);
      if (direct) return direct;
      // Only fall back to TVMaze search when the prompt contains a real title-like noun,
      // never on conversational follow-ups ("What show?", "What episode?", "That's a different show?")
      const stop = /^(what|whats|which|who|how|was|were|did|didn|does|been|bingeing|watching|great|good|bad|show|shows|series|lately|seen|watch|recommend|drama|comedy|episode|episodes|season|finale|different|another|same|other|netflix|hulu|apple|max|prime|movie|film|that|this|they|them|their|really|pretty|actually|about|just|but|you|your|have|with|from|into|like|love|hate|best|favorite|new|old|tell|more|link|article|news|tech|going|crazy|yes|yeah|nah|nope)$/;
      const kw = tokenize(t).filter((w) => w.length >= 3 && !stop.test(w));
      if (!kw.length) return null;
      // Require at least one capitalized word (likely a show title) when extractTVQuery didn't match
      const hasProper = /\b[A-Z][a-zA-Z0-9'-]{2,}\b/.test(t.replace(/^\s*[A-Z][a-z]+/, ""));
      return hasProper ? kw.slice(0, 3).join(" ") : null;
    },
    async run(q) {
      const hits = await tvSearch(q, 3);
      if (!hits.length) return null;
      return {
        meta: `TVMaze · "${q}"`,
        sources: hits.map((h) => ({ title: h.title, url: h.url })),
        ctx: `TV shows matching "${q}":\n${hits.map((h) => `- ${h.snippet.slice(0, 160)}`).join("\n")}`,
      };
    },
  },
  {
    id: "link_reader",
    label: "that link",
    title: "Link Reader",
    desc: "Reads any URL or recent source via Jina",
    prototypes: [
      "read this link or webpage and summarize it",
      "tell me more about that article or story",
      "what does the page at this URL say",
      "open that link and give me the details",
    ],
    match: (t, msgs) => extractUrl(t, msgs),
    neuralQuery: (t, msgs) => extractUrl(t, msgs),
    async run(url) {
      const text = await fetchPageExcerpt(url, 1200);
      if (!text) return null;
      let host = "link";
      try { host = new URL(url).hostname.replace(/^www\./, ""); } catch {}
      return {
        meta: `Read · ${host}`,
        sources: [{ title: host, url }],
        ctx: `Excerpt from ${host}:\n${text}`,
      };
    },
  },
  {
    id: "device_info",
    label: "device status",
    title: "Device Status",
    desc: "Battery, network, screen, timezone",
    prototypes: [
      "what is my battery level or is my phone charging",
      "am I online on wifi or cellular data",
      "what time zone or device info am I on",
      "check my connection speed and battery status",
    ],
    match: (t) => (/\b(battery|charging|wifi|wi-fi|cellular|connection|device\s+(?:info|status)|time\s*zone|offline|online)\b/i.test(t) ? true : null),
    neuralQuery: () => true,
    async run() {
      const parts = [];
      try {
        if (typeof navigator.getBattery === "function") {
          const b = await navigator.getBattery();
          parts.push(`Battery: ${Math.round(b.level * 100)}% (${b.charging ? "charging" : "not charging"})`);
        }
      } catch {}
      try {
        const c = navigator.connection;
        if (c?.effectiveType) parts.push(`Network: ${c.effectiveType}${c.saveData ? " (data saver)" : ""}`);
      } catch {}
      parts.push(`Online: ${navigator.onLine === false ? "no" : "yes"}`);
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz) parts.push(`Timezone: ${tz}`);
      } catch {}
      parts.push(`Screen: ${window.innerWidth}x${window.innerHeight}`);
      return {
        meta: "Device Status",
        sources: [],
        ctx: `Current device status: ${parts.join(" · ")}`,
      };
    },
  },
  {
    id: "wiki_search",
    label: "Wikipedia",
    title: "Wikipedia",
    desc: "Factual encyclopedic lookup",
    requiresSearchToggle: true,
    prototypes: [
      "who wrote this book or novel",
      "who discovered or invented this scientific thing",
      "what is the capital city or chemical element",
      "in what year did this historical event happen",
    ],
    match: (t, msgs) =>
      !extractMathExpr(t) &&
      !extractWeatherCity(t) &&
      extractHNQuery(t) === null &&
      !extractWorldNews(t) &&
      !extractTVQuery(t) &&
      /\b(look\s+up|search|wikipedia|wiki|who\s+(?:is|was|wrote|discovered|invented|built|directed|founded|won|created)|what\s+(?:is|was|element|capital|year|country|city)|in\s+what\s+year|when\s+(?:did|was)|where\s+(?:is|was)|which\s+\w+\s+(?:is|was|has|won))\b/i.test(t)
        ? extractLookupQuery(t, msgs) || null
        : null,
    neuralQuery: (t, msgs) => {
      const q = extractLookupQuery(t, msgs);
      if (q) return q;
      const kw = tokenize(t);
      return kw.length ? kw.slice(0, 4).join(" ") : null;
    },
    async run(q, source) {
      const hits = await wikiSearch(q, 3);
      if (!hits.length) return null;
      return {
        meta: `${source === "reflex" ? "Reflex · " : ""}Wikipedia · "${q}"`,
        sources: hits.map((h) => ({ title: h.title, url: h.url })),
        ctx: `Lookup results for "${q}":\n${hits.map((h) => `- ${sanitizeCtx(h.title)}: ${h.snippet.slice(0, 150)}`).join("\n")}`,
      };
    },
  },
];
const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
window.PocketTools = TOOLS;


// Dynamically build the Turn 0 tool/grounding/runtime block from enabled TOOLS (kept separate from user persona).
function buildToolBlock(isEnabledFn, modelName = "") {
  const active = TOOLS.filter((t) => (isEnabledFn ? isEnabledFn(t.id) : true));
  const lines = [];
  if (modelName) {
    lines.push(`Runtime: running locally in the browser on ${modelName} (no cloud account; no access to contacts, files, or camera; memories and reminders stay on-device).`);
  }
  if (active.length) {
    lines.push(`Active tools (handled automatically before you reply): ${active.map((t) => `${t.title || t.label}${t.desc ? ` (${t.desc})` : ""}`).join(", ")}.`);
  }
  lines.push(
    "Answer the user's latest message directly using only real facts given in the conversation.",
    "Clickable source links appear automatically below your reply when tools run — do not write URLs or claim there is no article or link.",
    "If you only saw a headline or short summary, say so honestly instead of inventing extra names, quotes, or details."
  );
  if (CONFIG.enableToolTags && (!isEnabledFn || isEnabledFn("math") || isEnabledFn("wiki_search"))) {
    const tags = [];
    if (!isEnabledFn || isEnabledFn("math")) tags.push("[[CALC: expression]] for exact math");
    if (!isEnabledFn || isEnabledFn("wiki_search")) tags.push("[[SEARCH: query]] for a factual lookup");
    if (tags.length) lines.push(`Optional multi-step tools: emit ${tags.join(" or ")} on its own line.`);
  }
  return "\n\n" + lines.join("\n");
}

function compactToolNote(ctx) {
  const raw = String(ctx || "");
  if (/^Exact math result for/i.test(raw) || /^Current device status:/i.test(raw)) {
    return sanitizeCtx(raw).slice(0, 600);
  }
  if (/^Excerpt from /i.test(raw)) {
    const body = raw.replace(/^Excerpt from [^\n]*\n?/i, "").trim();
    return sanitizeCtx(body).slice(0, 600);
  }
  if (/^(Lookup results|Top Hacker News|Latest BBC World|TV shows matching)/i.test(raw)) {
    const items = raw.split("\n").map(s => s.trim()).filter(s => /^[-•*]\s+/.test(s)).slice(0, 3);
    if (items.length) return items.join("\n").slice(0, 420);
  }
  if (/^Live weather forecast/i.test(raw)) {
    const body = raw.replace(/^Live weather forecast:?\s*/i, "").trim();
    return sanitizeCtx(body).slice(0, 420);
  }
  const line = sanitizeCtx(raw).split("\n").map(s => s.trim()).find(Boolean) || "";
  return line.slice(0, 220);
}
export { TOOLS, TOOL_MAP, buildNowBlock, buildToolBlock, getWeatherLine, weatherLookup, wikiSearch, safeCalc, extractDurableFact, extractReminder, resetWeatherCache, worldNewsSearch, compactToolNote, sanitizeCtx };
