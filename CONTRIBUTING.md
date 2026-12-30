# Contributing

Thanks for helping improve Pocket 0mod! Keep changes small, dependency-free, and testable in a static browser build.

## Local Setup
```bash
npm install
npm run dev       # Vite dev server
npm run build     # production build to dist/
```

## Adding a Skill (`TOOLS`)
1. Append one declarative object to `TOOLS` in [`tools.js`](./tools.js) (`id`, `label`, `title`, `desc`, `prototypes`, `match`, `neuralQuery`, `run`).
2. Sanitize untrusted external text with `sanitizeCtx()` so control tags (`[[...]]`, `<think>`) cannot inject into memory or persona.
3. Keep tool context plain-text and concise (no XML wrappers, no raw URLs).
4. Verify `npm run build` passes and the skill appears automatically in Settings.

## Submitting Benchmarks
PRs with real phone or laptop WebGPU numbers (model, device, browser, tok/s, A/B score from **⋯ → Run A/B Eval**) are welcome.

## Pull Requests
- Work on a branch off `main` and open a PR with a brief summary and verification command/output.
- Never commit API keys, secrets, or personal chat exports.
