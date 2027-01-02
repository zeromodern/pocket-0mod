import { CONFIG, CHAT_PROTOTYPES } from "./config.js";
import { Store, tx } from "./store.js";
import { TOOLS, TOOL_MAP, extractDurableFact, extractReminder } from "./tools.js";

const MODELS = [
  {
    id: "Qwen3.5-0.8B-q4f16_1-MLC",
    name: "Qwen 3.5 0.8B",
    desc: "best phone default, fastest",
    size: "~426 MB",
    thinking: true,
    default: true,
  },
  {
    id: "Qwen3-1.7B-q4f16_1-MLC",
    name: "Qwen 3 1.7B",
    desc: "best overall quality, laptop",
    size: "~1.0 GB",
    thinking: true,
  },
  {
    id: "LFM2.5-1.2B-Instruct-q4f16_1-MLC",
    name: "LFM 2.5 1.2B",
    desc: "non-thinking, edge instruct",
    size: "~750 MB",
    thinking: false,
  },
  {
    id: "gemma-4-E2B-it-q4f16_1-MLC",
    name: "Gemma 4 E2B",
    desc: "non-thinking, flagship/laptop",
    size: "~1.2 GB",
    thinking: false,
  },
];
const MODEL_MAP = Object.fromEntries(MODELS.map((m) => [m.id, m]));

