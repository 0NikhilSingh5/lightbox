// Keeps an eye on folders like Downloads and tells the window when new photos or videos land there.
// It only ever offers. Nothing is imported from here.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { kindOf } = require('./library');

const SETTLE_MS = 3000;   // a file is ready once its size has stopped changing for this long
const DEBOUNCE_MS = 4000; // gather ready files for this long before telling the window
const POLL_MS = 1000;
const SCAN_DEPTH = 4;
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'node_modules']);

// Photos and videos only, and never half-written downloads or editor temp files.
function wanted(name) {
  if (!name || name.startsWith('.') || name.startsWith('~$')) return false;
  if (/\.(crdownload|part|tmp|partial|download)$/i.test(name)) return false;
  return !!kindOf(name);
}

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

class Watcher extends EventEmitter {
  constructor(config, saveConfig, lib) {
    super();
    this.config = config;
    this.saveConfig = saveConfig;
    this.lib = lib;
    this.watchers = new Map();    // dir -> fs.FSWatcher
    this.candidates = new Map();  // path -> { dir, size, since } still being checked
    this.outstanding = new Map(); // path -> dir: offered and waiting for an answer
    this.settled = new Set();     // paths already offered or answered this session
    this.poll = null;
    this.debounce = null;
  }

  get dirs() { return this.config.watch.map(w => w.dir); }

  setLibrary(lib) { this.lib = lib; }

  // Starts watching every folder in the list, then looks for what arrived while Lightbox was closed.
  start() {
    this.stop();
    if (!this.lib) return;
    this.attachAll();
    for (const w of this.config.watch) this.catchUp(w).catch(() => {});
  }

  // Folders that were missing (an unplugged drive) get another go.
  retry() {
    this.attachAll();
  }

  attachAll() {
    for (const dir of this.dirs) if (!this.watchers.has(dir)) this.attach(dir);
  }

  attach(dir) {
    try {
      const w = fs.watch(dir, { recursive: true }, (_, name) => {
        if (name) this.consider(dir, path.join(dir, name.toString()));
      });
      w.on('error', () => { try { w.close(); } catch { /* already closed */ } this.watchers.delete(dir); });
      this.watchers.set(dir, w);
    } catch { /* missing or unplugged: skip it, try again later */ }
  }

  detach(dir) {
    try { this.watchers.get(dir)?.close(); } catch { /* already closed */ }
    this.watchers.delete(dir);
    for (const [p, c] of this.candidates) if (c.dir === dir) this.candidates.delete(p);
    for (const [p, d] of this.outstanding) if (d === dir) this.outstanding.delete(p);
  }

  stop() {
    for (const dir of [...this.watchers.keys()]) this.detach(dir);
    clearInterval(this.poll); this.poll = null;
    clearTimeout(this.debounce); this.debounce = null;
    this.candidates.clear();
    this.outstanding.clear();
  }

  consider(dir, file) {
    if (!wanted(path.basename(file))) return;
    if (this.settled.has(file) || this.candidates.has(file) || this.outstanding.has(file)) return;
    if (this.lib && inside(file, this.lib.root)) return;
    this.candidates.set(file, { dir, size: -1, since: Date.now() });
    this.poll ??= setInterval(() => this.check().catch(() => {}), POLL_MS);
  }

  // Looks at each candidate's size. No file stays open between looks.
  async check() {
    const now = Date.now();
    for (const [file, c] of [...this.candidates]) {
      let st = null;
      try { st = await fsp.stat(file); } catch { /* gone */ }
      if (!this.candidates.has(file)) continue; // removed while we were looking
      if (!st || !st.isFile()) { this.candidates.delete(file); continue; }
      if (st.size !== c.size) { c.size = st.size; c.since = now; continue; }
      if (now - c.since < SETTLE_MS || !st.size) continue;
      this.candidates.delete(file);
      this.settled.add(file);
      if (this.lib?.knows(path.basename(file), st.size)) continue;
      this.outstanding.set(file, c.dir);
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.announce(), DEBOUNCE_MS);
    }
    if (!this.candidates.size) { clearInterval(this.poll); this.poll = null; }
  }

  announce() {
    this.debounce = null;
    if (!this.outstanding.size) return;
    const byDir = {};
    for (const d of this.outstanding.values()) byDir[d] = (byDir[d] || 0) + 1;
    this.emit('found', { files: [...this.outstanding.keys()], byDir });
  }

  // Top level and subfolders, files newer than the last check.
  async catchUp(w, dir = w.dir, depth = 0) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < SCAN_DEPTH && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name.toLowerCase())) await this.catchUp(w, full, depth + 1);
      } else if (e.isFile() && wanted(e.name)) {
        const st = await fsp.stat(full).catch(() => null);
        if (st && st.mtimeMs > w.since) this.consider(w.dir, full);
      }
    }
  }

  // The person answered for these folders: nothing older than now is offered again.
  mark(dirs) {
    const set = new Set(dirs);
    const now = Date.now();
    for (const w of this.config.watch) if (set.has(w.dir)) w.since = now;
    for (const [p, d] of [...this.outstanding]) if (set.has(d)) this.outstanding.delete(p);
    this.saveConfig();
  }

  // Added or imported: drop those files from the waiting list and mark their folders.
  answered(files) {
    const dirs = new Set();
    for (const f of files) {
      const d = this.outstanding.get(f);
      if (d) dirs.add(d);
      this.outstanding.delete(f);
    }
    // Folders that still have files waiting keep their old date, so those files stay offered next launch.
    const waiting = new Set(this.outstanding.values());
    this.mark([...dirs].filter(d => !waiting.has(d)));
  }

  add(dir) {
    this.config.watch.push({ dir, since: Date.now() });
    this.saveConfig();
    this.attach(dir);
  }

  remove(dir) {
    this.detach(dir);
    this.config.watch = this.config.watch.filter(w => w.dir !== dir);
    this.saveConfig();
  }
}

module.exports = { Watcher };
