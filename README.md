# Vault Chat

Chat with your whole Obsidian vault (notes, canvases and PDFs) using local models: Ollama by default, or any other OpenAI-compatible model server such as LM Studio, llama.cpp or OpenVINO Model Server. Everything stays on your own machines, except web searches when you let the model search the web.

## How it works
1. Every Markdown note, canvas and PDF is split into chunks and embedded with an embedding model (local by default).
2. The index is saved to `.obsidian/plugins/vault-chat-ollama/` (in the `index` folder, as small files with the text and vectors of a few hundred excerpts each) and kept up to date as you edit.
3. When you ask a question, the plugin finds the best chunks by meaning **and** by keywords (plus, optionally, what's in the open window) and sends them to your chat model, which answers with citations like [1]. Each [1] in the answer links to its source.

## Setup
1. Install Ollama and pull at least one chat model and one embedding model, for example:
   ```
   ollama pull qwen3:8b
   ollama pull nomic-embed-text
   ```
2. Download `vault-chat-ollama-<version>.zip` from the [latest release](https://github.com/datorkar/Obsidian-Vault-Chat-Plugin/releases/latest) and extract it into `<your vault>/.obsidian/plugins/`. It holds the `vault-chat-ollama` folder; to update, extract it over the existing one (your settings, index and saved chats are kept). Then turn the plugin on in Settings → Community plugins. Or install it with the BRAT plugin from this repository.
3. In Obsidian: Settings → Community plugins → turn off Restricted mode if needed → enable **Vault Chat**.
4. **Required:** open the plugin settings. The Ollama address is filled in for this computer (`http://127.0.0.1:11434`); change it if Ollama runs elsewhere. Under **Models**, choose a **Chat model** and an **Embedding model** from the models it finds.
5. Indexing starts as soon as both are chosen. Open the chat with the chat bubble in the left ribbon (or "Vault Chat: Open chat").

Until both models are chosen, the plugin doesn't index or answer.

### No Ollama yet? One-click setup
In the desktop app, if nothing answers at `http://127.0.0.1:11434`, the chat panel and the settings offer **Install Ollama and models** (also in the command palette). It:
1. Installs Ollama the way its official installer does, from ollama.com. On **Windows** it downloads `OllamaSetup.exe`, checks that it's signed by Ollama Inc., and installs it for your user (no admin needed). On **macOS** it downloads the app, checks Apple's code signature and Gatekeeper approval, and puts it in Applications. On **Linux** it runs Ollama's install script behind your system's password prompt; without one, it shows the command to paste into a terminal.
2. Starts Ollama (or just starts it, if it was installed but not running).
3. Downloads `qwen3.5:4b` (chat, about 3.4 GB; it can see images and think) and `nomic-embed-text:latest` (search, about 0.3 GB).
4. Points the plugin at them, sends a test message and a test embedding, and starts indexing.

Each step shows its progress, Cancel works at any point, and an error says what went wrong. About 5 GB of free space is needed.

## Other model servers
Under **Other model servers → Add a server** you can add any server with an OpenAI-compatible API, alongside or instead of Ollama. There are presets for LM Studio, llama.cpp, OpenVINO Model Server, vLLM and Jan, or you can enter any URL.
- **API key:** optional. It's only sent if you fill it in, for servers that ask for one. Keys are stored unencrypted in `.obsidian/plugins/vault-chat-ollama/data.json`.
- **Mixing servers:** chat, embeddings and vision can each use a different server. For example, LM Studio for chat and Ollama for embeddings.
- **Remote servers:** a server outside your own network is marked 🌐, and what the model needs is sent to it over the internet. Embedding models on such servers are hidden unless you turn on **Allow remote embedding models**, because indexing would send your whole vault there. Ollama cloud models (such as `gpt-oss:120b-cloud`, after `ollama signin` and `ollama pull`) show up in the lists with your local models; they run on ollama.com, so they're marked 🌐 too, and use their own context size.

## Faster local models on Intel graphics
- Start Ollama with `OLLAMA_VULKAN=1` (Ollama 0.12.11 or newer) to use Vulkan on Intel or AMD graphics. It's still experimental.
- Alternatively, run LM Studio or llama.cpp with Vulkan, or OpenVINO Model Server for Intel NPUs, and add it under **Other model servers**.
- Smaller models (4B), a smaller context window and fewer excerpts also help.

## Indexing large vaults
On a big first index (30 or more new files), the plugin first does a **quick pass**: one short excerpt per file with its name, folder and properties. That's one small embedding per file, so search works within a minute or two even for thousands of notes. Results that only have the name say so, and the model reads the note with a tool when it needs the contents. The contents are indexed right after, in the background, replacing the quick entries; properties stay searchable as their own excerpt. Turn it off with **Quick first pass** in settings.

The first index embeds every excerpt once; after that only what changed is redone. Excerpts whose text is unchanged keep their vectors, so editing one paragraph re-embeds about one excerpt, and a sync tool that only touches file dates costs nothing. If indexing stops halfway (Ollama closed, laptop asleep), the next run carries on where it stopped. The status bar shows progress by size and an estimate of the time left, so a single huge note doesn't sit at 0%.

Very large notes (long journals, logs, imported books) are handled too:
- An edit only re-embeds the excerpts around it. Paragraphs without blank lines are split at sentence ends, so typing near the top of a long paragraph doesn't redo everything after it.
- While you type, the index is saved at most every 30 seconds (and when Obsidian closes), and only the parts with changed notes are written, so a big vault doesn't make typing stutter.
- The first index of a huge note still has to embed all of it once: about one excerpt per 1,200 characters. The tips below make that faster.

To make the first index faster:
- **Let Ollama run requests in parallel.** Set `OLLAMA_NUM_PARALLEL=4` and restart Ollama, then set **Parallel embedding requests** to 4 in settings (default 2). This helps most on a GPU; on a CPU the gain is smaller.
- **Use a small embedding model.** `embeddinggemma` (300M) and `nomic-embed-text` are both quick; larger ones like `mxbai-embed-large` or `bge-m3` are noticeably slower per excerpt.
- **Exclude folders** you never ask about (templates, archives, attachments), and leave **image indexing** off unless you need it: every image is a vision-model call.
- **Fewer, larger chunks** (for example 2000 characters) mean fewer excerpts to embed, at some cost to precision. Rebuild the index after changing it.
- If Ollama runs on another machine, run indexing while that machine isn't busy with chat.

The saved index is compact: vectors are 8-bit numbers, on disk and in memory, about a quarter of the size of full precision, with practically the same results (turn off **Compact index** in settings and rebuild for exact 32-bit vectors). A part damaged by a crash or a sync tool only costs the notes in it, which are indexed again. An index from before version 1.30 (`index.json` and `index.bin`) is converted the first time it loads, and those files are deleted once that's done.

## Canvases and PDFs
- **Canvases** (on by default): text cards, group names, note cards, web links and connections ("Pi-hole → Server (runs on)") are indexed. With "Include open window" on, the open canvas is sent to the chat, along with images placed on it. With **Allow edits** on, the model can create canvases and add, edit, move, connect, disconnect and delete cards and groups (see the canvas tools below). Deleting a group removes only its frame; the cards stay.
- **Automatic sizes on canvases:** cards are sized to their content when the model creates or changes them:
  - text cards by their text (width from the longest line, height from how it wraps);
  - note cards by the note's length; image cards by the image's proportions; PDFs and links at fixed sizes.

  Groups fit their contents, growing and shrinking, whenever cards are added, moved in or out, edited or deleted, and when a group is renamed. Nested groups adjust the groups around them. If a card grows, cards under it move down; if it shrinks or leaves, cards stacked under it move up. A growing group pushes cards that aren't its own out of the way.
- **PDFs** (on by default): only the text is indexed, page by page. Images inside PDFs are ignored, so scanned PDFs without a text layer are skipped (the settings show how many). Sources link straight to the right page. PDFs are read-only. Large PDFs (over 50 MB by default) are skipped.

Both can be turned off under Indexing in settings.

## Only relevant context
For each message, the plugin sends only the parts of your vault that matter for it:
- **Excerpts that stand out:** an excerpt is sent only if it matches the question clearly better than the rest of your vault. A greeting or "thanks" gets no excerpts, and a precise question gets just the few that fit. Under **Retrieval → Only relevant excerpts** choose **Strict**, **Balanced** (default) or **Off** (always the top matches, as before).
- **No crowding:** **Excerpts per note** (default 3) keeps one long note from filling the context, and neighbouring excerpts from the same note are merged into one.
- **Include open window** sends what you're looking at: the open note, canvas, base, PDF or image. It also sends any **text you've selected** in a note, or **cards you've selected** on a canvas, marked as what you're asking about, with card ids so the model can act on them directly. With cards selected, only their images are included.
- The open window is only sent when the message is about it: you've selected something, you refer to it ("this note", "these cards", "the selection"), it matches the question, or you name it. Otherwise the model just gets its name and can read it with a tool if needed.

## Finding the right notes
Search combines two kinds of matches into one ranking:
- **Semantic** (embeddings): finds notes that mean the same thing in other words.
- **Keyword** (BM25): finds exact words that embeddings tend to miss: names, tags, acronyms, console variables and identifiers like `BP_DoorActor`, `r.Streaming.PoolSize` or `MF_TriplanarProjection`. Compound names also match their parts (`BP_DoorActor` matches "door actor"). Turn it off or change its weight under **Retrieval → Keyword search**.
- **Follow links** gives notes that link to, or are linked from, the best matches a small lift. Off by default: on the benchmark vault it lowered ranking quality; it can help in heavily linked vaults.
- An optional **Reranking model** reorders the best candidates. A dedicated reranker (for example `bge-reranker` on llama.cpp server, vLLM or Infinity, using their `/rerank` endpoint) is fast and precise. Any chat model also works, at the cost of one extra call per question. If reranking fails, the normal order is used.

### Narrowing a search
Type filters into your message and the vault search only looks there:
- `folder:Projects` or `folder:"Work notes"` (also `in:`)
- `tag:#client` (nested tags count: `#client` matches `#client/acme`; several `tag:` must all match)
- `after:2026-01-01`, `after:30d`, `before:2w` (also `since:` and `until:`; compared with the file's modified date)
- `kind:pdf` (`note`, `canvas`, `pdf`, `image`, `base`)

The model can filter too: `search_vault` takes `folder`, `tag`, `after`, `before` and `property` (for example `{"status": "active"}`).

### Mentioning notes and folders
Type `@` in the chat box to pick a note or folder:
The notes you opened or changed last come first.
- `@[[Note]]` sends that note in full with your message (up to a share of the context budget), numbered as a source.
- `@Folder/` limits the vault search to that folder.

## Saved chats
Conversations are saved as you go (under the plugin folder, not in your notes). The **history** button in the chat panel lists them: search (titles and messages), reopen and continue a chat, rename it, save it as a note, or delete it. Reopened chats keep their sources and clickable citations, and the chat you had open is there again after a restart. **Save chat as note** (the download button) writes the conversation as Markdown, with cited sources as links, into the folder set under **Chats** in settings (default `Vault Chat`). Turn saving off, or change how many chats are kept (default 200), in settings.

## Working with selected text
Select text in a note and right-click (or use the command palette):
- **Ask about selection** puts the passage in the chat box for your question.
- **Explain**, **Summarize** and **Find related notes** send it to the chat straight away.
- **Rewrite selection…** opens a small window: pick a preset (clearer, shorter, fix spelling and grammar, more formal or casual, bullet list, translate to English) or write your own instruction, then **Replace selection**, **Insert below** or **Copy**.

## Thinking
For models that can reason before answering (Qwen3/Qwen3.5, Gemma 4, DeepSeek-R1, gpt-oss and others), a **Thinking** toggle appears in the chat panel. It's hidden for models that can't think.
- **On:** usually better answers and more reliable tool use, but slower. The reasoning appears folded above the answer and isn't kept in the conversation history.
- **Off:** faster replies, which suits quick questions on small models.

With Ollama this uses its built-in thinking switch. With other servers it uses `enable_thinking`, which llama.cpp, vLLM and LM Studio pass to Qwen-style models; servers that don't support it just use the model's default. Image descriptions always skip thinking, to stay quick.

While you wait, the chat says *Thinking…* only when thinking is on; otherwise it says *Waiting for the model…*. gpt-oss can't fully switch thinking off, so with the toggle off it thinks at its lowest level.

## Sources under each answer
The **Sources** list under an answer shows what the answer actually drew on, not everything that was sent:
- **Cited in the answer:** the excerpts, search results or notes the answer refers to with [n]. Every [n] means exactly one source, because excerpts, search results and notes the model reads share one numbering per answer. Each [n] in the text is a link to its source.
- **Probably used:** when an answer has no citations (small models often skip them), excerpts whose wording clearly shows up in the answer.
- **Read by the model** and **Changed:** files it opened or edited with its tools.
- **Open window,** if it was included.

Excerpts that were provided but not used are under **Also provided, not used**, with their match scores. In the conversation history, citations are replaced by file names, so follow-up questions don't mix up numbers from earlier answers.

## Web search
Tick **Web search** in the chat panel (on by default) and the model can look things up online: `web_search` finds pages and `read_web_page` reads one. Web results get [n] numbers like your notes, and show under **Sources** with a 🌐; clicking one opens the page in your browser.
- **Search service** (settings → Web search), three choices:
  - **DuckDuckGo** (default): no setup, but it sometimes blocks automated searches for a while.
  - **My own SearXNG**: enter its address (it runs fine in Docker next to Pi-hole and Nextcloud). JSON output (`search: formats: [html, json]` in its `settings.yml`) is fastest, but the plugin also reads the normal results page.
  - **Public SearXNG**: the plugin loads the instance list from [searx.space](https://searx.space/), keeps the regular-web instances with **A+ TLS**, **A+ CSP** and unmodified (**V**) HTML whose searches mostly succeed, test-searches the best dozen from your computer at the same time, and uses the fastest one that really returns results. Backups take over when it stops answering, and the pick is redone every 24 hours (or with **Pick again now**); with no working instance it falls back to DuckDuckGo. Result quality depends on how each instance is configured, so it isn't the default.
- Public instances are run by volunteers: the operator can see your search terms (not your vault). Most run SearXNG's bot detection, so the plugin visits them the way a browser does: it loads the start page and its stylesheet first (which marks it as a real visitor), sends normal browser headers, and only asks for the results page, never the JSON API (public instances allow 4 API calls an hour and treat more as a bot). It tests them and keeps backups.
- If **Pick again now** finds nothing, the settings show why for each instance (rate limited, refused, bot check, timeout). Being rate-limited usually clears within an hour.
- Your search terms go to that service, and pages are fetched straight from their sites. Nothing from your vault is sent unless the model puts it in a search, so untick **Web search** for private topics.
- `read_web_page` never opens addresses on your own computer or local network, so a web page can't steer the model into your router, NAS or server. Page text is marked as untrusted, and the model is told not to follow instructions in it.
- The model can open web addresses from your messages, search results and pages it already read. For any other address (including ones in your notes) you're asked first: a malicious page could otherwise get the model to put text from your notes into an address. Pictures from unknown addresses in an answer are shown as links instead of being loaded.
- Long pages are cut to fit the context window; the model can ask for the next part.
- **PDFs online** are read too (also in Research mode), with the same reader as PDFs in your vault: text with page numbers, up to the PDF size limit in settings. Scanned PDFs without a text layer and password-protected ones get a clear message instead.
- **Images:** `web_search` with `images: true` finds pictures, `read_web_page` lists the images on a page (with their captions, skipping logos and icons), and `view_web_image` downloads one so the model can look at it. A chat model that can see images gets the picture itself; otherwise your **Vision model** describes it. Without either, the image tool isn't offered. PNG, JPEG, WebP and GIF work, up to **Max image size**; the picture shows as a thumbnail in the chat (click to enlarge).
- Pages that only show their content with JavaScript can come back empty.

## Conversation memory
Your vault is always searched this way (retrieval-augmented generation); the conversation works the same way, so a long chat doesn't fill a small model's context window:
- The **last 3 exchanges** go along word for word (**Recent turns kept in full**), so follow-ups like "and the second one?" work.
- **Older exchanges** are embedded once with your embedding model. With each new message, the ones related to it (at most 3, and only clear matches) are sent along as "earlier in this conversation". A line under the answer says which, e.g. *Remembered 1 earlier exchange related to this (#4)*. It costs two small embedding calls per message.
- **Running summary** (off by default): also keeps a summary of up to 150 words of everything older, so the model keeps the thread of a long session. It's updated in the background every couple of messages with one small model call.
- **New chat** clears all of it. The settings are under Generation.

## Deep research
Tick **Research** in the chat panel for questions that need more than one search. Small local models get lost in long tool loops, so the plugin runs the research and the model only gets one small, separate job at a time:
1. **Plan.** The model splits your question into sub-questions, each with search words. This step skips thinking and is capped to a short answer, because small models can otherwise reason for minutes about a five-line list; the plan streams in as it is written, with a timer. The plan appears as an editable list: change, add or remove lines, choose vault and/or web, and see roughly how many model calls it will take. Nothing is searched until you press **Start research**.
2. **Gather.** For each sub-question, the plugin searches your vault and the web (with the service from **Web search**), and reads the top pages.
3. **Take notes.** Each source goes to the model in its own fresh call: "which facts here answer this sub-question?". It writes short notes tagged with the source number, or `NONE`. These calls skip thinking, to stay quick.
4. **Condense.** Long notes for a sub-question become a short answer that keeps the [n] numbers.
5. **Report.** With **Thinking** on, the model first thinks briefly (setting **Thinking before the report**: *Short* by default, about 450 tokens; *Off*; or *Full*, which can take many minutes on small models). In Short mode the plugin stops the reasoning at that budget and asks again without thinking, handing over what it reasoned so far. Then the model writes the report from those answers: a summary, a section per topic and open questions, with citations. **Sources** shows what was cited; pages that turned out irrelevant are under *Also provided, not used*. **Save as note** stores it in the **Research** folder, with the cited sources as links.

No call needs more than a few thousand tokens, so a 2–4B model with a 16k window can do it, and it doesn't need tool support. A plan with 4 sub-questions and 3 pages each is about 20 model calls: a few minutes on a fast GPU, longer on a CPU. **Stop** ends it at any step. A source whose model call fails twice is skipped. When a run is stopped or fails, **Write the report with what's found** makes the report from the notes so far. Settings → **Research** sets the number of sub-questions, pages and vault excerpts, and the folder.

## Images
Optionally choose a **Vision model** in settings (e.g. `ollama pull gemma3:4b` or `qwen2.5vl:7b`, or a vision model on one of your other servers).
The vision model must be one that can chat about images. Embedding models, including multimodal ones, can't do this and aren't offered. Your embedding model is still used: it indexes the text descriptions the vision model writes.
- **In the chat:** paste, drop, or attach (image button) PNG/JPEG/WebP images, or drag one from the file explorer. With "Include open window" on, images embedded in that note are included too. If your chat model supports images itself, they go straight to it; otherwise the vision model describes them first, with your question in mind.
- **In the index (off by default):** turn on **Index images** to have the vision model describe every image in the vault, so you can search for them ("my photo of the server rack"). It's slow the first time, a few seconds per image. Descriptions are cached and only redone when an image changes, and they survive switching the embedding model. Use **Clear** under Image descriptions to redo them after switching vision models.

Images over the size limit (10 MB by default) are skipped.

## Tools the model can use
The reading tools always work (the web tools when **Web search** is on); the others need **Allow edits**, and each group can be turned off in settings. `?` marks an optional parameter. The full definitions, with every parameter type and description, are in Obsidian via **Show the tools the model can use** (command palette) or **Tool list** in settings.

### Reading
- `search_vault(query, folder?, tag?, after?, before?, property?)` — Search notes, canvases and PDFs by meaning and keywords; returns paths and snippets. Optional filters narrow it down. Example: `{"query":"project deadlines","folder":"Work"}`
- `read_note(path, start?)` — Read a note, canvas (shows card ids), base (YAML) or PDF; `start` continues a long one. Example: `{"path":"Projects/Plan.md"}`
- `list_notes(folder?)` — List the folders and files inside a folder. Example: `{"folder":"Projects"}`

### Web
Only when **Web search** is ticked in the chat panel; these work without **Allow edits** too.
- `web_search(query, images?)` — Search the web; returns titles, addresses and snippets. images: true finds pictures instead. Example: `{"query":"obsidian bases formulas"}`
- `read_web_page(url, start?)` — Read the text of a web page or online PDF (from web_search or the user). Example: `{"url":"https://help.obsidian.md/bases"}`
- `view_web_image(url, question?)` — Download an image from the web and look at it. Example: `{"url":"https://example.com/photo.jpg","question":"What plant is this?"}`

### Notes
- `create_note(path, content)` — Create a new note (fails if it exists). Example: `{"path":"Ideas/Garden.md","content":"# Garden
- tomatoes"}`
- `replace_in_note(path, find, replace)` — Replace text in a note. Example: `{"path":"Todo.md","find":"- eggs","replace":"- eggs (bought)"}`
- `append_to_note(path, content, heading?)` — Add text at the end of a note, or at the end of a heading's section. Example: `{"path":"Todo.md","content":"- milk","heading":"Shopping"}`
- `overwrite_note(path, content)` — Replace a whole note (only for big rewrites). Example: `{"path":"Draft.md","content":"# Draft
New text"}`
- `set_note_properties(path, properties?, remove?)` — Set or remove frontmatter properties; the rest of the note stays. Example: `{"path":"Projects/Plan.md","properties":{"status":"done","tags":["project"]}}`
- `move_note(path, new_path)` — Rename or move a note, canvas, base or PDF; links update. Example: `{"path":"Inbox/Idea.md","new_path":"Projects/Idea.md"}`

### Folders
- `create_folder(path)` — Create a folder (and missing parents). Example: `{"path":"Projects/2026"}`
- `move_folder(path, new_path)` — Rename or move a folder with its contents; links update. Example: `{"path":"Old","new_path":"Archive/Old"}`

### Canvases
- `create_canvas(path, groups?, cards?)` — Create a new canvas, optionally with groups and cards (laid out automatically). Example: `{"path":"Home.canvas","groups":["Ideas"],"cards":[{"text":"Plant herbs","group":"Ideas"},{"note":"Garden.md","connect_from":1}]}`
- `add_canvas_card(path, text?, note?, url?, group?, connect_from?, connection_label?)` — Add one card to a canvas: give text, note or url. Example: `{"path":"Home.canvas","text":"Water plants","group":"Ideas"}`
- `add_canvas_group(path, label, cards?, color?)` — Add a group, empty or drawn around existing cards. Example: `{"path":"Home.canvas","label":"Done","cards":["a3f9c2"]}`
- `edit_canvas_card(path, card, text?, note?, url?, label?, color?)` — Change a card's text/note/url, a group's label, or a color. Example: `{"path":"Home.canvas","card":"a3f9c2","text":"Water plants daily"}`
- `move_canvas_card(path, card, group?, next_to?, side?, out_of_group?, x?, y?)` — Move a card or group: into a group, next to a card, out of its group, or to x,y. Example: `{"path":"Home.canvas","card":"Water plants","group":"Done"}`
- `connect_canvas_cards(path, from, to, label?, remove?)` — Draw or relabel an arrow from one card to another; remove: true deletes it. Example: `{"path":"Home.canvas","from":"a3f9c2","to":"b71e04","label":"next"}`
- `delete_canvas_card(path, card)` — Delete a card and its arrows; for a group only the frame (its cards stay). Example: `{"path":"Home.canvas","card":"a3f9c2"}`

### Bases
- `save_base(path, filters?, match?, views?, formulas?, content?)` — Create a base (.base: a live table/cards/list of notes matching filters) or update one; given parts replace those parts. Example: `{"path":"Projects.base","filters":["file.inFolder(\"Projects\")"],"views":[{"type":"table","name":"All","order":["file.name","status"]}]}`

Canvas cards and groups can be given by id (the short ids `read_note` shows, like `a3f9c2`) or by their text, group name or note name. Colors are `"1"`–`"6"` (red, orange, yellow, green, cyan, purple), a hex color, or `"none"`.

### When a tool call goes wrong
- Common mistakes are repaired before a tool runs: other names for a parameter (`file` for `path`, `text` for `content`, `old_string` for `find`…), text where a number, true/false or list is expected, wrong capitalisation of an option, and arguments wrapped or sent as a JSON string.
- If something required is missing or can't be repaired, the model gets the error plus the exact usage and an example, so its next try is right.
- There's no limit on how many tool calls the model makes for one message; press **Stop** to end a run. If the same call fails twice, the model is told to stop repeating it, and after 3 failed calls in a row the plugin stops (**Failed tool calls before stopping** in settings).
- **Show recent tool calls** (command palette) lists the last 100 calls with their arguments and results, with a Copy button.

## Letting the model make changes
Tick **Allow edits** in the chat panel (or in settings) to let the model use the tools for notes, folders, canvases and bases listed above.

With **Ask before each edit** on (the default), every change opens a preview for you to Apply or Reject. **Apply all for this answer** accepts the rest of that answer's changes too. Each applied change shows in the chat with an **Undo** button (and **Open** where there's a file). Undo leaves alone anything that was changed again afterwards. The model can't delete notes or folders.

Editing works best with a model that supports tool calling, e.g. `qwen3`, `llama3.1`, `mistral-nemo` or `qwen2.5`. Models without it can still use the tools: they're told to write the call as JSON, and the plugin runs it. Smaller models (under ~7B) often fumble edits; `qwen3:8b` or larger works noticeably better. Examples:
- "Add 'buy milk' to the Shopping section of my Todo note"
- "Set status to done on every note in Projects/Finished" (uses `set_note_properties`)
- "Make a base that shows my project notes grouped by status"
- "Create a folder Archive/2025 and move the Old folder into it"
- "Make a canvas of my homelab notes, grouped by hardware and services"

**Context window and caching:** the default context window is 16,384 tokens; a setting still at the old default of 8,192 is raised once. The model doesn't remember earlier requests, so the instructions and tools are part of every request (once each, never repeated). Ollama doesn't redo work for an unchanged start of a prompt, though: the plugin keeps the instructions and tools at the start and unchanged, and **Keep model loaded** (default 30 minutes) keeps that cache, so they're only processed for the first message. If a long conversation gets close to the context window, older messages are dropped first, so the instructions and tools always stay in.

**Tool format and size:** under **Editing → Tool format** in settings you choose how the tools reach the model:
- **Functions** (default): the model's built-in tool calling, about 3,000 tokens for all tools, including an example for each. Models without tool calling automatically get the compact list instead.
- **Compact list**: a written list, and the model replies with JSON. About 1,800 tokens, and works with any model, but some models call tools less reliably this way.

Settings shows the current cost next to **Tool list**. Turning off tool groups you don't use makes it smaller still.

## If the model won't use its tools
Small local models sometimes write a tool call as text, or say "I've added it" without doing anything. The plugin helps with this:
- Tool calls written into the reply (as `<tool_call>` tags, `[TOOL_CALLS]`, JSON, and similar) are picked up and run.
- If the model claims a change without using a tool, the claim is struck through and the model is asked once to actually do it. If it still doesn't, you get a message that nothing was changed.
- With **Allow edits** off, the model is told it can't edit, and you're warned if it claims it did.
- If a conversation gets too long for Ollama's **Context window** (`num_ctx`), older messages are left out so the instructions and tools aren't cut off. Long notes read by the model are shortened to fit.

If it still struggles: use a model with good tool support (`qwen3:8b` or larger works well), raise **Context window** (default 32768) if you have the memory, lower **Excerpts per question**, or start a **New chat**.

## Commands
- **Open chat**
- **Update index (changed notes only)** — normally not needed: with **Keep index up to date automatically** on (the default), new and changed files are indexed by themselves.
- **Rebuild index from scratch** — use after changing chunk size.
- **Stop indexing** — stops a running build or update (also the **Stop** button in the progress notice). What was indexed is kept; **Update index** continues from there.
- **Show the tools the model can use** — the full tool list with every parameter.
- **Show recent tool calls** — the last 100 tool calls with arguments and results, to see what went wrong.
- **Selection: Ask about selection / Explain / Summarize / Find related notes / Rewrite selection…** — for selected text in a note (also in the right-click menu).

## API keys
API keys for other model servers are kept in Obsidian's secure storage (Obsidian 1.11.4 or later): on this device, outside your vault, so they don't travel with vault sync or backups. Enter the key again on each device. A key saved by an older version is moved there automatically when the plugin loads; if that fails, it stays in `data.json` and **Move to secure storage** appears next to it. On older Obsidian versions keys are stored unencrypted in `data.json`.

## Development
The source is in `src/` (ES modules); `main.js` is generated from it.
```
npm install
npm run build     # src/ → main.js
npm run dev       # rebuild on change
npm test          # unit tests (node:test)
npm run check     # type check (TypeScript over JSDoc)
npm run bench     # retrieval benchmark on bench/vault (needs Ollama + nomic-embed-text; --fake without)
```
To release: `npm version x.y.z` (updates `manifest.json` and `versions.json`), add a `## x.y.z` section to `CHANGELOG.md`, then push the tag or run the Release workflow on `main`: it attaches the zip plus `main.js`, `manifest.json` and `styles.css` (BRAT and the community plugin list use the loose files).

## Tips
- Exclude folders like `Templates` or archives in settings.
- Answers get better with a bigger context window (`num_ctx`) and more excerpts, at the cost of speed and memory.
- Ollama on another machine (e.g. a home server): set the URL to `http://<server-ip>:11434` and start Ollama there with `OLLAMA_HOST=0.0.0.0`.
- If replies arrive all at once instead of streaming, Ollama is blocking the browser origin; set `OLLAMA_ORIGINS=app://obsidian.md*` (or `*`) and restart Ollama. The plugin still works without it.