const neuralRouter = {
  pipe: null,
  protoVecs: null,
  ortSess: null,
  tokenizer: null,
  labels: null,
  mode: "cosine",
  loading: false,
  ready: false,
  async load() {
    if (this.ready || this.loading) return;
    const enabled = (await tx("meta", "readonly", (s) => s.get("neural_router"))) !== false;
    if (!enabled) {
      document.getElementById("routerStatus").textContent = "Basic mode";
      return;
    }
    this.loading = true;
    document.getElementById("routerStatus").textContent = "Warming up…";
    try {
      const { pipeline, AutoTokenizer } = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.0");
      // 1) Try distilled clef-flash INT8 ONNX dual-head router first (23 MB, ~2ms WASM, tool + has_fact heads)
      try {
        const [labelsRes, ortMod, tok] = await Promise.all([
          fetch("./router/labels.json"),
          import("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.mjs"),
          AutoTokenizer.from_pretrained(CONFIG.routerModelId),
        ]);
        if (labelsRes.ok && ortMod?.InferenceSession && tok) {
          const meta = await labelsRes.json();
          const sess = await ortMod.InferenceSession.create("./router/router_int8.onnx", {
            executionProviders: ["wasm"],
          });
          const stillOn = (await tx("meta", "readonly", (s) => s.get("neural_router"))) !== false;
          if (!stillOn) {
            document.getElementById("routerStatus").textContent = "Basic mode";
            return;
          }
          this.ortSess = sess;
          this.ort = ortMod;
          this.tokenizer = tok;
          this.labels = meta.tools;
          this.mode = "distilled";
          this.ready = true;
          document.getElementById("routerStatus").textContent = "Ready (clef-int8)";
          document.getElementById("routerStatus").className = "badge ok";
          return;
        }
      } catch (e) {
        console.warn("Distilled router unavailable, falling back to cosine:", e);
      }

      // 2) Fallback: MiniLM cosine prototype router
      this.pipe = await pipeline("feature-extraction", CONFIG.routerModelId, {
        dtype: "q8",
        device: "wasm",
      });
      this.protoVecs = {};
      const banks = [...TOOLS.map((t) => [t.id, t.prototypes]), ["chat", CHAT_PROTOTYPES]];
      for (const [intent, examples] of banks) {
        const vecs = [];
        for (const ex of examples) {
          const out = await this.pipe(ex, { pooling: "mean", normalize: true });
          vecs.push(Array.from(out.data));
        }
        this.protoVecs[intent] = vecs;
      }
      const stillOn = (await tx("meta", "readonly", (s) => s.get("neural_router"))) !== false;
      if (!stillOn) {
        document.getElementById("routerStatus").textContent = "Basic mode";
        return;
      }
      this.mode = "cosine";
      this.ready = true;
      document.getElementById("routerStatus").textContent = "Ready";
      document.getElementById("routerStatus").className = "badge ok";
    } catch {
      document.getElementById("routerStatus").textContent = "Basic mode";
    } finally {
      this.loading = false;
    }
  },
  async classify(text) {
    if (!this.ready) return null;
    if (this.mode === "distilled" && this.ortSess && this.tokenizer && this.labels) {
      const enc = await this.tokenizer(text, { truncation: true, padding: false, max_length: 64 });
      const idsData = enc.input_ids.data;
      const maskData = enc.attention_mask.data;
      const seq = idsData.length;
      const idsBig = BigInt64Array.from(Array.from(idsData, (v) => BigInt(v)));
      const maskBig = BigInt64Array.from(Array.from(maskData, (v) => BigInt(v)));
      const feeds = {
        input_ids: new this.ort.Tensor("int64", idsBig, [1, seq]),
        attention_mask: new this.ort.Tensor("int64", maskBig, [1, seq]),
      };
      const out = await this.ortSess.run(feeds);
      const logits = Array.from(out.tool_logits.data);
      const factLogit = Number(out.fact_logit.data[0]);
      const hasFact = 1 / (1 + Math.exp(-factLogit));
      const maxL = Math.max(...logits);
      const exps = logits.map((v) => Math.exp(v - maxL));
      const sumE = exps.reduce((a, b) => a + b, 0);
      const probs = exps.map((v) => v / sumE);
      const chatIdx = this.labels.indexOf("chat");
      const chatScore = chatIdx >= 0 ? probs[chatIdx] : 0;
      const scores = this.labels
        .map((intent, i) => ({ intent, score: probs[i], margin: probs[i] - chatScore }))
        .filter((s) => s.intent !== "chat")
        .sort((a, b) => b.score - a.score);
      // Multi-label overlay: keep top-k qualifying tools (fixes single-label regression)
      // Preserve true math/reminder intent from classify() so benchmarks & callers see it accurately
      const selected = scores
        .filter((s) => s.score >= 0.25 && s.score > chatScore)
        .slice(0, 3);
      if (!selected.length) {
        return { intent: "chat", score: chatScore, chatScore, margin: scores[0]?.margin ?? 0, hasFact, selected: [], scores };
      }
      return { ...selected[0], chatScore, hasFact, selected, scores };
    }
    if (!this.pipe) return null;
    const out = await this.pipe(text, { pooling: "mean", normalize: true });
    const q = Array.from(out.data);
    let chatScore = -1;
    const raw = [];
    for (const [intent, vecs] of Object.entries(this.protoVecs)) {
      let maxSim = -1;
      for (const v of vecs) {
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * v[i];
        if (dot > maxSim) maxSim = dot;
      }
      if (intent === "chat") chatScore = maxSim;
      else raw.push({ intent, score: maxSim });
    }
    const scores = raw
      .map((s) => ({ ...s, margin: s.score - chatScore }))
      .sort((a, b) => b.score - a.score);
    const best = scores[0] || { intent: "chat", score: chatScore, margin: 0 };
    const hits = scores.filter(
      (s) => s.intent !== "math" && s.score >= CONFIG.toolMinScore && s.margin >= CONFIG.toolMinMargin
    );
    // Avoid spurious wiki overlay when a dedicated live tool already matched unless wiki is clearly stronger
    const hasLive = hits.some((h) => h.intent !== "wiki_search");
    const selected = hasLive ? hits.filter((h) => h.intent !== "wiki_search") : hits;
    if (!selected.length) {
      return { intent: "chat", score: chatScore, chatScore, margin: best.margin, hasFact: 0, selected: [], scores };
    }
    return { ...selected[0], chatScore, hasFact: 0, selected, scores };
  },
  async similarity(a, b) {
    if (!a || !b) return 1;
    if (!this.ready || !this.pipe) {
      // No embedding pipe (distilled ONNX mode): never fabricate a topic-shift
      // signal from word overlap. Returning 1 means "on topic" / no pruning.
      return 1;
    }
    const [va, vb] = await Promise.all([
      this.pipe(a, { pooling: "mean", normalize: true }),
      this.pipe(b, { pooling: "mean", normalize: true }),
    ]);
    let dot = 0;
    for (let i = 0; i < va.data.length; i++) dot += va.data[i] * vb.data[i];
    return dot;
  },
};
window.PocketNeuralRouter = neuralRouter;

