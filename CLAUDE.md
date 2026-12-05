# Vault Chat (Obsidian plugin)

Obsidian plugin: chat with a vault (notes, canvases, bases, PDFs) via local LLMs (Ollama or any OpenAI-compatible server), with hybrid RAG search, web research and approved note/canvas/base edits.

## Layout
- `src/` — ES module source. `src/main.js` is the entry; `src/plugin.js` holds `VaultChatPlugin`.
- `main.js` — **generated** by esbuild (`npm run build`), CommonJS, committed so the repo folder can be copied straight into a vault. Never edit it by hand.
- Shipped files: `main.js`, `manifest.json`, `styles.css` → `<vault>/.obsidian/plugins/vault-chat-ollama/`.
- `test/` — `node:test` unit tests; `test/support/register.mjs` maps `obsidian` to a stub so src loads under Node.
- `bench/` — retrieval benchmark on a sample vault.

## Commands
- `npm run build` — bundle src → main.js (run after every src change, and commit main.js with it).
- `npm test` — unit tests.
- `npm run check` — TypeScript check of the JS via JSDoc (must stay at 0 errors).
- `npm run bench` — retrieval benchmark (needs a running Ollama with an embedding model).

## Conventions
- Only runtime dependency is `obsidian` (external). Don't add npm runtime deps without good reason; they get bundled.
- Keep functions that don't need Obsidian pure and exported, so they can be tested.
- Bump `version` in `manifest.json`, `package.json` and `versions.json` together for a release; tag `x.y.z` (no `v`) to trigger the release workflow.
- Runtime files written by the plugin (`data.json`, `index.json`, `index.bin`, `chats/`) are not tracked.
