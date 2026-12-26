// Moves new Windows screenshots into the library.
//
// The Screenshots folder (Pictures\Screenshots, or wherever Windows has moved it) is watched
// while Settings › Screenshots is on. A file is only offered once its size has stopped
// changing, so a screenshot that is still being saved is never touched. Nothing is imported
// here: the main process does that.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { kindOf } = require('./library');

const SETTLE_MS = 2500;  // a file is ready once its size has stopped changing for this long
const POLL_MS = 800;
const DEBOUNCE_MS = 250; // gather ready files for this long before offering them

// Windows' own Screenshots folder (shell:Screenshots). It can be moved, and Pictures can be
// redirected to OneDrive, so ask the shell rather than guessing. Falls back to Pictures\Screenshots.
function resolveScreenshotsDir(picturesDir) {
  const fallback = path.join(picturesDir, 'Screenshots');
  if (process.platform !== 'win32') return Promise.resolve(fallback);
  const ps = "(New-Object -ComObject Shell.Application).Namespace('shell:Screenshots').Self.Path";
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      const p = err ? '' : String(stdout).trim();
      resolve(p && path.isAbsolute(p) ? p : fallback);
    });
  });
}

// Screenshots are photos. Never half-written files or hidden temp files.
function isScreenshot(name) {
  if (!name || name.startsWith('.') || name.startsWith('~$')) return false;
  if (/\.(tmp|part|crdownload|partial|download)$/i.test(name)) return false;
  return kindOf(name) === 'photo';
}

class ScreenshotInbox extends EventEmitter {
  constructor(dir, { since = Date.now(), settleMs = SETTLE_MS, pollMs = POLL_MS, debounceMs = DEBOUNCE_MS } = {}) {
    super();
    this.dir = dir;
    this.since = since;
    this.settleMs = settleMs;
    this.pollMs = pollMs;
    this.debounceMs = debounceMs;
    this.watcher = null;
    this.candidates = new Map(); // path -> { size, since } still being checked
    this.ready = new Set();      // settled, waiting to be offered
    this.settled = new Set();    // offered this session
    this.poll = null;
    this.debounce = null;
  }

  start() {
    this.stop();
    this.attach();
    this.catchUp().catch(() => {});
  }

  attach() {
    if (this.watcher) return;
    try {
      const w = fs.watch(this.dir, (_, name) => { if (name) this.consider(path.join(this.dir, name.toString())); });
      w.on('error', () => { try { w.close(); } catch { /* already closed */ } if (this.watcher === w) this.watcher = null; });
      this.watcher = w;
    } catch { /* the folder is gone for now */ }
  }

  stop() {
    try { this.watcher?.close(); } catch { /* already closed */ }
    this.watcher = null;
    clearInterval(this.poll); this.poll = null;
    clearTimeout(this.debounce); this.debounce = null;
    this.candidates.clear();
    this.ready.clear();
  }

  consider(file) {
    if (!isScreenshot(path.basename(file))) return;
    if (this.settled.has(file) || this.candidates.has(file) || this.ready.has(file)) return;
    this.candidates.set(file, { size: -1, since: Date.now() });
    this.poll ??= setInterval(() => this.check().catch(() => {}), this.pollMs);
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
      if (now - c.since < this.settleMs || !st.size) continue;
      this.candidates.delete(file);
      this.ready.add(file);
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.announce(), this.debounceMs);
    }
    if (!this.candidates.size) { clearInterval(this.poll); this.poll = null; }
  }

  announce() {
    this.debounce = null;
    if (!this.ready.size) return;
    const files = [...this.ready];
    this.ready.clear();
    for (const f of files) this.settled.add(f);
    this.emit('found', files);
  }

  // Screenshots taken while Lightbox was closed: newer than the moment the setting was turned on
  // (or the last time one was picked up).
  async catchUp() {
    let entries;
    try { entries = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isFile() || !isScreenshot(e.name)) continue;
      const full = path.join(this.dir, e.name);
      const st = await fsp.stat(full).catch(() => null);
      if (st && st.mtimeMs > this.since) this.consider(full);
    }
  }
}

module.exports = { ScreenshotInbox, resolveScreenshotsDir, isScreenshot };