window.PocketRouter = {
  async route(userText, allMsgs) {
    const result = {
      calls: [],
      fact: extractDurableFact(userText),
      hasFact: 0,
      reminder: extractReminder(userText),
      source: "neural",
    };

    // 1. Optional remote remote reflex / clef-flash endpoint (if configured)
    const reflexUrl = await Store.getReflexUrl();
    if (reflexUrl) {
      try {
        const r = await fetch(reflexUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: userText }),
          signal: AbortSignal.timeout(CONFIG.reflexTimeoutMs),
        });
        if (r.ok) {
          const d = await r.json();
          let applied = false;
          if (Array.isArray(d?.calls)) { result.calls = d.calls; applied = true; }
          else if (d?.searchQuery) { result.calls.push({ id: "wiki_search", arg: String(d.searchQuery) }); applied = true; }
          if (d?.fact) { result.fact = String(d.fact); applied = true; }
          if (applied) result.source = "reflex";
        }
      } catch {
        // Silent fallback when offline/unreachable
      }
    }

    // 2. Exact structured tools first (reminder / pure math expression / explicit URL)
    if (!result.calls.length && !result.reminder) {
      const mathArg = TOOL_MAP.math?.match(userText, allMsgs);
      if (mathArg) {
        result.calls.push({ id: "math", arg: mathArg });
        result.source = "local:math";
      } else {
        const urlArg = TOOL_MAP.link_reader?.match(userText, allMsgs);
        if (urlArg) {
          result.calls.push({ id: "link_reader", arg: urlArg });
          result.source = "local:link_reader";
        }
      }
    }

    // 3. Neural MiniLM multi-label decision engine (overlays every passing tool vs chat)
    if (!result.calls.length && !result.reminder && neuralRouter.ready) {
      const decision = await neuralRouter.classify(userText);
      if (typeof decision?.hasFact === "number") result.hasFact = decision.hasFact;
      const picks = decision?.selected || [];
      const labels = [];
      for (const pick of picks) {
        const tool = TOOL_MAP[pick.intent];
        if (!tool) continue;
        const arg = tool.neuralQuery?.(userText, allMsgs) ?? tool.match(userText, allMsgs);
        if (arg !== null && arg !== undefined) {
          result.calls.push({ id: tool.id, arg });
          labels.push(`${pick.intent}(${pick.score.toFixed(2)},+${pick.margin.toFixed(2)})`);
        }
      }
      if (labels.length) {
        result.source = `neural:${labels.join("+")}`;
      } else if (decision && decision.intent !== "chat" && decision.intent === "reminder") {
        // Distilled 'reminder' label with no extracted arg: do not silently drop.
        // extractReminder() above is the authoritative local path; if it found
        // nothing there is nothing safe to schedule. Fall through to regex
        // fallback below by clearing the neural source marker.
        result.source = "router:offline";
      } else {
        result.source = decision ? `neural:chat(${decision.chatScore.toFixed(2)})` : "router:offline";
      }
      if (!result.calls.length && !result.reminder && !labels.length) {
        for (const tool of TOOLS) {
          if (tool.id === "reminder") continue;
          const arg = tool.match?.(userText, allMsgs);
          if (arg !== null && arg !== undefined) {
            result.calls.push({ id: tool.id, arg });
            result.source = `local:${tool.id}`;
            break;
          }
        }
      }
    } else if (!result.calls.length && !result.reminder) {
      // Fallback: regex heuristics when neural router is disabled / not ready
      // (or returned no picks). Reminder extraction above already covers
      // reminder intent; do not re-attempt it here.
      for (const tool of TOOLS) {
        if (tool.id === "reminder") continue;
        if (result.calls.some((c) => c.id === tool.id)) continue;
        const arg = tool.match?.(userText, allMsgs);
        if (arg !== null && arg !== undefined) {
          result.calls.push({ id: tool.id, arg });
          result.source = `local:${tool.id}`;
          break;
        }
      }
      if (!result.calls.length) result.source = "router:offline";
    }
    // Neural classify may have selected a reminder pick without a usable arg
    // via the neural path; extractReminder above is authoritative, so if a
    // distilled 'reminder' label produced no calls, do not drop it silently:
    // the reminder branch at the top already populates result.reminder.

    // Dedupe calls by tool id
    const seen = new Set();
    result.calls = result.calls.filter((c) => c?.id && !seen.has(c.id) && TOOL_MAP[c.id] && seen.add(c.id));
    return result;
  },
};


