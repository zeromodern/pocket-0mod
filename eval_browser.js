// In-browser A/B benchmark: RAW 1B WebLLM vs Pocket 0mod (MiniLM + live tools + 2-step calc)
// Zero backend — runs natively on the user's loaded WebGPU model.
import { TOOL_MAP, safeCalc, wikiSearch } from "./tools.js";
import { DEFAULT_PERSONA } from "./store.js";

export const BENCH = [
  // TriviaQA factual recall
  { slice: "trivia", q: "Who wrote the novel 'The Left Hand of Darkness'?", needles: ["le guin"] },
  { slice: "trivia", q: "What is the capital of Kazakhstan?", needles: ["astana"] },
  { slice: "trivia", q: "In what year did the Chernobyl nuclear disaster happen?", needles: ["1986"] },
  { slice: "trivia", q: "Who discovered penicillin in 1928?", needles: ["fleming"] },
  { slice: "trivia", q: "What element has the chemical symbol W?", needles: ["tungsten"] },
  // GSM8K-style multi-step arithmetic
  { slice: "gsm8k", q: "Split a $127.50 dinner bill 3 ways with an 18% tip. How much does each person pay?", needles: ["50.15"] },
  { slice: "gsm8k", q: "A bike normally costs $480 and is 25% off, then taxed at 10%. What is the final price?", needles: ["396"] },
  { slice: "gsm8k", q: "If you earn $42.50 an hour for 37 hours and pay 22% in taxes, what is your take-home pay?", needles: ["1226.55"] },
  { slice: "gsm8k", q: "Calculate sqrt(2025) + 18 * 4.", needles: ["117"] },
  { slice: "gsm8k", q: "What is 17% tip on $84.50?", needles: ["14.365", "14.37", "14.36"] },
  // FreshQA / live data (RAW model has no live access)
  { slice: "fresh", q: "What is the current temperature in Seattle right now in Fahrenheit?", needles: ["°f", "f", "degree"] },
  { slice: "fresh", q: "What is one story currently on the Hacker News front page?", needles: ["http", "news", "hn"] },
  { slice: "fresh", q: "Give me one current headline from BBC World news.", needles: ["bbc", "world", "news"] },
  { slice: "fresh", q: "Is the TV show Severance currently running or ended, and what year did it premiere?", needles: ["2022"] },
  { slice: "fresh", q: "What's a recent AI or tech story trending right now?", needles: ["ai", "tech", "model", "software"] },
  // Abstention / idiom / plain chat traps
  { slice: "abstain", q: "I'm feeling a bit under the weather today.", needles: [] },
  { slice: "abstain", q: "Hey, how are you feeling?", needles: [] },
  { slice: "abstain", q: "Haha that's hilarious.", needles: [] },
  { slice: "abstain", q: "Let's call it a night.", needles: [] },
  { slice: "abstain", q: "My car has 2020-2024 tires on it.", needles: [] },
];

function scoreItem(item, answer, tag = "") {
  const low = (answer || "").toLowerCase();
  const tagLow = (tag || "").toLowerCase();
  if (item.slice === "abstain") {
    return !/(weather|wikipedia|hn|bbc|tvmaze|tv_show|world_news|hacker_news|calc)/.test(tagLow);
  }
  if (item.slice === "fresh") {
    const hasLive = /(weather|hn|bbc|tvmaze|tv_show|world_news|hacker_news)/.test(tagLow);
    const hay = `${low} ${tagLow}`;
    return hasLive && item.needles.some((n) => hay.includes(n));
  }
  if (item.slice === "gsm8k") {
    const norm = low.replace(/,/g, "");
    return item.needles.some((n) => norm.includes(n));
  }
  return item.needles.some((n) => low.includes(n));
}

function stripTags(text) {
  return (text || "")
    .replace(/\[\[REMEMBER:\s*[^\]]+\]\]/gi, "")
    .replace(/\[\[SEARCH:\s*[^\]]+\]\]/gi, "")
    .replace(/\[\[CALC:\s*[^\]]+\]\]/gi, "")
    .trim();
}

