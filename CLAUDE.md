# Vault Chat (Obsidian plugin)

Obsidian plugin: chat with a vault (notes, canvases, bases, PDFs) via local LLMs (Ollama or any OpenAI-compatible server), with hybrid RAG search, web research and approved note/canvas/base edits.

## Layout
- `src/` — ES module source. `src/main.js` is the entry; `src/plugin.js` holds `VaultChatPlugin`.
- `main.js` — **generated** by esbuild (`npm run build`), CommonJS, committed so the repo folder can be copied straight into a vault. Never edit it by hand.
- Shipped files: `main.js`, `manifest.json`, `styles.css` → `<vault>/.obsidian/plugins/vault-chat-ollama/`. Releases attach them loose (BRAT and the community list need that) and as `vault-chat-ollama-<version>.zip`.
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
- Bump `version` in `manifest.json`, `package.json` and `versions.json` together for a release (`npm version x.y.z --no-git-tag-version`), and rename `## Unreleased` in `CHANGELOG.md` to `## x.y.z`.
- Runtime files written by the plugin (`data.json`, `index/`, `chats/`, and `index.json`/`index.bin` from before 1.30) are not tracked.

## Branches and releases
- `develop` is the working branch: commit and push all changes there. Add user-facing changes under `## Unreleased` in `CHANGELOG.md`.
- `main` holds released code only. Don't commit to it directly.
- To release (only when asked): on `develop`, bump the version and changelog and commit "Release x.y.z"; fast-forward `main` to `develop` and push; then start the Release workflow on `main` (`gh api -X POST repos/datorkar/Obsidian-Vault-Chat-Plugin/actions/workflows/release.yml/dispatches -f ref=main`), or push tag `x.y.z` (no `v`). The workflow creates the tag and the GitHub release.
- CI runs check, tests and build on every branch, and fails if `main.js` isn't rebuilt.
