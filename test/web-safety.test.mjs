import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KnownUrls, linksInHtml, safeAnswerMarkdown, urlsInText } from '../src/web-safety.js';
import { isLocalUrl } from '../src/providers.js';
import { parseNumber, replaceCitations } from '../src/helpers.js';

test('known addresses: from user text, compared without scheme, fragment and trailing slash', () => {
  const k = new KnownUrls();
  k.addUserText('Read https://a.com/x?q=1, (see [b](https://b.org/p)) and example.com/docs.');
  for (const u of ['https://a.com/x?q=1', 'http://a.com/x?q=1#top', 'https://b.org/p/', 'https://example.com/docs']) assert.ok(k.has(u), u);
  for (const u of ['https://a.com/x?q=2', 'https://a.com/', 'https://evil.com/?d=secret', 'https://secret@a.com/x?q=1', 'nonsense', 'ftp://a.com/x?q=1']) assert.ok(!k.has(u), u);
  k.addTranscript([{ role: 'assistant', sources: [{ url: 'https://c.net/1' }] }]);
  assert.ok(k.has('https://c.net/1'));
  assert.ok(urlsInText('mail me@corp.com').every((u) => !u.includes('corp.com')));
  assert.deepEqual(linksInHtml('<a class=x href="/p?a=1&amp;b=2">x</a>', 'https://s.com/dir/'), ['https://s.com/p?a=1&b=2']);
});

test('answers: unknown pictures and HTML attributes are defused', () => {
  const clean = (md) => safeAnswerMarkdown(md, (u) => u === 'https://ok.com/a.png');
  assert.equal(clean('![x](https://ok.com/a.png) ![y](img/local.png) ![[embed.png]]'), '![x](https://ok.com/a.png) ![y](img/local.png) ![[embed.png]]');
  assert.equal(clean('![x](https://evil.com/?d=secret)'), '[x](https://evil.com/?d=secret)');
  assert.equal(clean('![](https://evil.com/?d=1)'), '[picture](https://evil.com/?d=1)');
  // Nothing that could load may survive, whatever it hides behind.
  const bad = '<img src="https://evil.com/?d=1">';
  for (const md of [
    bad, `text ${bad}`, `\\${bad}`, `- a\n  \`\`\`\n${bad}`, `$$\n\`\`\`\n$$\n${bad}`, `%%\n\`\`\`\n%%\n${bad}`, `<div>\n\`${bad}\`\n</div>`,
    `<pre>\n\n\`${bad}\`\n</pre>`, `<br>\n\`\`\`\n${bad}\n\`\`\``, `\`\n${bad} \``, `| \` | ${bad} \` |`, `$\`$ ${bad} \``, `[[\`]] ${bad} \``,
    `x \`a\n\` ${bad} \``, `\`\`\`\ncode\n\`\`\`\n${bad}`, '<div style="background:url(https://evil.com)">', '<style>', '<svg/onload=x>',
  ]) assert.ok(!/<(img|style|svg)|<div s/.test(clean(md)), JSON.stringify(clean(md)));
  for (const md of ['![a][r]\n\n[r]: https://evil.com/x', '![a](//evil.com/x)', '![a](https&#58;//evil.com/x)', '![a](\\\\evil.com/x)', '![a [b]](https://evil.com/x)', '![a](https://evil.com/x']) assert.ok(!clean(md).includes('!['), clean(md));
  // Ordinary code and text stay as they are.
  for (const md of [`Use \`${bad}\` here`, `\`\`\`html\n${bad}\n\`\`\``, '```\n`${x}` ![a](https://x.y/z)\n```', 'a < b, <https://x.com/a>, H<sub>2</sub>O']) assert.equal(clean(md), md);
});

test('local addresses in disguise', () => {
  for (const u of ['http://localhost./', 'http://[::ffff:127.0.0.1]:8080/', 'http://[::ffff:192.168.1.1]/', 'http://[::]/']) assert.ok(isLocalUrl(u), u);
  assert.ok(!isLocalUrl('http://[::ffff:8.8.8.8]/'));
});

test('number settings accept 0; empty, invalid and too small fall back', () => {
  assert.equal(parseNumber('0', 0.3), 0);
  assert.equal(parseNumber('', 0.3), 0.3);
  assert.equal(parseNumber('x', 5), 5);
  assert.equal(parseNumber('-1', 30, -1), -1);
  assert.equal(parseNumber('0', 32768, 512), 32768);
});

test('grouped citations are replaced as one', () => {
  assert.equal(replaceCitations('a [1, 3] b [2-3] c [9]', (n) => (n[0] === 9 ? null : `(${n.join('+')})`)), 'a (1+3) b (2+3) c [9]');
});

test('answers: code that another plugin would run is only shown', () => {
  const clean = (md) => safeAnswerMarkdown(md, () => false);
  assert.equal(clean('```dataviewjs\ndv.pages()\n```'), '```js\ndv.pages()\n```');
  const open = /^(?:[\s>]|[-*+] |\d+[.)] |\[\^1\]:)*[`~]{3,}[ \t]*([^\s`]+)/gm;
  for (const md of [
    '```dataviewjs\nx\n```', '~~~dataviewjs\nx\n~~~', '~~~ dataviewjs `\nx\n~~~', '````  DataviewJS a b\nx\n````', '> ```dataviewjs\n> x\n> ```', '> [!note]\n> > ```dataviewjs\n> > x',
    '- ```dataviewjs\n  x\n  ```', '1. a\n\n    ```dataviewjs\n    x\n    ```', '- > ```js-engine\n', '[^1]: ```dataviewjs\n    x', '\t```tasks\nx', '```dataview&#106;s\nx\n```', '```dataview\\js\nx\n```',
    '<div>\n```dataviewjs\nx\n```', '$$\n```dataviewjs\nx\n```', '```\na\n```\n```dataviewjs\nx\n```', '`\n```dataviewjs\nx\n```', '```dataviewjs:x\nx',
  ]) {
    const langs = [...clean(md).matchAll(open)].map((m) => m[1]);
    assert.ok(langs.length && langs.every((l) => l === 'js' || l === 'text'), JSON.stringify(clean(md)));
  }
  for (const md of ['`$= dv.x`', '``  $= x``', '`\n$= x`', '> `\n> $= x`', '```\n$= x\n```', 'a\n\n    $= x', '-     $= x', '$ `$= x`', '<code>$= x</code>', '<code>&#36;= x</code>']) {
    assert.ok(!/(^|`|<code>)[\s>-]*(\$|&#36;)=/m.test(clean(md)), JSON.stringify(clean(md)));
  }
  // The rest stays exactly as it is.
  for (const md of ['```cpp\nint a;\n```', '```hlsl\nfloat4 a;\n```', '```js {1,2}\nx\n```', '```mermaid\ngraph TD\n```', '```\nplain\n```', '```dataview\nLIST\n```', 'use ```foo bar``` here',
    '````md\n```dataviewjs\nx\n```\n````', 'cost is $5 = five', 'x $a=b$ y', '~~gone~~']) assert.equal(clean(md), md);
});
