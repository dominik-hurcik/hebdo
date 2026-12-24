window.startBackend = files => {
  const disk = window.disk = { ...files };
  const images = window.images = {};
  Object.assign(window, { calls: [], delay: 0, failWrites: false, polls: [], held: {}, opened: [], root: 'old', oldDisk: null });
  const realInterval = window.setInterval;
  window.setInterval = (f, ms) => ms === 2000 ? window.polls.push(f) : realInterval(f, ms);
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const commands = {
    root_dir: () => '/Users/x/notes',
    tree() {
      const top = [], dirs = {};
      for (const path of Object.keys(disk)) {
        const parts = path.split('/');
        let into = top;
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join('/');
          if (!dirs[dir]) into.push(dirs[dir] = { name: parts[i - 1], path: dir, dir: true, link: false, children: [] });
          into = dirs[dir].children;
        }
        into.push({ name: parts.at(-1).replace(/\.(md|excalidraw)$/, ''), path, dir: false, link: false, children: [] });
      }
      return top;
    },
    read_note({ path }) { if (!(path in disk)) throw 'missing'; return disk[path]; },
    write_note({ path, content, base }) {
      if (window.failWrites) throw 'disk full';
      const outside = base != null && path in disk && disk[path] !== base;
      disk[path] = content;
      return outside;
    },
    create_note({ dir }) { const path = (dir ? dir + '/' : '') + 'Untitled.md'; disk[path] = ''; return path; },
    open_or_create_note({ path, template }) { disk[path] ??= template; return path; },
    rename({ path, name }) {
      const to = path.replace(/[^/]+$/, '') + name + '.md';
      if (to !== path) { disk[to] = disk[path]; delete disk[path]; }
      return to;
    },
    search: ({ query }) => Object.keys(disk).filter(p => disk[p].includes(query)).map(path => ({ path, title: path, snippet: '' })),
    pick_root_dir: () => '/Users/x/other',
    use_picked_root_dir() { window.oldDisk = { ...disk }; for (const k in disk) delete disk[k]; window.root = 'new'; },
    hold_unsaved_page({ path, content }) { window.held = { path, content }; },
    hold_unsaved_title() {},
    drop_unsaved() { window.held = {}; },
    read_image({ path }) { if (!images[path]) throw 'missing'; return images[path].buffer; },
    open_url: ({ url }) => { window.opened.push(url); },
  };
  window.__TAURI__ = {
    app: { getVersion: async () => '0.9.0' },
    window: { getCurrentWindow: () => ({ setTheme: async () => {} }) },
    core: {
      async invoke(name, args = {}, options) {
        window.calls.push([name, args]);
        if (window.delay) await pause(window.delay);
        if (name === 'save_image') {
          const path = `Attachments/image-${Object.keys(images).length + 1}.${options.headers['image-type']}`;
          images[path] = args;
          return path;
        }
        if (!commands[name]) throw 'unknown command ' + name;
        return commands[name](args);
      },
    },
  };
  window.pause = pause;
  window.until = async check => { for (let i = 0; i < 300 && !check(); i++) await pause(10); return !!check(); };
  window.paste = (data, files = []) => {
    const e = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: { getData: type => data[type] || '', files } });
    document.activeElement.dispatchEvent(e);
  };
};
