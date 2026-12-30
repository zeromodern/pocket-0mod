# Pocket 0mod

[![Live Demo](https://img.shields.io/badge/demo-pocket.0mod.com-1a73e8?style=flat-square&logo=cloudflare)](https://pocket.0mod.com/)
[![Deploy Pages](https://github.com/zeromodern/pocket-0mod/actions/workflows/pages.yml/badge.svg)](https://github.com/zeromodern/pocket-0mod/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](./LICENSE)
[![WebGPU](https://img.shields.io/badge/runtime-WebGPU%20%2B%20WASM-7c3aed?style=flat-square)](https://webgpu.io/)
[![Zero Backend](https://img.shields.io/badge/backend-none%20(100%25%20local)-0f172a?style=flat-square)](#)

A **zero-backend, browser-native AI companion PWA** that pairs a small local **WebGPU LLM** (`Qwen3.5-0.8B` by default, plus `Qwen3-1.7B`, `LFM2.5-1.2B-Instruct`, and `gemma-4-E2B-it`) with a self-hosted **23 MB INT8 ONNX dual-head System 0 router** distilled from `clef-flash` (10-class tool routing + `has_fact` memory trigger, ~10.3 ms WASM, with automatic MiniLM cosine fallback), concurrent live CORS tools, deterministic math, PWA Share Target, and persistent on-device memory.

Everything runs on your device and deploys as a static site via Vite + GitHub Pages. No server, no API keys, no accounts, no telemetry.

**[Try the live demo →](https://pocket.0mod.com/)** *(hosted demo uses anonymous first-party pageview/UI analytics; self-hosting this repo has zero tracking)*

---

## Why This Is Novel

Most browser-LLM demos are a bare chat box wrapping WebLLM. **Pocket 0mod** explores what happens when you give a tiny 1B on-device model the *harness* of a real agent — entirely inside static browser APIs:

1. **Dual-model System 0 + System 1 in one static tab:**
   - **System 0 (Distilled Decision Router):** Self-hosted `public/router/router_int8.onnx` (**23 MB** INT8 ONNX, distilled from local `clef-flash` over 1,100 soft-labeled prompts) predicts both **tool intent (10 classes)** and **`has_fact` (binary personal-fact trigger)** in **~10.3 ms** WASM — zero cloud API, automatic fallback to `MiniLM` cosine similarity if unavailable.
   - **System 1 (Chat Model):** `@mlc-ai/web-llm` on WebGPU (auto-falls back from `q4f16_1` → `q4f32_1` when `shader-f16` isn't supported). Strict `user`/`assistant` turn normalization keeps Gemma templates crash-free.
2. **Concurrent live tool fan-out (`Promise.allSettled`) + selective source chips:**
   - Declarative `TOOLS` registry in [`tools.js`](./tools.js) — add one object to register a new skill with zero extra system-prompt bloat on unrelated turns.
   - Built-in keyless CORS skills: **Weather** (Open-Meteo + optional GPS), **Hacker News** (Algolia), **World News** (BBC World via rss2json), **TV Shows** (TVMaze), **Link Reader** (`r.jina.ai`), **Wikipedia**, **Device Status** (battery, network, online, timezone, screen), and **deterministic math** (`safeCalc`, pure JS, no `eval`).
   - Only source links actually referenced in the assistant reply attach as clickable chips (`selectRelevantSources()`).
3. **Bounded 2-step reasoning loop without a thinking model:**
   - Emits `[[CALC: ...]]` and/or `[[SEARCH: ...]]` up to 2 extra steps, returning plain-text results so tiny models don't echo XML tags or hallucinate URLs.
4. **Living on-device memory & PWA Share Target (`sal`-lite):**
   - IndexedDB store (with automatic 2.5s timeout → `localStorage` fallback), BM25 keyword retrieval, Hermes-style compact `SOUL.md` persona, automatic reflection triggered by `has_fact >= 0.55` or every `reflectEvery: 4` messages, reminders + notifications, and native Android **Share → Pocket 0mod** via Web Share Target (`manifest.json`).
5. **In-browser A/B benchmark:**
   - Open `⋯` → **Run A/B Eval (raw vs me)** to benchmark your loaded WebGPU model *against itself* (bare chat prompt vs full Pocket 0mod loop) on 20 non-coding questions right on your phone or laptop.
6. **Swappable runtime adapter:**
   - `window.PocketAdapter` (`{ ready, load(modelId, onProgress), generate(messages, { onToken, signal }) }`) makes it easy to swap WebLLM for a future custom runtime (e.g., `Olmicro-1.4B-1.58bit` WebGPU/WASM).

---

## Architecture

```text
User message
   │
   ├──► Exact math / reminder check
   ├──► Optional remote reflex endpoint (clef-flash, if configured)
   └──► MiniLM-L6-v2 WASM router (multi-label, margin vs chat)
            │
            ▼ (Promise.allSettled — concurrent)
   [weather | hacker_news | world_news | tv_show | wiki_search | safeCalc]
            │
            ▼
   WebGPU LLM (Llama-3.2-1B-Instruct / SmolLM2-360M / Qwen2.5-1.5B)
   + BM25 top-5 memories + ambient <now> block
            │
            ▼ (bounded max 2 steps)
   [[CALC: ...]] / [[SEARCH: ...]]  ──►  final reply
   [[NAME: ...]] / [[PERSONA: ...]] / [[REMEMBER: ...]]  ──►  local store
```

---

## Measured Evaluation

### 1. System 0 Router — Headless Chrome WASM (40-item uncontaminated holdout)

| Router | Size | Tool Accuracy | `has_fact` Head | Median Latency | Misses |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `MiniLM` cosine baseline | ~23 MB | 26/40 (65%) | None | 10.6 ms | 14 |
| **Distilled `clef-flash` INT8 ONNX** | **23 MB** | **38/40 (95%)** | **40/40 (100%)** | **10.3 ms** | **2** |

### 2. Broad 24-Case A/B — `llama.cpp` Q4_K_M (RAW vs Pocket 0mod harness)

Zero overlap with development traces (8 live tool lookups, 6 math, 4 grounding/discipline, 6 casual multi-turn memory facts with `reflectEvery: 4`):

| Model | Size | RAW | Pocket 0mod | Delta | Live | Math | Discipline | Memory |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Qwen3-1.7B`** | 1.1 GB | 9/24 (37%) | **21/24 (87%)** | **+12** | **7/8** | **6/6** | **3/4** | **5/6** |
| **`Qwen3.5-0.8B`** | 508 MB | 6/24 (25%) | **19/24 (79%)** | **+13** | 6/8 | 5/6 | **3/4** | **5/6** |
| `Llama-3.2-1B-Instruct` *(removed)* | 771 MB | 6/24 (25%) | 12/24 (50%) | +6 | 6/8 | 4/6 | 1/4 | 1/6 |

- **Long-context needle recall (~2,184 tokens, start/mid/end):** `3/3` on both `Qwen3.5-0.8B` and `Qwen3-1.7B`.
- **Selective source chip filtering:** `1/7` exact matching link kept (instead of attaching every returned link).
- **12-turn casual recall (`regex_only` → `reflect` extractor):** `0/4` → **`4/4`** across all three models.
- **Note:** `Llama-3.2-1B-Instruct` was removed as default after hallucinating 8 fake user memories on the uncontaminated reflection test and ignoring `Exact math result` in favor of mental math. You can run the A/B benchmark on your own GPU via **`⋯` → `Run A/B Eval (raw vs me)`**.

---

## Privacy & Data

- All personas, memories, chat history, and reminders stay **100% on-device** (IndexedDB with `localStorage` fallback).
- Model weights cache locally in browser storage.
- External requests are only made directly from your browser to keyless public APIs when you enable/trigger them (Open-Meteo, Algolia HN, rss2json/BBC World, TVMaze, Wikipedia, Jina Reader `r.jina.ai` for public non-LAN links, and CDN model/runtime downloads).
- **`Reset Everything`** wipes IndexedDB, Cache Storage, service workers, and reloads fresh.

---

## Project Layout

| File | Purpose |
| :--- | :--- |
| `index.html` | Minimal texting-first PWA shell |
| `styles.css` | Material-inspired light/dark theme with responsive touch controls |
| `store.js` | IndexedDB v2 + `localStorage` fallback, BM25 retrieval, `DEFAULT_PERSONA`, export/import |
| `tools.js` | Declarative `TOOLS` registry, `safeCalc`, ambient `<now>` context, CORS API helpers |
| `router.js` | Multi-label `MiniLM-L6-v2` WASM router + swappable `window.PocketAdapter` (`@mlc-ai/web-llm`, `f16` → `f32` fallback) |
| `app.js` | UI wiring, concurrent runner, bounded 2-step tool loop, reminders, reflection, self-naming |
| `eval_browser.js` | Zero-backend in-browser A/B benchmark (`raw` vs `Pocket 0mod`) |
| `eval_ab.py` | Headless/headed Playwright A/B harness against any OpenAI-compatible endpoint |
| `public/` | `manifest.json`, `icon.svg`, `sw.js` |

---

## Local Development & Build

Requires Node.js 20+.

```bash
npm install
npm run dev       # local Vite dev server
npm run build     # outputs content-hashed static bundle to dist/
npm run preview   # preview dist/ locally
```

Deployments run automatically on push to `main` via [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) — every build emits content-hashed assets so mobile browsers never serve mismatched cached modules.

---

## Roadmap

- Swap in a tiny custom ternary/BitNet decision engine (15–30 MB WASM) and `Olmicro-1.4B-1.58bit` chat runtime.
- Optional LAN/remote `remote reflex` / `clef-flash` bridge for heavier reasoning while keeping local-first UX.
- Additional keyless CORS tools and community-submitted `1B` in-browser A/B benchmark results.

## License

[MIT](./LICENSE) © 2026 Jeremy Fletcher · [Privacy Policy](./PRIVACY.md) · [Contributing](./CONTRIBUTING.md)
