/* ------------------------------ vault tools ----------------------------- */

/* ---------------------------- tool definitions --------------------------- */
// Single source of truth for the model's tools. Kept deliberately terse: every token here is
// sent with every message. Parameters without a description are meant to be self-explanatory.

export const S = (description) => (description ? { type: 'string', description } : { type: 'string' });

export const I = (description) => (description ? { type: 'integer', description } : { type: 'integer' });

export const Num = () => ({ type: 'number' });

export const Bool = (description) => (description ? { type: 'boolean', description } : { type: 'boolean' });

export const Arr = (items, description) => (description ? { type: 'array', items, description } : { type: 'array', items });

export const Enum = (values) => ({ type: 'string', enum: values });

export const Obj = (description) => ({ type: 'object', description });

export const STR = { type: 'string' };

export function tool(name, description, properties, required = []) {
  const parameters = { type: 'object', properties };
  if (required.length) parameters.required = required;
  return { type: 'function', function: { name, description, parameters } };
}

export const ID = 'id like "a3f9c2", or the card text/group name';

/** Add a short example call to a tool's description; examples cut down malformed calls a lot. */
export function withExample(def, example) {
  def.function.description += ` Example: ${JSON.stringify(example)}`;
  return def;
}

export const READ_TOOLS = [
  withExample(tool('search_vault', 'Search notes, canvases and PDFs by meaning and keywords; returns paths and snippets. Optional filters narrow it down', {
    query: S('Keywords or a question'),
    folder: S('Only in this folder'),
    tag: S('Only notes with this tag'),
    after: S('Modified after: 2024-05-01 or 7d/2w/3m'),
    before: S(),
    property: Obj('Only notes whose properties match, e.g. {"status": "active"}'),
  }, ['query']), { query: 'project deadlines', folder: 'Work' }),
  withExample(tool('read_note', 'Read a note, canvas (shows card ids), base (YAML) or PDF', {
    path: S('Vault path, e.g. "Projects/Plan.md"'), start: I('Character to continue from, when the note was cut off'),
  }, ['path']), { path: 'Projects/Plan.md' }),
  withExample(tool('list_notes', 'List the folders and files inside a folder', {
    folder: S('Folder path; "" for the whole vault'),
  }), { folder: 'Projects' }),
];

