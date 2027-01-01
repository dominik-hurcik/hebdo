import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { webkit } from 'playwright';

const { CAL } = createRequire(import.meta.url)('../../ui/cal.js');
const here = import.meta.dirname, ui = path.join(here, '../../ui');
const { csp } = JSON.parse(fs.readFileSync(path.join(here, '../../tauri.conf.json'), 'utf8')).app.security;
const policy = Object.entries(csp).map(([k, v]) => `${k} ${v}`).join('; ');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(ui, name === '/' ? 'index.html' : name);
  if (!file.startsWith(ui) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-security-policy': policy });
  fs.createReadStream(file).pipe(res);
}).listen(0, '127.0.0.1');
await new Promise(r => server.on('listening', r));

const NOTES = { 'A.md': 'alpha text\n\nsecond\n', 'B.md': 'bravo text\n', 'Work/Plan.md': 'plan\n' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const today = CAL.dateKey(new Date()), daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return CAL.dateKey(d); };
const caretAt = (p, where) => p.evaluate(w => placeCaret(document.querySelector('.content'), w), where);
const show = (p, md) => p.evaluate(m => { render(m); snapshot(); }, md);
const markdown = p => p.evaluate(() => serializeDoc());
const html = p => p.evaluate(() => document.querySelector('.content').innerHTML);
const COMMAND = process.platform === 'darwin' ? 'Meta' : 'Control';

