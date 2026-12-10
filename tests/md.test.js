// Round-trip check for the Markdown parser/serializer. Run: node tests/md.test.js
const assert = require('assert');
const { MD } = require('../ui/md.js');

const doc = `# Title

Some **bold** and *italic* and \`code\` and [link](https://x.com).

- one
  - nested
- two

1. first
2. second

- [ ] todo
- [x] done

> a quote

> [!NOTE]
> callout text

> [!WARNING]
> careful here

---

\`\`\`rust
fn main() {
    println!("hi");
}
\`\`\`

| A | B \\| pipe |
| --- | --- |
| 1 | 2 |
`;

const blocks = MD.parse(doc);
assert.deepStrictEqual(blocks.map(b => b.type),
  ['h1', 'p', 'ul', 'ul', 'ul', 'ol', 'ol', 'todo', 'todo', 'quote', 'callout', 'callout', 'divider', 'code', 'table']);
assert.strictEqual(blocks[3].indent, 1);
assert.strictEqual(blocks[8].checked, true);
assert.strictEqual(blocks[10].kind, 'NOTE');
assert.strictEqual(blocks[11].kind, 'WARNING');
assert.strictEqual(blocks[13].lang, 'rust');
assert.deepStrictEqual(blocks[14].rows, [['A', 'B | pipe'], ['1', '2']]);
assert.strictEqual(MD.serialize(blocks), doc, 'round trip must be lossless');
// Blocks made in the editor carry no `orig`. They are written in the same form.
assert.strictEqual(MD.serialize(blocks.map(({ orig, ...b }) => b)), doc);

// A page that is opened and saved without an edit comes back byte for byte, whoever wrote it.
// The iOS parser must pass the same samples: tests/ios-md/main.swift.
const asWritten = require('./as-written.json');
for (const src of asWritten) assert.strictEqual(MD.serialize(MD.parse(src)), src);

// An edit rewrites its own block only, and that block keeps the marker it had in the file.
const edit = (src, at, change) => {
  const bs = MD.parse(src);
  change(bs[at], bs);
  return MD.serialize(bs);
};
assert.strictEqual(edit('---\ntitle: A\n---\n\ntext\n', 3, b => { b.text = 'new'; }), '---\ntitle: A\n---\n\nnew\n');
assert.strictEqual(edit('one\ntwo\nthree\n', 1, b => { b.text = '2'; }), 'one\n2\nthree\n');
assert.strictEqual(edit('#### Deep\n\ntext\n', 0, b => { b.text = 'Deeper'; }), '#### Deeper\n\ntext\n');
assert.strictEqual(edit('* a\n* b\n', 1, b => { b.text = 'c'; }), '* a\n* c\n');
assert.strictEqual(edit('- a\n\t- [ ] b\n', 1, b => { b.checked = true; }), '- a\n\t- [x] b\n');
assert.strictEqual(edit('5. a\n6. b\n', 1, b => { b.text = 'c'; }), '5. a\n6. c\n');
assert.strictEqual(edit('| A | B |\n| :-- | --: |\n| 1 | 2 |\n', 0, b => { b.rows[1][0] = '9'; }), '| A | B |\n| :-- | --: |\n| 9 | 2 |\n');
assert.strictEqual(edit('~~~js\na\n~~~\n', 0, b => { b.text = 'b'; }), '~~~js\nb\n~~~\n');
assert.strictEqual(edit('> [!NOTE] Title\n> a\n', 0, b => { b.text = 'b'; }), '> [!NOTE] Title\n> b\n');
// A callout keeps its lines when one of them is edited.
assert.strictEqual(MD.parse('> [!TIP]\n> one\n>\n> - two\n')[0].text, 'one\n\n- two');
assert.strictEqual(edit('> [!TIP]\n> one\n>\n> - two\n', 0, b => { b.text = 'one!\n\n- two'; }), '> [!TIP]\n> one!\n>\n> - two\n');
// A block that became another kind of block, or is new, gets the usual blank line around it.
assert.strictEqual(edit('one\ntwo\n', 1, b => { b.type = 'h2'; }), 'one\n\n## two\n');
assert.strictEqual(edit('one\ntwo\n', 0, (b, bs) => { bs.splice(1, 0, { type: 'p', text: 'new' }); }), 'one\n\nnew\n\ntwo\n');
// A rearranged list counts from 1 again.
assert.strictEqual(edit('1. a\n2. b\n3. c\n', 0, (b, bs) => { bs.push(bs.shift()); }), '1. b\n2. c\n3. a\n');
assert.strictEqual(edit('5. a\n6. b\n7. c\n', 0, (b, bs) => { bs.shift(); }), '1. b\n2. c\n');

// An empty item is an item. A paragraph that is only a marker is a paragraph.
assert.deepStrictEqual(MD.parse('- \n-\n# \n#\n1. \n1.\n').map(b => b.type + ':' + b.text), ['ul:', 'p:-', 'h1:', 'p:#', 'ol:', 'p:1.']);

const html = MD.inlineToHtml('a **b** *c* `<x>` ~~d~~ [e](javascript:void)');
// A target that is not a web or mail address is kept, in an attribute that cannot be clicked.
assert.strictEqual(html, 'a <b>b</b> <i>c</i> <code>&lt;x&gt;</code> <s>d</s> <a data-href="javascript:void">e</a>');
// Addresses keep their _ and * instead of turning into italics.
assert.strictEqual(MD.inlineToHtml('[s](./a/_b_.md) ![i](p/_x_.png) https://x.com/_y_/z *it*'),
  '<a data-href="./a/_b_.md">s</a> ![i](p/_x_.png) https://x.com/_y_/z <i>it</i>');
assert.strictEqual(MD.inlineToHtml('[x](https://a.com/_foo_/b) **https://a.com**'), '<a href="https://a.com/_foo_/b">x</a> <b>https://a.com</b>');
console.log('md ok');
