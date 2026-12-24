// Markdown <-> block model. Kept DOM-free so it can be tested with plain Node.
// A block is { type, text (inline markdown), indent, checked?, lang?, rows?, orig? }.
// Text is one line, except in code and callouts.
// Types: p h1 h2 h3 ul ol todo quote callout code table divider image
//
// parse() records where each block came from in `orig`. serialize() writes a block back
// exactly as it stood in the file unless the block changed, so opening a page never
// reformats it and an edit only rewrites the block it touched.
(function (exports) {
  const LIST = new Set(['ul', 'ol', 'todo']);
  let seq = 0;

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
  }

  // What a block says, whatever it looked like in the file.
  function key(b) {
    return JSON.stringify([b.type, b.text || '', LIST.has(b.type) ? b.indent || 0 : 0, b.type === 'todo' && !!b.checked,
      b.type === 'callout' && (b.kind || 'NOTE'), b.lang || '', b.rows || 0]);
  }
  // True while a block is the kind of block, at the depth, it was in the file.
  const still = b => !!b.orig && b.orig.type === b.type && b.orig.indent === (b.indent || 0);

  const IMAGE = /^!\[([^\]]*)\]\(\s*(?:<([^<>]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\s*\)$/;
  function imageParts(text) {
    const m = text.match(IMAGE);
    return m && { alt: m[1], src: m[2] || m[3] };
  }

  function parse(md) {
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    const numbered = []; // per indent level: the numbered item the next one follows
    let blank = [];      // blank lines since the previous block
    let i = 0, pre;
    seq++;               // a hole in the numbering, so blocks from two parses are never neighbours

    // Reads the block that starts at line i and leaves i on the last line it used.
    function next() {
      const line = lines[i], t = line.trim();
      const indent = Math.min(6, Math.floor(line.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length / 2));
      let m;

      if ((m = t.match(/^(`{3,}|~{3,})(.*)$/)) && !(m[1][0] === '`' && m[2].includes('`'))) {
        const close = new RegExp('^\\s*' + m[1][0] + '{' + m[1].length + ',}\\s*$');
        const code = [];
        let j = i + 1;
        while (j < lines.length && !close.test(lines[j])) code.push(lines[j++]);
        // A fence nobody closed runs to the end of the file; trailing blank lines are not code.
        if (j === lines.length) while (code.length && !code[code.length - 1].trim()) code.pop();
        i = j < lines.length ? j : i + code.length;
        return { type: 'code', lang: m[2].trim(), text: code.join('\n') };
      }
      if (t.startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const rows = [splitRow(t)];
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(splitRow(lines[i++]));
        i--;
        const w = Math.max(...rows.map(r => r.length));
        rows.forEach(r => { while (r.length < w) r.push(''); });
        return { type: 'table', rows };
      }
      if ((m = t.match(/^>\s*\[!(\w+)\]/))) {
        const body = [];
        while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) body.push(lines[++i].trim().replace(/^>\s?/, ''));
        return { type: 'callout', kind: m[1].toUpperCase(), text: body.join('\n') }; // one line of text per line
      }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return { type: 'divider' };

      // One-line blocks. Markers are matched with the trailing space kept, so an empty item
      // ("- ") stays an item while a paragraph that is only "-" stays a paragraph.
      const r = line.trimStart();
      const one = (b, raw) => {
        pre = line.slice(0, line.length - raw.length);
        b.text = raw.trimEnd();
        return b;
      };
      if ((m = r.match(/^(#{1,6})\s+(.*)$/))) return one({ type: 'h' + Math.min(3, m[1].length) }, m[2]);
      if ((m = r.match(/^[-*+]\s+\[([ xX])\]\s?(.*)$/))) return one({ type: 'todo', checked: m[1] !== ' ', indent }, m[2]);
      if ((m = r.match(/^[-*+]\s+(.*)$/))) return one({ type: 'ul', indent }, m[1]);
      if ((m = r.match(/^\d+[.)]\s+(.*)$/))) return one({ type: 'ol', indent }, m[1]);
      if ((m = r.match(/^>\s?(.*)$/))) return one({ type: 'quote' }, m[1]);
      if (IMAGE.test(r.trimEnd())) return one({ type: 'image' }, r);
      return one({ type: 'p' }, r);
    }

    for (; i < lines.length; i++) {
      if (!lines[i].trim()) { blank.push(lines[i]); continue; }
      const start = i;
      pre = null;
      const b = next();
      const o = b.orig = {
        src: lines.slice(start, i + 1).join('\n'),            // the block as written
        pre,                                                  // one-line blocks: indentation and marker
        sep: (blocks.length ? '\n' : '') + blank.map(l => l + '\n').join(''), // what stood before it
        head: !blocks.length,
        seq: seq++,
        type: b.type,
        indent: b.indent || 0,
      };
      if (b.type === 'ol') {
        numbered.length = o.indent + 1;
        o.n = parseInt(o.src.trim(), 10);
        if (numbered[o.indent]) o.after = numbered[o.indent].seq;
        else o.first = true;
        numbered[o.indent] = o;
      } else if (!LIST.has(b.type)) numbered.length = 0;
      o.key = key(b);
      blocks.push(b);
      blank = [];
    }
    if (blocks.length) blocks[blocks.length - 1].orig.tail = blank.length ? '\n' + blank.join('\n') : '';
    return blocks;
  }

  // A block written from scratch. Where the block was edited in place it still borrows what
  // the editor does not show: the table's alignment row, the fence, the callout's first line.
  function serializeBlock(b, olNum) {
    const pad = '  '.repeat(b.indent || 0);
    const o = b.orig && b.orig.type === b.type ? b.orig : null;
    switch (b.type) {
      case 'h1': return '# ' + b.text;
      case 'h2': return '## ' + b.text;
      case 'h3': return '### ' + b.text;
      case 'ul': return pad + '- ' + b.text;
      case 'ol': return pad + olNum + '. ' + b.text;
      case 'todo': return pad + '- [' + (b.checked ? 'x' : ' ') + '] ' + b.text;
      case 'quote': return '> ' + b.text;
      case 'callout': {
        const kind = b.kind || 'NOTE';
        const first = o ? o.src.split('\n')[0].trim() : '';
        const m = first.match(/\[!(\w+)\]/);
        const body = b.text.split('\n').map(l => l ? '> ' + l : '>').join('\n');
        return (m && m[1].toUpperCase() === kind ? first : '> [!' + kind + ']') + '\n' + (b.text ? body : '> ');
      }
      case 'divider': return '---';
      case 'code': {
        const m = o && o.src.match(/^\s*(`{3,}|~{3,})/);
        const fence = m ? m[1] : '```';
        return fence + (b.lang || '') + '\n' + b.text + '\n' + fence;
      }
      case 'table': {
        const cell = c => ' ' + c.replace(/\|/g, '\\|').replace(/\n/g, ' ') + ' ';
        const row = r => '|' + r.map(cell).join('|') + '|';
        const [head, ...rest] = b.rows;
        const was = o ? o.src.split('\n')[1].trim() : '';
        const rule = was && splitRow(was).length === head.length ? was : '|' + head.map(() => ' --- ').join('|') + '|';
        return [row(head), rule, ...rest.map(row)].join('\n');
      }
      default: return b.text;
    }
  }

  function serialize(blocks) {
    let out = '', last = null;
    const counters = []; // per indent level: { num, o } of the latest numbered item
    blocks.forEach((b, i) => {
      // Empty paragraphs are spacing in the editor; Markdown has no way to store them.
      if (b.type === 'p' && !b.text.trim()) return;
      const o = b.orig, prev = blocks[i - 1];
      let num = 0;
      if (b.type === 'ol') {
        const lvl = b.indent || 0;
        counters.length = lvl + 1;
        const c = counters[lvl], oo = o && o.type === 'ol' ? o : null;
        // A list that is still as it was in the file keeps its numbers, so one that starts
        // at 5 stays there. From the first new, moved or removed item on, it counts up by one.
        if (!c) num = oo && oo.first ? oo.n : 1;
        else num = oo && c.o && oo.after === c.o.seq && c.num === c.o.n ? oo.n : c.num + 1;
        counters[lvl] = { num, o: oo };
      } else if (!LIST.has(b.type)) counters.length = 0;

      let text;
      if (o && o.key === key(b) && (b.type !== 'ol' || num === o.n)) text = o.src;
      else if (o && o.pre != null && still(b)) {
        // An edited line keeps the indentation and marker it had in the file.
        const mark = b.type === 'ol' ? o.pre.replace(/\d+/, num)
          : b.type === 'todo' ? o.pre.replace(/\[.\]/, b.checked ? '[x]' : '[ ]') : o.pre;
        text = mark + b.text;
      } else text = serializeBlock(b, num);

      // Same-kind or nested list items stay tight; anything else gets a blank line.
      const tight = prev && LIST.has(prev.type) && LIST.has(b.type) && (prev.type === b.type || b.indent || prev.indent);
      // Two blocks that are still neighbours, as in the file, keep the lines they had between them.
      const kept = prev && still(prev) && still(b) && o.seq === prev.orig.seq + 1;
      if (last) out += kept ? o.sep : tight ? '\n' : '\n\n';
      else if (o && o.head) out += o.sep;
      out += text;
      last = b;
    });
    if (!last) return '';
    return out + (last.orig && last.orig.tail != null ? last.orig.tail : '\n');
  }

  // Inline markdown -> HTML for display.
  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  const ADDRESS = /https?:\/\/[^\s<\u0000]+/g;
  function splitAddress(found) {
    let url = found;
    for (;;) {
      const unopened = url.endsWith(')') && url.split(')').length > url.split('(').length;
      const entity = /&\w+;$/.test(url);
      const end = unopened ? 1
        : entity ? (url.match(/(&quot;|&gt;)$/) || [''])[0].length
        : (url.match(/[.,:;!?'*_~]$/) || [''])[0].length;
      if (!end) return [url, found.slice(url.length)];
      url = url.slice(0, -end);
    }
  }
  function inlineToHtml(md) {
    // Finished pieces are parked behind a placeholder so the later rules cannot touch them.
    const held = [];
    const hold = html => '\u0000' + (held.push(html) - 1) + '\u0000';
    const back = s => s.replace(/\u0000(\d+)\u0000/g, (_, n) => back(held[n] || ''));
    const s = esc(md)
      .replace(/`([^`]+)`/g, (_, c) => hold('<code>' + c + '</code>'))
      // Images are shown as written.
      .replace(/!\[[^\]]*\]\([^)]*\)/g, m => hold(m))
      .replace(/\[\[([^[\]|\u0000]+)(?:\|([^[\]\u0000]+))?\]\]/g, (_, page, label) =>
        hold(`<a data-page="${page}">${label || page}</a>`))
      // Only web and mail links open. Any other target (a file, another app) is carried in
      // data-href: it does nothing when clicked and is written back unchanged.
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) =>
        hold(`<a ${/^(https?:|mailto:)/i.test(u) ? '' : 'data-'}href="${u}">`) + t.replace(ADDRESS, a => hold(a)) + '</a>')
      .replace(ADDRESS, found => {
        const [url, rest] = splitAddress(found);
        return (/:\/\/.+/.test(url) ? hold(`<a data-bare href="${url}">${url}</a>`) : url) + rest;
      })
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, '$1<i>$2</i>')
      .replace(/(^|\W)_(?!\s)(.+?)_(?!\w)/g, '$1<i>$2</i>')
      .replace(/~~(.+?)~~/g, '<s>$1</s>');
    return back(s);
  }

  exports.MD = { parse, serialize, key, inlineToHtml, imageParts, esc, LIST };
})(typeof module !== 'undefined' ? module.exports : window);
