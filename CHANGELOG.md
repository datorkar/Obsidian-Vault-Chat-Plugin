# Changelog

## 1.26.0
### Search
- **Hybrid search:** keyword (BM25) matches are combined with semantic matches, so exact names, tags, acronyms, console variables and identifiers (`BP_DoorActor`, `r.Streaming.PoolSize`) are found. The keyword index updates incrementally and is built in the background, so large vaults don't freeze Obsidian.
- **Filters:** type `folder:`, `tag:`, `after:`, `before:` or `kind:` in a message, or `@Folder/`. The model's `search_vault` tool takes `folder`, `tag`, `after`, `before` and `property`.
- **Follow links:** notes linked to or from the best matches get a small lift (setting, off by default).
- **Reranking model (optional):** a `/rerank` endpoint on OpenAI-compatible servers, or any chat model.
- Faster top-k selection without sorting every chunk.

### Index
- Vectors are saved in a binary `index.bin`, 8-bit by default: about 4× smaller than before, and faster to load. Old indexes convert automatically.

### Chat
- **Saved chats:** reopen and continue earlier conversations, with sources and citations; rename, delete, or save one as a note.
- **@ mentions:** `@[[Note]]` sends a note in full; `@Folder/` limits the search to a folder.
- **Selected text:** right-click to ask about, explain, summarize, find related notes, or rewrite (replace, insert below or copy).

### Security
- API keys go to Obsidian's secure storage (Obsidian 1.11.4+) instead of `data.json`. Existing keys are moved there automatically on load.

### Fixes
- Appending under a heading at the end of a note no longer leaves an extra blank line.

### Development
- Source split into ES modules under `src/`, bundled by esbuild into the same single `main.js`.
- Unit tests (`npm test`), a type check (`npm run check`), a retrieval benchmark (`npm run bench`), CI, and a release workflow.

## 1.25.2
- Last version before the move to this repository.
