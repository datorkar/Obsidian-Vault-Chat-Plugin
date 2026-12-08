# Changelog

## Unreleased

- Ollama cloud models (such as `gpt-oss:120b-cloud`) are recognised as remote: marked 🌐 in the model lists, with the same warnings as other remote servers, and covered by "Allow remote embedding models". They keep their own context size: "Context window" is no longer sent for them, and long chats aren't trimmed to it.

## 1.28.0

- The default context window (Ollama) is now 32768 tokens, up from 16384: more room for notes next to the tool definitions. Installs still on 16384 (or the older 8192) move up once; lower it in settings if a model loads slowly or runs out of memory.
- Releases include `vault-chat-ollama-<version>.zip`: extract it into `.obsidian/plugins/` to install or update (settings, index and saved chats are kept).

## 1.27.0

### Faster
- Streaming answers render block by block: finished paragraphs are rendered once, only the one being written is redone. Renders run one at a time and always show the newest text, so long answers no longer slow down or show doubled text.
- Opening Obsidian no longer rewrites the whole index when nothing changed.
- Saving a large index no longer freezes Obsidian: it's written in small steps, and saves never overlap.
- Chatting while indexing no longer rebuilds the search data on every question.
- A question's embedding is reused by conversation recall instead of being computed twice.

### Better
- **Stop indexing:** command, and a Stop button in the progress notice. What was done is kept.
- If the model server isn't running when Obsidian starts, the status bar says so and indexing retries later (1, 2, 4, 8, then every 10 minutes) instead of showing an error.
- Embedding requests time out after 2 minutes (retried once) instead of waiting forever.
- The status bar shows when keyword search is still warming up in a large vault, and the chat shows "Reranking the matches…" while a reranking model works.
- Settings left at their default now follow later default changes (only changed values are saved).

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
