# Vault Chat (Obsidian plugin)

Obsidian plugin: chat with a vault (notes, canvases, bases, PDFs) via local LLMs (Ollama or any OpenAI-compatible server), with RAG indexing, web research and approved note/canvas/base edits.

- Plain CommonJS, **no build step**. `main.js`, `manifest.json`, `styles.css` are the shipped files; copy them to `<vault>/.obsidian/plugins/vault-chat-ollama/`.
- Only dependency is the `obsidian` module provided at runtime via `require('obsidian')`.
- Check syntax with `node --check main.js` after edits.
- Bump `version` in `manifest.json` for each release.
- Runtime files written by the plugin (`data.json`, `index.json`) are not tracked.