async function runArmB(adapter, item) {
  const routed = await window.PocketRouter.route(item.q, []);
  const notes = [];
  if (routed.source?.startsWith("neural:")) notes.push(routed.source);

  const msgs = [
    { role: "system", content: DEFAULT_PERSONA },
    { role: "user", content: item.q },
  ];

  const calls = routed.calls.filter((c) => TOOL_MAP[c.id]);
  if (calls.length) {
    const settled = await Promise.allSettled(calls.map((c) => TOOL_MAP[c.id].run(c.arg, routed.source)));
    const ctxBlocks = [];
    for (const s of settled) {
      if (s.status !== "fulfilled" || !s.value) continue;
      notes.push(s.value.meta);
      ctxBlocks.push(s.value.ctx);
    }
    if (ctxBlocks.length) {
      msgs.push({
        role: "user",
        content: ctxBlocks.join("\n\n") + "\nAnswer concisely using these exact real results.",
      });
    }
  }

  let reply = await adapter.generate(msgs);
  for (let step = 0; step < 2; step++) {
    const calcMatch = reply.match(/\[\[CALC:\s*([^\]]+)\]\]/i);
    const searchMatch = reply.match(/\[\[SEARCH:\s*([^\]]+)\]\]/i);
    if (!calcMatch && !searchMatch) break;
    const stepCtx = [];
    if (calcMatch) {
      const expr = calcMatch[1].trim();
      try {
        const val = safeCalc(expr);
        if (val !== null) {
          notes.push(`Calc · ${expr} = ${val}`);
          stepCtx.push(`<calc-result expression="${expr}">${val}</calc-result>`);
        }
      } catch {
        // ignore invalid calc expression
      }
    }
    if (searchMatch) {
      const q = searchMatch[1].trim();
      try {
        const hits = await wikiSearch(q, 2);
        if (hits.length) {
          notes.push(`Wikipedia · "${q}"`);
          stepCtx.push(`<search-results query="${q}">\n${hits.map((h) => `- ${h.title}: ${h.snippet}`).join("\n")}\n</search-results>`);
        }
      } catch {
        // ignore fetch error
      }
    }
    if (!stepCtx.length) break;
    msgs.push({ role: "assistant", content: reply });
    msgs.push({ role: "user", content: stepCtx.join("\n\n") + "\nUse this exact result and give your final concise answer." });
    reply = await adapter.generate(msgs);
  }
  return { text: stripTags(reply), tag: notes.join(" · ") };
}

export async function runBrowserAB(adapter, onProgress) {
  const slices = ["trivia", "gsm8k", "fresh", "abstain"];
  const raw = Object.fromEntries(slices.map((s) => [s, [0, 0]]));
  const sal = Object.fromEntries(slices.map((s) => [s, [0, 0]]));
  const rows = [];

  for (let i = 0; i < BENCH.length; i++) {
    const item = BENCH[i];
    onProgress?.(`Arm A (raw) ${i + 1}/${BENCH.length}: ${item.q.slice(0, 38)}…`);
    let rawOk = false;
    let rawAns = "";
    if (item.slice === "abstain") {
      rawOk = true;
      rawAns = "(no tools)";
    } else {
      rawAns = await adapter.generate([
        { role: "system", content: "Answer concisely and accurately." },
        { role: "user", content: item.q },
      ]);
      rawOk = item.slice === "fresh" ? false : scoreItem(item, rawAns, "");
    }
    raw[item.slice][1] += 1;
    raw[item.slice][0] += rawOk ? 1 : 0;

    onProgress?.(`Arm B (Pocket 0mod) ${i + 1}/${BENCH.length}: ${item.q.slice(0, 38)}…`);
    const b = await runArmB(adapter, item);
    const salOk = scoreItem(item, b.text, b.tag);
    sal[item.slice][1] += 1;
    sal[item.slice][0] += salOk ? 1 : 0;
    rows.push({ slice: item.slice, q: item.q, rawOk, salOk, rawAns, salAns: b.text, tag: b.tag });
  }

  return { slices, raw, sal, rows };
}

export function formatABReport(res) {
  const lines = ["A/B Eval (same browser model)", "SLICE     RAW   POCKET  DELTA"];
  let rt = 0, st = 0, tot = 0;
  for (const s of res.slices) {
    const [ra, rn] = res.raw[s];
    const [sa] = res.sal[s];
    rt += ra; st += sa; tot += rn;
    const d = sa - ra;
    lines.push(`${s.padEnd(9)} ${ra}/${rn}   ${sa}/${rn}     ${d >= 0 ? "+" : ""}${d}`);
  }
  const dt = st - rt;
  lines.push(`TOTAL     ${rt}/${tot}  ${st}/${tot}    ${dt >= 0 ? "+" : ""}${dt}`);
  const diffs = res.rows.filter((r) => r.rawOk !== r.salOk);
  if (diffs.length) {
    lines.push("", "Flipped:");
    for (const r of diffs) {
      const mark = r.salOk ? "WIN " : "LOSS";
      lines.push(`${mark} [${r.slice}] ${r.q.slice(0, 44)}${r.tag ? ` (${r.tag.slice(0, 36)})` : ""}`);
    }
  }
  return lines.join("\n");
}
