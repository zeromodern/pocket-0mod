# Privacy Policy

**Effective date:** December 30, 2026

Pocket 0mod is a zero-backend, static web app. Self-hosting this repository includes no accounts, no analytics, no ad trackers, and no server receiving your data. *(The optional hosted demo at `https://pocket.0mod.com` injects anonymous first-party pageview and UI-click analytics at the edge — chat messages, prompts, and on-device memories are never collected.)*

## What Stays on Your Device
- Chat history, saved memories, persona/system prompt, reminders, preferences, and cached model weights are stored locally in your browser (IndexedDB with `localStorage` fallback and Cache Storage).
- You can export your data as JSON or delete everything at any time via **⋯ → Reset Everything**.

## Outbound Network Requests
Your browser talks directly to public third-party services only when a feature runs:
- **Open-Meteo** — weather & geocoding (when Weather is enabled or you save a city/GPS location).
- **Algolia Hacker News API** — tech headlines (when Hacker News runs).
- **rss2json / BBC World RSS** — world news headlines (when World News runs).
- **TVMaze API** — TV show metadata (when TV Shows runs).
- **Wikipedia API** — encyclopedic lookups (when Wikipedia runs, including optional background curiosity when enabled).
- **Jina Reader (`r.jina.ai`)** — fetches readable text for public `http(s)` links you ask to read (private/LAN/`localhost` URLs are blocked).
- **CDNs (`jsdelivr`, `esm.run`, Hugging Face)** — downloads WebLLM, `onnxruntime-web`, tokenizer files, and LLM weights into browser cache.

## What Pocket 0mod Cannot Access
- No access to your contacts, files, SMS, call logs, or camera.
- Location (GPS) is only requested if you tap **Use my location**; otherwise you can type a city or leave it off.

## Security & Contact
This project is open source under the [MIT License](./LICENSE). For questions or issues, open an issue in the GitHub repository.