// -----------------------------------------------------------------------
// 4. Swappable Model Adapter (WebLLM default; swap for Olmicro-1.4B-1.58bit later)
//    Contract: { ready, load(modelId, onProgress), generate(messages, { onToken, signal }) }
// -----------------------------------------------------------------------
const webllmAdapter = {
  engine: null,
  ready: false,
  async load(modelId, onProgress) {
    if (!("gpu" in navigator)) {
      throw new Error("WebGPU is not available in this browser. Try Chrome/Edge desktop or recent Android Chrome.");
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      throw new Error("No WebGPU adapter found in this browser.");
    }
    this.modelId = modelId;
    const hasF16 = Boolean(adapter.features?.has("shader-f16"));
    const resolvedId = !hasF16 && modelId.includes("q4f16_1")
      ? modelId.replace("q4f16_1", "q4f32_1")
      : modelId;
    const { CreateMLCEngine } = await import("https://esm.run/@mlc-ai/web-llm@0.2.89");
    await this.engine?.unload?.().catch(() => {});
    this.engine = null;
    this.ready = false;
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.engine = await CreateMLCEngine(resolvedId, {
          initProgressCallback: (p) => {
            const pct = typeof p.progress === "number" ? Math.round(p.progress * 100) : null;
            const shard = p.text?.match(/\[\d+\/\d+\]/)?.[0] || "";
            if (pct !== null && pct >= 0 && pct <= 100) {
              onProgress?.(`Downloading… ${pct}%${shard ? ` ${shard}` : ""}`);
            } else {
              onProgress?.(p.text || "Loading model…");
            }
          },
        });
        this.ready = true;
        return;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err);
        const transient = /Cache\.add|network|fetch|Failed to load|timeout/i.test(msg);
        if (!transient || attempt === 3) break;
        onProgress?.(`Network hiccup, retrying (${attempt + 1}/3)…`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
    throw lastErr;
  },
  async generate(messages, { onToken, signal, temperature, enableThinking: overrideThinking, maxTokens: overrideMaxTokens } = {}) {
    const supportsThinking = Boolean(MODEL_MAP[this.modelId]?.thinking);
    const enableThinking = overrideThinking !== undefined ? (supportsThinking && Boolean(overrideThinking)) : (supportsThinking && localStorage.getItem("pocket_thinking") === "1");
    const opts = {
      messages,
      stream: true,
      temperature: temperature ?? CONFIG.temperature,
      top_p: CONFIG.topP,
      repetition_penalty: CONFIG.repetitionPenalty,
      max_tokens: overrideMaxTokens ?? (enableThinking ? CONFIG.maxTokensThinking : CONFIG.maxTokens),
    };
    if (supportsThinking) opts.extra_body = { enable_thinking: enableThinking };
    const chunks = await this.engine.chat.completions.create(opts);
    let full = "";
    for await (const chunk of chunks) {
      if (signal?.aborted) break;
      const delta = chunk.choices?.[0]?.delta?.content || "";
      if (delta) {
        full += delta;
        onToken?.(delta, full);
      }
    }
    return full;
  },
};
window.PocketAdapter = webllmAdapter;


export { MODELS, MODEL_MAP, neuralRouter, webllmAdapter };