const tests = {
  async 'a poll that overlaps opening a page never mixes two pages'(p) {
    const got = await p.evaluate(async () => {
      delay = 60;
      const opening = openNote('B.md');
      await until(() => calls.some(c => c[0] === 'read_note' && c[1].path === 'B.md'));
      await pause(20);
      polls[0]();
      await opening;
      await pause(250);
      delay = 0;
      placeCaret(document.querySelector('.content'), 'end');
      document.execCommand('insertText', false, 'X');
      await until(() => disk['B.md'].includes('X'));
      return disk;
    });
    assert.equal(got['B.md'], 'bravo textX\n');
    assert.equal(got['A.md'], NOTES['A.md']);
  },
  async 'text survives a failed save, a page switch and a retry'(p) {
    const got = await p.evaluate(async () => {
      failWrites = true;
      placeCaret(document.querySelector('.content'), 'end');
      document.execCommand('insertText', false, ' NEW');
      await openNote('B.md');
      const other = editor.textContent, held = unsaved.get('A.md').md;
      await openNote('A.md');
      const back = editor.textContent;
      await openNote('B.md');
      failWrites = false;
      polls[0]();
      await until(() => disk['A.md'].includes('NEW'));
      return { other, held, back, disk, left: unsaved.size };
    });
    assert.equal(got.other, 'bravo text');
    assert.equal(got.back, 'alpha text NEWsecond');
    assert.equal(got.disk['A.md'], 'alpha text NEW\n\nsecond\n');
    assert.equal(got.left, 0);
  },
  async 'reopening unsaved text still notices an outside edit'(p) {
    const got = await p.evaluate(async () => {
      failWrites = true;
      placeCaret(document.querySelector('.content'), 'end');
      document.execCommand('insertText', false, ' NEW');
      await openNote('B.md');
      disk['A.md'] = 'from an agent\n';
      await openNote('A.md');
      polls[0]();
      await pause(50);
      failWrites = false;
      await until(() => disk['A.md'].includes('NEW'));
      return { base: calls.filter(c => c[0] === 'write_note').pop()[1].base, text: disk['A.md'], toast: document.querySelector('#toast').textContent };
    });
    assert.equal(got.base, NOTES['A.md']);
    assert.equal(got.text, 'alpha text NEW\n\nsecond\n');
    assert.match(got.toast, /also changed outside/);
  },
  async 'typing while another page loads is saved to the page it was typed in'(p) {
    for (const open of ["openNote('B.md')", 'openCalendarNote()', "openNote('Sketches/S.excalidraw')"]) {
      const got = await p.evaluate(async ([open, before]) => {
        disk['Sketches/S.excalidraw'] = '{}';
        disk[`Journal/${before}.md`] = '- [ ] call\n';
        await refreshTree(true);
        await openNote('A.md');
        delay = 60;
        const seen = calls.length, opening = eval(open);
        await until(() => calls.slice(seen).some(c => c[0] === 'read_note'));
        placeCaret(document.querySelector('.content'), 0);
        document.execCommand('insertText', false, '+');
        await opening;
        delay = 0;
        await pause(500);
        return { a: disk['A.md'], b: disk['B.md'], current };
      }, [open, daysAgo(3)]);
      assert.match(got.a, /^\++alpha text\n\nsecond\n$/);
      assert.notEqual(got.current, 'A.md');
      assert.equal(got.b, NOTES['B.md']);
    }
    assert.match(await p.evaluate(() => disk['A.md']), /^\+{3}alpha/);
  },
  async 'changing the notes folder saves into the old folder first'(p) {
    const got = await p.evaluate(async () => {
      placeCaret(document.querySelector('.content'), 'end');
      document.execCommand('insertText', false, ' NEW');
      document.querySelector('#set-root-btn').click();
      await until(() => root === 'new' && current === null);
      await pause(500);
      return { oldDisk, disk };
    });
    assert.equal(got.oldDisk['A.md'], 'alpha text NEW\n\nsecond\n');
    assert.deepEqual(got.disk, {});
  },
  async 'unsaved text reaches the backend at once and is released after the save'(p) {
    const got = await p.evaluate(async () => {
      placeCaret(document.querySelector('.content'), 'end');
      document.execCommand('insertText', false, '!');
      await pause(30);
      const first = { ...held }, before = disk['A.md'];
      await until(() => disk['A.md'].includes('!'));
      document.execCommand('insertText', false, '?');
      undo(-1);
      return { first, before };
    });
    assert.deepEqual(got.first, { path: 'A.md', content: 'alpha text!\n\nsecond\n' });
    assert.equal(got.before, NOTES['A.md']);
  },
  async 'Control keys keep their Mac text meaning'(p) {
    if (process.platform !== 'darwin') return;
    await caretAt(p, 0);
    for (const k of ['n', 'k', 't', 'e', 'b']) await p.keyboard.press('Control+' + k);
    await p.waitForTimeout(100);
    assert.equal(await p.evaluate(() => Object.keys(disk).length), 3);
    assert.equal(await p.evaluate(() => palette.hidden && current === 'A.md'), true);
    await p.keyboard.press(COMMAND + '+k');
    assert.equal(await p.evaluate(() => palette.hidden), false);
  },
  async 'markers turn into formatting as you type'(p) {
    await show(p, '');
    await caretAt(p, 0);
    await p.keyboard.type('a **bold** *it* `co` ~~no~~ [x](https://a.com) https://b.com/c_d_e, 2 * 3 * 4 snake_case_x end');
    assert.equal(await markdown(p), 'a **bold** *it* `co` ~~no~~ [x](https://a.com) https://b.com/c_d_e, 2 * 3 * 4 snake_case_x end\n');
    assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('.content :is(b,i,code,s,a)')].map(e => e.nodeName + ':' + e.textContent)),
      ['B:bold', 'I:it', 'CODE:co', 'S:no', 'A:x', 'A:https://b.com/c_d_e']);
  },
  async 'Enter right after a marker formats it and keeps the next line plain'(p) {
    await show(p, '');
    await caretAt(p, 0);
    await p.keyboard.type('go **now**');
    await p.keyboard.press('Enter');
    await p.keyboard.type('next');
    assert.match(await html(p), /<b>now<\/b>/);
    assert.equal(await markdown(p), 'go **now**\n\nnext\n');
    assert.equal(await p.evaluate(() => editor.children[1].querySelector('b')), null);
  },
  async 'a web address pasted over text links it'(p) {
    await p.evaluate(() => {
      const c = document.querySelector('.content');
      c.focus();
      getSelection().removeAllRanges();
      getSelection().addRange(rangeAt(c, 0, 5));
      paste({ 'text/plain': 'https://a.com/x_(y)' });
    });
    assert.equal(await markdown(p), '[alpha](https://a.com/x_%28y%29) text\n\nsecond\n');
  },
  async 'pasted Markdown source is formatted, even when it comes with HTML'(p) {
    const source = '# Title\n\nSome **bold** text\n\n- one\n  - nested\n\n- [x] done\n\n```js\nlet a  = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const lines = source.split('\n').map(l => l ? `<div><span style="color:#333">${l}</span></div>` : '<br>').join('');
    const kinds = ['h1', 'p', 'ul', 'ul', 'todo', 'code', 'table'];
    for (const wrapped of ['', `<meta charset="utf-8"><div style="white-space:pre">${lines}</div>`, `<pre style="white-space:pre-wrap">${source}</pre>`,
      `<pre><code class="language-markdown">${source}</code></pre>`]) {
      await show(p, '');
      await caretAt(p, 0);
      await p.evaluate(data => paste(data), { 'text/plain': source, 'text/html': wrapped });
      assert.deepEqual(await p.evaluate(() => [...editor.children].map(b => b.dataset.type)), kinds, wrapped);
      assert.equal(await markdown(p), source.replace('nested\n\n- [x]', 'nested\n- [x]'), wrapped);
    }
  },
  async 'one pasted line of Markdown is formatted'(p) {
    const pasteInto = async (page, text, rich = '') => {
      await show(p, page);
      await caretAt(p, 'end');
      await p.evaluate(data => paste(data), { 'text/plain': text, 'text/html': rich });
      return p.evaluate(() => [editor.children[0].dataset.type, editor.children[0].textContent]);
    };
    assert.deepEqual(await pasteInto('', '## Plan'), ['h2', 'Plan']);
    assert.deepEqual(await pasteInto('', '## Plan', '<div><span>## Plan</span></div>'), ['h2', 'Plan']);
    assert.deepEqual(await pasteInto('', '- [ ] call'), ['todo', 'call']);
    assert.deepEqual(await pasteInto('say', ' **now** and [x](https://a.com) ok'), ['p', 'say now and x ok']);
    assert.match(await html(p), /<b>now<\/b>/);
    assert.equal(await markdown(p), 'say **now** and [x](https://a.com) ok');
    await pasteInto('say', ' **now**');
    await p.keyboard.type('later');
    assert.equal(await markdown(p), 'say **now** later');
    await pasteInto('see', ' [x](https://a.com)');
    await p.keyboard.type('later');
    assert.equal(await markdown(p), 'see [x](https://a.com) later');
    assert.deepEqual(await pasteInto('say', ' # one'), ['p', 'say # one']);
    assert.deepEqual(await pasteInto('say', ' 2 * 3 <b>'), ['p', 'say 2 * 3 <b>']);
    await show(p, '| a |\n| --- |\n| b |\n');
    await p.evaluate(() => { placeCaret(document.querySelector('td'), 'end'); paste({ 'text/plain': ' **c**' }); });
    assert.match(await markdown(p), /\| b \*\*c\*\* \|/);
    await show(p, '---\n');
    await p.evaluate(() => { editor.firstElementChild.focus(); paste({ 'text/plain': 'a **b**' }); });
    assert.equal(await markdown(p), '---\n\na **b**\n');
  },
  async 'pasted code and rich text keep their own structure'(p) {
    const script = '# build\n- name: x\n';
    const cases = [
      [script, `<pre><code class="language-yaml">${script}</code></pre>`, ['code']],
      [script, `<pre>${script}</pre>`, ['code']],
      ['## a\n**b**', '<pre><code>## a\n**b**</code></pre>', ['code']],
      ['1. see docs\nmore', '<div>1. see <a href="https://a.com">docs</a></div><div>more</div>', ['p', 'p']],
    ];
    for (const [text, rich, kinds] of cases) {
      await show(p, '');
      await caretAt(p, 0);
      await p.evaluate(data => paste(data), { 'text/plain': text, 'text/html': rich });
      assert.deepEqual(await p.evaluate(() => [...editor.children].map(b => b.dataset.type)), kinds, rich);
    }
    await show(p, '');
    await caretAt(p, 0);
    const took = await p.evaluate(() => {
      const text = '\n'.repeat(3000) + 'x', start = performance.now();
      paste({ 'text/plain': text, 'text/html': `<pre>${text}</pre>` });
      return performance.now() - start;
    });
    assert.ok(took < 1000, `pasting many blank lines took ${took} ms`);
    await show(p, '```\n```\n');
    await caretAt(p, 0);
    await p.evaluate(() => paste({ 'text/plain': '# a\n- **b**' }));
    assert.equal(await markdown(p), '```\n# a\n- **b**\n```\n');
  },
  async 'links open with Command and click'(p) {
    await show(p, 'https://a.com/b. [[Plan]] [[New idea]] [rel](Work/Plan.md)\n');
    const links = p.locator('.content a');
    await links.nth(0).click();
    assert.deepEqual(await p.evaluate(() => opened), []);
    await links.nth(0).click({ modifiers: [COMMAND] });
    assert.deepEqual(await p.evaluate(() => opened), ['https://a.com/b']);
    await links.nth(3).click({ modifiers: [COMMAND] });
    assert.equal(await p.evaluate(() => until(() => current === 'Work/Plan.md')), true);
    await show(p, '[[A]] [[New idea]]\n');
    await links.nth(1).click({ modifiers: [COMMAND] });
    assert.equal(await p.evaluate(() => until(() => current === 'Work/New idea.md')), true);
  },
  async 'two brackets suggest pages'(p) {
    await show(p, '');
    await caretAt(p, 0);
    await p.keyboard.type('see [[pl');
    assert.equal(await p.locator('#slash .popup-item').count(), 1);
    await p.keyboard.press('Enter');
    await p.keyboard.type('today');
    assert.equal(await markdown(p), 'see [[Plan]] today\n');
    assert.equal(await p.evaluate(() => document.querySelector('.content a').textContent), 'Plan');
    await p.keyboard.type(' /quo');
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(() => editor.lastElementChild.dataset.type), 'quote');
  },
  async 'a page link with a folder opens the page it was picked from'(p) {
    const got = await p.evaluate(async () => {
      disk['Projects/Plan.md'] = disk['Work/Projects/Plan.md'] = 'x';
      await refreshTree(true);
      await openNote('Work/Plan.md');
      return [findPage('Projects/Plan'), findPage('Projects/Plan.md', true), findPage('Plan')];
    });
    assert.deepEqual(got, ['Projects/Plan.md', 'Work/Projects/Plan.md', 'Work/Plan.md']);
  },
  async 'a pasted image is stored, shown and kept as Markdown'(p) {
    await p.evaluate(async png => {
      await openNote('Work/Plan.md');
      placeCaret(document.querySelector('.content'), 'end');
      const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      paste({}, [new File([bytes], 'x.png', { type: 'image/png' })]);
      await until(() => disk['Work/Plan.md'].includes('!['));
    }, PNG);
    assert.equal(await p.evaluate(() => disk['Work/Plan.md']), 'plan\n\n![](../Attachments/image-1.png)\n');
    assert.equal(await p.evaluate(() => until(() => document.querySelector('.block img')?.naturalWidth === 1)), true);
    await p.evaluate(async () => { await openNote('A.md'); await openNote('Work/Plan.md'); });
    assert.equal(await p.evaluate(() => until(() => document.querySelector('.block img')?.naturalWidth === 1)), true);
    await p.evaluate(() => document.querySelector('.block[data-type="image"]').focus());
    await p.keyboard.press('Backspace');
    assert.equal(await markdown(p), 'plan\n');
    await show(p, '![cat](gone.png)\n\n![web](https://a.com/x.png)\n');
    await p.waitForTimeout(100);
    assert.deepEqual(await p.locator('.image-note').allTextContents(), ['Image not found: gone.png', 'Image on the web: web']);
    assert.equal(await markdown(p), '![cat](gone.png)\n\n![web](https://a.com/x.png)\n');
  },
  async 'Enter adds a line to a callout and leaves it on an empty line'(p) {
    await show(p, '> [!TIP]\n> one\n');
    await caretAt(p, 'end');
    await p.keyboard.press('Enter');
    await p.keyboard.type('two');
    assert.equal(await markdown(p), '> [!TIP]\n> one\n> two\n');
    await p.keyboard.press('Enter');
    await p.keyboard.press('Enter');
    await p.keyboard.type('out');
    assert.equal(await markdown(p), '> [!TIP]\n> one\n> two\n\nout\n');
  },
  async 'Backspace on an empty first callout line stays in the callout'(p) {
    await show(p, '> [!TIP]\n> one\n');
    await caretAt(p, 'end');
    await p.keyboard.press('Enter');
    await p.keyboard.press('Backspace');
    assert.equal(await markdown(p), '> [!TIP]\n> one\n');
  },
  async 'Delete at the end of a block joins the next one'(p) {
    await caretAt(p, 'end');
    await p.keyboard.press('Delete');
    assert.equal(await markdown(p), 'alpha textsecond\n');
    await p.keyboard.type('+');
    assert.equal(await markdown(p), 'alpha text+second\n');
    await show(p, 'a\n\n---\n\nb\n');
    await caretAt(p, 'end');
    await p.keyboard.press('Delete');
    assert.equal(await markdown(p), 'a\n\nb\n');
    await show(p, 'a\n\n> [!NOTE] Title\n> one\n> two\n');
    await caretAt(p, 'end');
    await p.keyboard.press('Delete');
    assert.equal(await markdown(p), 'a\n\n> [!NOTE] Title\n> one\n> two\n');
  },
  async 'find matches text across formatting'(p) {
    const count = await p.evaluate(() => {
      render('hello **big** world\n\n| big wor | b |\n| --- | --- |\n| x | y |\n');
      openFind();
      findInput.value = 'big wor';
      runFind();
      return [findCount.textContent, findRanges.map(r => r.toString())];
    });
    assert.deepEqual(count, ['1 / 2', ['big wor', 'big wor']]);
  },
  async 'a week number opens the weekly note in daily mode'(p) {
    const key = await p.locator('.cal-row').nth(1).getAttribute('data-week');
    await p.locator('.cal-wk').nth(1).click();
    assert.equal(await p.evaluate(k => until(() => current === `Journal/${k}.md`), key), true);
    assert.match(await p.evaluate(() => editor.textContent), /Focus.*Monday/);
  },
  async 'open to-dos carry over into today only, and browsing writes nothing'(p) {
    await p.evaluate(async ([before, old]) => {
      disk[`Journal/${old}.md`] = '- [ ] too old\n';
      disk[`Journal/${before}.md`] = '- [x] done\n- [ ] **call** bank\n';
      await refreshTree(true);
      await openCalendarNote();
    }, [daysAgo(2), daysAgo(5)]);
    assert.match(await markdown(p), /## Tasks\n\n- \[ \] \*\*call\*\* bank\n- \[ \] \n\n## Notes/);
    assert.doesNotMatch(await markdown(p), /too old|done/);
    await p.waitForTimeout(500);
    assert.equal(await p.evaluate(k => `Journal/${k}.md` in disk, today), false);
    await p.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 1); return openCalendarNote(d); });
    assert.doesNotMatch(await markdown(p), /bank/);
    await p.evaluate(() => { setSetting('carryTodos', 'off'); return openCalendarNote(); });
    assert.doesNotMatch(await markdown(p), /bank/);
  },
  async 'an empty search lists recent pages first'(p) {
    await p.evaluate(async () => { await openNote('Work/Plan.md'); await openNote('B.md'); await openNote('A.md'); openPalette(); });
    await p.waitForTimeout(50);
    assert.deepEqual(await p.locator('#palette .result .t').allTextContents(), ['B', 'Plan']);
    await p.keyboard.type('plan');
    await p.evaluate(() => until(() => hits.length === 1));
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(() => until(() => current === 'Work/Plan.md')), true);
  },
  async 'the sidebar and calendar work from the keyboard'(p) {
    await p.evaluate(() => treeEl.querySelector('[tabindex="0"]').focus());
    await p.keyboard.press('Home');
    const label = () => p.evaluate(() => document.activeElement.textContent.trim());
    const seen = [await label()];
    await p.keyboard.press('ArrowDown');
    seen.push(await label());
    assert.deepEqual(seen, ['A', 'B']);
    await p.evaluate(() => focusRow(rowOf('Work')));
    await p.keyboard.press('ArrowRight');
    await p.evaluate(() => until(() => rowOf('Work/Plan.md')));
    await p.keyboard.press('ArrowRight');
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(() => until(() => current === 'Work/Plan.md' && editor.contains(document.activeElement))), true);
    await p.evaluate(() => document.querySelector('.cal-day[tabindex="0"]').focus());
    for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowUp');
    assert.equal(await p.evaluate(() => document.activeElement.dataset.date), daysAgo(35));
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(k => until(() => current === `Journal/${k}.md`), daysAgo(35)), true);
  },
  async 'updates are checked only when asked'(p) {
    const asked = [];
    let tag = 'v0.10.0';
    await p.route('https://api.github.com/**', r => { asked.push(r.request().url()); return r.fulfill({ json: { tag_name: tag }, headers: { 'access-control-allow-origin': '*' } }); });
    await p.evaluate(() => { polls[0](); openSettings(); });
    await p.waitForTimeout(100);
    assert.equal(asked.length, 0);
    await p.click('#check-update-btn');
    await p.waitForSelector('#update-btn:not([hidden])', { state: 'attached' });
    assert.equal(await p.textContent('#update-note'), 'Hebdo 0.10.0 is out');
    tag = 'v0.8.2';
    await p.click('#check-update-btn');
    await p.evaluate(() => until(() => document.querySelector('#update-btn').hidden));
    assert.equal(await p.textContent('#update-note'), 'You have the latest version');
    assert.equal(asked.length, 2);
  },
  async 'a sketch opens, saves with its base, and keeps a failed save'(p) {
    const got = await p.evaluate(async () => {
      disk['Sketches/S.excalidraw'] = '{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}';
      const first = disk['Sketches/S.excalidraw'];
      await openNote('Sketches/S.excalidraw');
      await until(() => document.querySelector('#sketch canvas') && sketch?.json());
      await pause(300);
      failWrites = true;
      const shape = id => JSON.stringify({ type: 'excalidraw', elements: [{ id, type: 'rectangle', x: 10, y: 10, width: 50, height: 50, version: 1 }], appState: {}, files: {} });
      sketch.load(shape('one'));
      await until(() => unsaved.has('Sketches/S.excalidraw'));
      await openNote('A.md');
      failWrites = false;
      polls[0]();
      await until(() => disk['Sketches/S.excalidraw'] !== first);
      const write = calls.filter(c => c[0] === 'write_note').pop()[1];
      return { base: write.base === first, saved: JSON.parse(disk['Sketches/S.excalidraw']).elements.length, open: current };
    });
    assert.deepEqual(got, { base: true, saved: 1, open: 'A.md' });
  },
};

