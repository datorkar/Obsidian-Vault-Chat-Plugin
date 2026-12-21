# Changelog

## Unreleased

### Safer
- Code in an answer is only shown, never run. Blocks that another plugin might run (such as `dataviewjs`, `tasks` or `js-engine`) and Dataview's inline `$=` code appear as ordinary code, in the chat and in notes saved from it.

### Faster
- **The index is saved in small parts** (in the plugin's `index/` folder). Only parts with changed notes are written, so saving after an edit takes milliseconds instead of rewriting everything, and a crash while saving can't damage what was saved before. Your current index is converted on the first start, without embedding anything again. If you go back to an older version, it builds its index anew.
- **A quarter of the memory for vectors**: they stay 8-bit numbers in memory too (setting **Compact index**, on by default).
- Building the keyword index and loading the index hold up Obsidian much less.
- Research loads the web pages of a sub-question at the same time, while the model takes notes.
- The embedding model stays loaded in Ollama for as long as **Keep model loaded** says.

### New
- The chat you had open is there again after a restart.
- **Research** continues when a single model call fails. After **Stop** or an error, **Write the report with what's found** uses the notes made so far.
- **Esc** stops an answer, and a button jumps to the latest message when you've scrolled up.
- Typing `@` lists the notes you opened or changed last first.
- Chat history search also looks in the messages, and shows where it found your words.
- Settings are in sections you can open and close, and the page no longer jumps to the top when a setting changes.
- The model can read on in a long note (`read_note` has a `start` parameter), instead of only its beginning.

## 1.29.1

### Safer
- **Web addresses are checked before the model opens them.** It can open addresses from your messages, search results and pages it already read. For any other address you're asked first, because an address made up by the model could carry text from your notes to a website. For the same reason, pictures from unknown addresses in an answer are shown as links, and HTML with attributes is shown as text.
- The approval dialog no longer puts the focus on **Apply**, so pressing Enter while typing can't approve a change. Ctrl/Cmd+Enter approves.
- Web pages at `localhost.` and at IPv4 addresses written as IPv6 count as local, and are not opened.

### New
- Under each answer: **Copy**. Under the newest: **Regenerate** and **Edit question** (not after an answer that changed the vault). A question that failed can be sent again with **Try again**.
- **Apply all for this answer** in the approval dialog.

### Fixed
- **Stop** now also stops the remaining tool calls of an answer; before, edits that were already lined up still ran.
- **Rebuild index** no longer throws away the index when the model server isn't reachable.
- **Undo** leaves a note alone when it was changed again since, instead of discarding the later changes.
- Search could return the wrong notes when the index changed while the question was being embedded.
- "New chat" or opening a saved chat during an answer no longer mixes the stopped answer into the other chat.
- A new chat no longer gets the title of the chat opened before it.
- Changes made while the model server is down are indexed once it's back, without another edit or a restart.
- Notes moved into an excluded folder, and folders you exclude in settings, disappear from search right away.
- Number settings accept 0 (for example Temperature).
- Citations like [1, 4] are clickable.

## 1.29.0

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