export const WRITE_TOOLS = [
  // ---- notes
  withExample(tool('create_note', 'Create a new note (fails if it exists)', {
    path: S('New path incl. folder, e.g. "Ideas/Garden.md"'), content: S('Full Markdown'),
  }, ['path', 'content']), { path: 'Ideas/Garden.md', content: '# Garden\n- tomatoes' }),
  withExample(tool('replace_in_note', 'Replace text in a note', {
    path: S(), find: S('Exact current text, copied from read_note; must occur once'), replace: S('New text; "" deletes'),
  }, ['path', 'find', 'replace']), { path: 'Todo.md', find: '- eggs', replace: '- eggs (bought)' }),
  withExample(tool('append_to_note', 'Add text at the end of a note, or at the end of a heading\'s section', {
    path: S(), content: S('Markdown to add'), heading: S('Heading text without #'),
  }, ['path', 'content']), { path: 'Todo.md', content: '- milk', heading: 'Shopping' }),
  withExample(tool('overwrite_note', 'Replace a whole note (only for big rewrites)', {
    path: S(), content: S('Complete new Markdown'),
  }, ['path', 'content']), { path: 'Draft.md', content: '# Draft\nNew text' }),
  withExample(tool('set_note_properties', 'Set or remove frontmatter properties; the rest of the note stays', {
    path: S(), properties: Obj('Property → value'), remove: Arr(STR, 'Property names to delete'),
  }, ['path']), { path: 'Projects/Plan.md', properties: { status: 'done', tags: ['project'] } }),
  withExample(tool('move_note', 'Rename or move a note, canvas, base or PDF; links update', {
    path: S('Current path'), new_path: S('Full new path incl. folder and extension'),
  }, ['path', 'new_path']), { path: 'Inbox/Idea.md', new_path: 'Projects/Idea.md' }),

  // ---- folders
  withExample(tool('create_folder', 'Create a folder (and missing parents)', {
    path: S('Folder path'),
  }, ['path']), { path: 'Projects/2026' }),
  withExample(tool('move_folder', 'Rename or move a folder with its contents; links update', {
    path: S('Current folder path'), new_path: S('Full new folder path'),
  }, ['path', 'new_path']), { path: 'Old', new_path: 'Archive/Old' }),

  // ---- canvases
  withExample(tool('create_canvas', 'Create a new canvas, optionally with groups and cards (laid out automatically)', {
    path: S('e.g. "Maps/Home.canvas"'),
    groups: Arr(STR, 'Group names'),
    cards: Arr({
      type: 'object',
      properties: { text: S('Card text'), note: S('Note/image/PDF path'), url: S('Web address'), group: S('A name from groups'), connect_from: I('Number of an earlier card (1 = first) to draw an arrow from'), connection_label: S('Arrow text') },
    }, 'Each card has one of text, note or url'),
  }, ['path']), { path: 'Home.canvas', groups: ['Ideas'], cards: [{ text: 'Plant herbs', group: 'Ideas' }, { note: 'Garden.md', connect_from: 1 }] }),
  withExample(tool('add_canvas_card', 'Add one card to a canvas: give text, note or url', {
    path: S(), text: S('Card text'), note: S('Note/image/PDF path'), url: S('Web address'), group: S('Group: ' + ID), connect_from: S('Arrow from card: ' + ID), connection_label: S('Arrow text'),
  }, ['path']), { path: 'Home.canvas', text: 'Water plants', group: 'Ideas' }),
  withExample(tool('add_canvas_group', 'Add a group, empty or drawn around existing cards', {
    path: S(), label: S('Group name'), cards: Arr(STR, 'Cards inside: ' + ID), color: S('"1"-"6", "#hex" or "none"'),
  }, ['path', 'label']), { path: 'Home.canvas', label: 'Done', cards: ['a3f9c2'] }),
  withExample(tool('edit_canvas_card', 'Change a card\'s text/note/url, a group\'s label, or a color', {
    path: S(), card: S(ID), text: S('New text (text cards)'), note: S('New path (note cards)'), url: S('New address (link cards)'), label: S('New name (groups)'),
    color: S('"1" red, "2" orange, "3" yellow, "4" green, "5" cyan, "6" purple, "#hex" or "none"'),
  }, ['path', 'card']), { path: 'Home.canvas', card: 'a3f9c2', text: 'Water plants daily' }),
  withExample(tool('move_canvas_card', 'Move a card or group: into a group, next to a card, out of its group, or to x,y', {
    path: S(), card: S(ID), group: S('Target group: ' + ID), next_to: S('Card to go beside: ' + ID),
    side: Enum(['right', 'left', 'above', 'below']), out_of_group: Bool('true = take it out of its group'), x: Num(), y: Num(),
  }, ['path', 'card']), { path: 'Home.canvas', card: 'Water plants', group: 'Done' }),
  withExample(tool('connect_canvas_cards', 'Draw or relabel an arrow from one card to another; remove: true deletes it', {
    path: S(), from: S(ID), to: S(ID), label: S('Arrow text'), remove: Bool('true = delete the arrow'),
  }, ['path', 'from', 'to']), { path: 'Home.canvas', from: 'a3f9c2', to: 'b71e04', label: 'next' }),
  withExample(tool('delete_canvas_card', 'Delete a card and its arrows; for a group only the frame (its cards stay)', {
    path: S(), card: S(ID),
  }, ['path', 'card']), { path: 'Home.canvas', card: 'a3f9c2' }),

  // ---- bases
  withExample(tool('save_base', 'Create a base (.base: a live table/cards/list of notes matching filters) or update one; given parts replace those parts', {
    path: S('e.g. "Projects.base"'),
    filters: Arr(STR, 'Expressions, e.g. file.hasTag("project"), file.inFolder("Projects"), status != "done"'),
    match: Enum(['all', 'any']),
    views: Arr({
      type: 'object',
      properties: { type: Enum(['table', 'cards', 'list']), name: S(), order: Arr(STR, 'Columns: file.name, a property name, or formula.x'), filters: Arr(STR), group_by: S('Property'), limit: { type: 'integer' } },
      required: ['type', 'name'],
    }),
    formulas: Obj('Name → expression, used as formula.name'),
    content: S('Complete .base YAML instead of the parts'),
  }, ['path']), { path: 'Projects.base', filters: ['file.inFolder("Projects")'], views: [{ type: 'table', name: 'All', order: ['file.name', 'status'] }] }),
];

export const toolDef = (name) => [READ_TOOLS, WEB_TOOLS, WRITE_TOOLS].map((list) => list.find((t) => t.function.name === name)).find(Boolean) || null;

/** Which settings toggle each write tool belongs to. */
export const TOOL_GROUPS = {
  create_note: 'notes', replace_in_note: 'notes', append_to_note: 'notes', overwrite_note: 'notes', set_note_properties: 'notes', move_note: 'notes',
  create_folder: 'folders', move_folder: 'folders',
  create_canvas: 'canvas', add_canvas_card: 'canvas', add_canvas_group: 'canvas', edit_canvas_card: 'canvas',
  move_canvas_card: 'canvas', connect_canvas_cards: 'canvas', delete_canvas_card: 'canvas',
  save_base: 'bases',
};

/* ------------------------------- web ------------------------------- */

export const WEB_TOOLS = [
  withExample(tool('web_search', 'Search the web; returns titles, addresses and snippets. images: true finds pictures instead', {
    query: S('Search terms'), images: Bool('true = image search'),
  }, ['query']), { query: 'obsidian bases formulas' }),
  withExample(tool('read_web_page', 'Read the text of a web page or online PDF (from web_search or the user)', {
    url: S('Full https:// address'), start: I('Character to continue from, when the page was cut off'),
  }, ['url']), { url: 'https://help.obsidian.md/bases' }),
  withExample(tool('view_web_image', 'Download an image from the web and look at it', {
    url: S('Image address (from web_search with images: true, or read_web_page)'), question: S('What to look for'),
  }, ['url']), { url: 'https://example.com/photo.jpg', question: 'What plant is this?' }),
];