const browser = await webkit.launch();
const names = Object.keys(tests).filter(n => !process.argv[2] || n.includes(process.argv[2])), failures = [];
let next = 0;
async function worker() {
  while (next < names.length) {
    const name = names[next++], context = await browser.newContext(), page = await context.newPage(), problems = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => problems.push('page error: ' + e.message));
    try {
      await page.addInitScript({ path: path.join(here, 'backend.js') });
      await page.addInitScript(files => {
        startBackend(files);
        localStorage.setItem('last', '"A.md"');
        document.addEventListener('securitypolicyviolation', e => {
          const isUnusedFontFallback = e.violatedDirective === 'font-src' && e.blockedURI.startsWith('https://esm.sh');
          if (!isUnusedFontFallback) throw Error(`blocked by policy: ${e.violatedDirective} ${e.blockedURI}`);
        });
      }, NOTES);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForSelector('.content');
      await tests[name](page);
      assert.deepEqual(problems, []);
      console.log('ok    ' + name);
    } catch (err) {
      failures.push(name);
      console.log(`FAIL  ${name}\n${err.stack}\n${problems.join('\n')}`);
    }
    await context.close();
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
await browser.close();
server.close();
console.log(failures.length ? `${failures.length} failed` : 'ui ok');
process.exitCode = failures.length ? 1 : 0;
