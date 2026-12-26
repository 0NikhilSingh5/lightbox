// The photo library: a folder of originals, a JSON index, and a thumbnail cache.
//
// <root>/
//   Originals/2026/12/IMG_0001.HEIC   copied files, never changed by the app
//   library.json                      the index (items + albums)
//   .cache/thumbs/ab/<id>.jpg          grid thumbnails
//   .cache/previews/<id>.jpg           full-size stand-ins for formats Chromium can't draw (HEIC, RAW, TIFF)
//   .cache/staging/                    files copied off a phone before they are imported
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { nativeImage, shell } = require('electron');
const exifr = require('exifr');
const { videoMeta } = require('./mp4');
const snapshots = require('./snapshots');

const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif', '.avif', '.jxl',
  '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.srw', '.pef']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.3gp', '.avi', '.mkv', '.webm', '.mts', '.m2ts', '.wmv']);
// What Chromium can draw or play by itself. Everything else gets a preview or opens in the default app.
const WEB_PHOTO = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif']);
const WEB_VIDEO = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', '.cache', '.trashes', '.spotlight-v100', 'node_modules']);

const THUMB_BOX = 720;
const PREVIEW_BOX = 2560;
const TRASH_DAYS = 30;

const kindOf = (file) => {
  const ext = path.extname(file).toLowerCase();
  return PHOTO_EXT.has(ext) ? 'photo' : VIDEO_EXT.has(ext) ? 'video' : null;
};
const { partsOf, makeCover } = require('./groups');
const RAW_EXT = new Set(['.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.srw', '.pef']);
const RAW_COVER = new Set(['.jpg', '.jpeg', '.heic', '.heif']);
const newId = () => crypto.randomBytes(8).toString('hex');
const keyOf = (name, size) => name.toLowerCase() + ':' + size;

// Are these two files the same, byte for byte? Any trouble reading either one counts as "no".
async function sameFile(a, b) {
  let fa = null, fb = null;
  try {
    fa = await fsp.open(a, 'r');
    fb = await fsp.open(b, 'r');
    const [sa, sb] = await Promise.all([fa.stat(), fb.stat()]);
    if (sa.size !== sb.size) return false;
    const chunk = 1024 * 1024;
    const x = Buffer.alloc(chunk), y = Buffer.alloc(chunk);
    for (let pos = 0; pos < sa.size; pos += chunk) {
      const n = Math.min(chunk, sa.size - pos);
      const [ra, rb] = await Promise.all([fa.read(x, 0, n, pos), fb.read(y, 0, n, pos)]);
      if (ra.bytesRead !== n || rb.bytesRead !== n || x.compare(y, 0, n, 0, n) !== 0) return false;
    }
    return true;
  } catch { return false; } finally {
    await fa?.close().catch(() => {});
    await fb?.close().catch(() => {});
  }
}

function pool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn, urgent) => new Promise((resolve, reject) => {
    queue[urgent ? 'unshift' : 'push']({ fn, resolve, reject });
    next();
  });
}

async function quickHash(file, size) {
  const fh = await fsp.open(file, 'r');
  try {
    const h = crypto.createHash('sha1').update(String(size));
    const chunk = 64 * 1024;
    const a = Buffer.alloc(Math.min(chunk, size));
    await fh.read(a, 0, a.length, 0);
    h.update(a);
    if (size > chunk * 2) {
      const b = Buffer.alloc(chunk);
      await fh.read(b, 0, chunk, size - chunk);
      h.update(b);
    }
    return h.digest('hex');
  } finally {
    await fh.close();
  }
}

// Phones and Windows put the capture time in the name: IMG_20240101_123456, PXL_20240101_123456789,
// Screenshot 2026-08-28 151212, IMG-20240101-WA0001. Better than the file date, which copying can reset.
function dateFromName(name) {
  const m = /(?:^|\D)((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[ _T.-]{0,3}([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d))?/.exec(name);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0), +(m[6] || 0));
  return d.getTime() <= Date.now() + 86400000 ? d.getTime() : null;
}

// iPhones write a burst's id into the Apple MakerNote (tag 0x000B, a UUID shared by every photo
// in the burst). exifr hands the MakerNote back as raw bytes, so this reads that one tag. Anything
// unexpected gives null: a burst is only ever grouped on a real id.
function appleBurstId(note) {
  try {
    if (!note || note.length < 20) return null;
    const b = Buffer.from(note);
    if (b.toString('latin1', 0, 9) !== 'Apple iOS') return null;
    const le = b.toString('latin1', 12, 14) === 'II';
    const u16 = (o) => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
    const u32 = (o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
    const n = u16(14);
    for (let k = 0; k < Math.min(n, 200); k++) {
      const e = 16 + k * 12;
      if (u16(e) !== 0x000B || u16(e + 2) !== 2) continue;
      const len = u32(e + 4), off = u32(e + 8);
      const str = len <= 4 ? b.toString('latin1', e + 8, e + 8 + len) : b.toString('latin1', off, off + len);
      const id = str.replace(/\0+$/, '');
      return /^[0-9A-Fa-f-]{32,40}$/.test(id) ? id.toUpperCase() : null;
    }
  } catch { /* not a note we understand */ }
  return null;
}

async function readMeta(file, kind, stat) {
  const meta = { taken: dateFromName(path.basename(file)) ?? stat.mtimeMs };
  if (kind === 'video') {
    const v = videoMeta(file);
    if (v.taken) meta.taken = v.taken;
    if (v.duration) meta.duration = v.duration;
    return meta;
  }
  try {
    const x = await exifr.parse(file, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false, ifd1: false, makerNote: true, mergeOutput: true });
    if (!x) return meta;
    const d = x.DateTimeOriginal || x.CreateDate || x.ModifyDate;
    if (d instanceof Date && !isNaN(d)) meta.taken = d.getTime();
    let w = x.ExifImageWidth || x.ImageWidth, h = x.ExifImageHeight || x.ImageHeight;
    if (w && h) {
      if (x.Orientation >= 5 && x.Orientation <= 8) [w, h] = [h, w];
      meta.w = w; meta.h = h;
    }
    const cam = {};
    if (x.Make) cam.make = String(x.Make).trim();
    if (x.Model) cam.model = String(x.Model).trim();
    if (x.LensModel) cam.lens = String(x.LensModel).trim();
    if (x.FNumber) cam.f = x.FNumber;
    if (x.ExposureTime) cam.exp = x.ExposureTime;
    if (x.ISO) cam.iso = x.ISO;
    if (x.FocalLength) cam.focal = x.FocalLength;
    if (Object.keys(cam).length) meta.camera = cam;
    if (typeof x.latitude === 'number' && typeof x.longitude === 'number') meta.gps = [x.latitude, x.longitude];
    const burst = appleBurstId(x.makerNote ?? x.MakerNote);
    if (burst) meta.burstId = burst;
  } catch { /* no EXIF: keep the file date */ }
  return meta;
}

async function walk(dir, out, depth = 0) {
  if (depth > 10) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.')) await walk(full, out, depth + 1);
    } else if (e.isFile() && kindOf(e.name) && !e.name.startsWith('._')) {
      out.push(full);
    }
  }
}

// Reads an index file. Throws if it can't be used as one.
async function readIndex(file) {
  const db = JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!db || typeof db !== 'object' || !Array.isArray(db.items)) throw new Error('not a library index');
  if (!Array.isArray(db.albums)) db.albums = [];
  const before = db.items.length;
  db.items = db.items.filter(i => i && typeof i.id === 'string' && typeof i.file === 'string');
  for (const a of db.albums) if (!Array.isArray(a.items)) a.items = [];
  // Entries that couldn't be used. Their photos are still in Originals and get found again.
  Object.defineProperty(db, 'dropped', { value: before - db.items.length, enumerable: false });
  return db;
}

// True if there is at least one photo or video anywhere under `dir`.
async function hasMedia(dir, depth = 0) {
  if (depth > 10) return false;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) if (e.isFile() && kindOf(e.name) && !e.name.startsWith('._')) return true;
  for (const e of entries) {
    if (e.isDirectory() && !SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.') && await hasMedia(path.join(dir, e.name), depth + 1)) return true;
  }
  return false;
}

// The index record for a file that is already in the library. One place for it, so a photo that
// was imported and one that was found again later look the same.
function makeItem({ root, dest, name, kind, st, meta, hash, added = Date.now() }) {
  const ext = path.extname(name);
  const item = {
    id: newId(),
    file: path.relative(root, dest).split(path.sep).join('/'),
    name,
    kind,
    ext: ext.toLowerCase(),
    size: st.size,
    taken: Math.round(meta.taken),
    added: Math.round(added),
    ar: meta.w && meta.h ? +(meta.w / meta.h).toFixed(4) : (kind === 'video' ? 1.7778 : 1.3333),
    hash,
  };
  for (const k of ['w', 'h', 'duration', 'camera', 'gps', 'burstId']) if (meta[k] !== undefined) item[k] = meta[k];
  if (kind === 'photo' && /^screen ?shot|^screenshot|^capture/i.test(name) && !meta.camera) item.screenshot = true;
  return item;
}

class Library extends EventEmitter {
  constructor(root) {
    super();
    this.root = root;
    this.dbFile = path.join(root, 'database', 'library.json');
    this.cache = path.join(root, '.cache');
    this.thumbs = new Map();   // id -> Promise<path|null>
    this.previews = new Map();
    this.srcThumbs = new Map(); // source file -> Promise<Buffer|null>
    this.thumbPool = pool(4);
    this.importing = null;
    this.saveTimer = null;
    this.writes = Promise.resolve(); // index writes, one after another
    this.gen = 0;                    // bumped for every write, so an older one never lands last
    this.committed = 0;
    this.partFile = null;            // the file being copied in right now, if any
    this.damaged = null;             // where a library.json that couldn't be read was kept
    this.restored = null;            // { from, time, items, reconciled, missing } when the index came from a snapshot
    this.rebuilt = null;             // how many photos the index was rebuilt from, when there was no snapshot
  }

  async open() {
    const fresh = !fs.existsSync(this.root);
    await fsp.mkdir(path.join(this.root, 'Originals'), { recursive: true });
    await fsp.mkdir(path.join(this.cache, 'thumbs'), { recursive: true });
    await fsp.mkdir(path.join(this.root, 'database'), { recursive: true });
    await fsp.mkdir(path.join(this.cache, 'previews'), { recursive: true });
    const originals = path.join(this.root, 'Originals');
    let db = null, failure = null;
    try { db = await readIndex(this.dbFile); } catch (e) { failure = e; }
    const unreadable = !!failure && failure.code !== 'ENOENT';
    if (unreadable) {
      // Keep the broken file whatever happens next.
      this.damaged = this.dbFile + '.broken-' + Date.now();
      await fsp.copyFile(this.dbFile, this.damaged).catch(() => { this.damaged = this.dbFile; });
    }
    // An index that is damaged, missing, or empty while photos sit in Originals is not "an empty
    // library". The photos are the library. Bring the list back, never start over on top of them.
    if (unreadable || ((failure || (db && !db.items.length)) && await hasMedia(originals))) {
      db = await this.recover();
    } else if (!db) {
      db = { version: 1, items: [], albums: [] };
    }
    this.db = db;
    if (db.dropped) { await this.reconcile(); this.reindexed = true; }
    this.buildMaps();
    // Libraries from before RAW + JPEG pairs get their pairs grouped here. Only index fields change.
    if (this.pairStacks().length) this.reindexed = true;
    if (this.restored) this.restored.missing = (await this.checkOriginals()).length;
    if (!fs.existsSync(this.dbFile) || this.damaged || this.restored || this.rebuilt || this.reindexed) await this.flush();
    if (fresh || !fs.existsSync(path.join(this.root, 'desktop.ini'))) await this.packageFolder().catch(() => {});
    // Empty out Recently Deleted after 30 days, like a phone does.
    const cutoff = Date.now() - TRASH_DAYS * 86400000;
    const old = this.db.items.filter(i => i.deleted && i.deleted < cutoff).map(i => i.id);
    // If the Recycle Bin won't take some, they stay in Recently Deleted and get tried again next time.
    // Not on the start that just recovered the index: let the person see the library first.
    if (old.length && !this.restored && !this.rebuilt) await this.purge(old).catch(() => {});
    fsp.rm(path.join(this.cache, 'staging'), { recursive: true, force: true }).catch(() => {});
  }

  // The lookup tables that go with the index, rebuilt whenever the index is replaced.
  buildMaps() {
    this.byId = new Map(this.db.items.map(i => [i.id, i]));
    this.hashes = new Set(this.db.items.map(i => i.hash));
    this.known = new Set(this.db.items.map(i => keyOf(i.name, i.size)));
    if (!Array.isArray(this.db.hiddenHashes)) this.db.hiddenHashes = [];
    if (!Array.isArray(this.db.cleanupKept)) this.db.cleanupKept = [];
    for (const h of this.db.hiddenHashes) this.hashes.add(h);
  }

  // Swaps in an index from a snapshot, on a library that is already open. The index it replaces
  // is kept next to it. Photos that are in Originals but not in the snapshot are added.
  async restoreFrom(snap) {
    const db = await readIndex(snap.file);
    if (!db.items.length) throw new Error('That copy of the index has no photos in it.');
    await fsp.copyFile(this.dbFile, this.dbFile + '.replaced-' + Date.now()).catch(() => {});
    this.db = db;
    const reconciled = await this.reconcile();
    this.buildMaps();
    await this.flush();
    return { from: snap.name, time: snap.time, items: db.items.length, reconciled };
  }

  // The index can't be used, but there are photos. Use the newest copy of the index that opens
  // and has photos in it. With none, rebuild the list from the photos themselves. No file is
  // moved, copied or changed either way: they are already where they belong.
  async recover() {
    const snap = snapshots.newestUsable(this.root);
    let db = null;
    if (snap) { try { db = await readIndex(snap.file); } catch { db = null; } }
    if (db && db.items.length) {
      this.db = db;
      // Photos added after that copy was taken are in Originals but not in it.
      const reconciled = await this.reconcile();
      this.restored = { from: snap.name, time: snap.time, items: db.items.length, reconciled, missing: 0 };
      return db;
    }
    const files = await this.originalFiles();
    const items = await this.itemsFromFiles(files);
    this.skipped = files.length - items.length;
    db = { version: 1, items, albums: [] };
    if (items.length) { this.pairLivePhotos(items); this.pairStacks(items); this.rebuilt = items.length; }
    return db;
  }

  originalFiles() {
    const out = [];
    return walk(path.join(this.root, 'Originals'), out).then(() => out);
  }

  relOf(file) {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  // Adds photos and videos found in Originals that the index doesn't list. Returns how many.
  async reconcile() {
    const have = new Set(this.db.items.map(i => i.file.toLowerCase()));
    const extra = (await this.originalFiles()).filter(f => !have.has(this.relOf(f).toLowerCase()));
    const items = await this.itemsFromFiles(extra);
    this.skipped = (this.skipped || 0) + extra.length - items.length;
    this.db.items.push(...items);
    this.pairLivePhotos(items);
    this.pairStacks();
    return items.length;
  }

  async itemsFromFiles(files) {
    const out = [];
    for (let i = 0; i < files.length; i += 6) {
      const got = await Promise.all(files.slice(i, i + 6).map(f => this.itemFromFile(f).catch(e => { console.error('could not read', f, e.message); return null; })));
      for (const it of got) if (it) out.push(it);
    }
    return out;
  }

  // Photos that are in Originals but not in the index. They get there when the app is killed
  // after a file is copied in and before the index is written (the index is saved right after an
  // import, but a kill can still land in between). Adds them, and only adds. Nothing is moved,
  // changed or removed.
  //
  // Left alone, and counted:
  //   - a file whose content is already in the library, or is a hidden photo's (hiddenHashes). A
  //     plaintext copy of a hidden photo that a failed delete left behind must not show up as
  //     visible. Its hash is kept for exactly that.
  //   - files that aren't photos or videos, .part files (they have no media extension), and
  //     everything outside Originals (database, thumbnails, .vault): originalFiles() only reads
  //     Originals and only media extensions.
  // Stops, adding nothing more, if an import starts. Returns { added, items, hidden, duplicates, busy }.
  async adoptUnlisted() {
    const out = { added: 0, items: [], hidden: 0, duplicates: 0, busy: false };
    if (this.importing) { out.busy = true; return out; }
    const have = new Set(this.db.items.map(i => i.file.toLowerCase()));
    const extra = (await this.originalFiles()).filter(f => !have.has(this.relOf(f).toLowerCase()));
    const hiddenHashes = new Set(this.db.hiddenHashes || []);
    for (let i = 0; i < extra.length; i += 6) {
      const got = await Promise.all(extra.slice(i, i + 6).map(f => this.itemFromFile(f).catch(() => null)));
      // Checked after the waiting, right before touching the index, so an import that began
      // meanwhile can't be raced.
      if (this.importing) { out.busy = true; break; }
      for (const it of got) {
        if (!it) continue;
        if (this.hashes.has(it.hash)) { if (hiddenHashes.has(it.hash)) out.hidden++; else out.duplicates++; continue; }
        if (this.byId.has(it.id) || this.db.items.some(x => x.file.toLowerCase() === it.file.toLowerCase())) continue;
        this.db.items.push(it);
        this.byId.set(it.id, it);
        this.hashes.add(it.hash);
        this.known.add(keyOf(it.name, it.size));
        out.items.push(it);
      }
    }
    out.added = out.items.length;
    if (out.added) {
      const hidden = this.pairLivePhotos(out.items).concat(this.pairStacks());
      await this.flush();
      this.emit('added', out.items);
      if (hidden.length) this.emit('changed', hidden);
    }
    return out;
  }

  async itemFromFile(file) {
    const kind = kindOf(file);
    if (!kind) return null;
    const st = await fsp.stat(file);
    const hash = await quickHash(file, st.size);
    const meta = await readMeta(file, kind, st);
    // The file was created when it was imported, which is the closest thing to "added" that's left.
    return makeItem({ root: this.root, dest: file, name: path.basename(file), kind, st, meta, hash, added: st.birthtimeMs || st.mtimeMs });
  }

  // Items whose original file can't be found. Checked in small batches so the app stays
  // responsive on a big library. Reports them. It never removes anything from the index.
  async checkOriginals() {
    const items = [...this.db.items];
    const missing = [];
    for (let i = 0; i < items.length; i += 200) {
      await Promise.all(items.slice(i, i + 200).map(async it => {
        try { await fsp.access(this.originalPath(it)); } catch { missing.push(it); }
      }));
      await new Promise(r => setImmediate(r));
    }
    return missing;
  }

  // Makes the library look like one file in Explorer: our icon, a tooltip, a warning before
  // it's moved or deleted, and everything inside hidden. Same idea as a Mac .photoslibrary.
  async packageFolder() {
    const { execFile } = require('child_process');
    const run = (args) => new Promise(r => execFile('attrib', args, { windowsHide: true }, () => r()));
    const ico = path.join(__dirname, 'renderer', 'icon.ico');
    if (fs.existsSync(ico)) await fsp.copyFile(ico, path.join(this.root, '.icon.ico'));
    const ini = path.join(this.root, 'desktop.ini');
    await run(['-h', '-s', '-r', ini]);
    const text = ['[.ShellClassInfo]', 'IconResource=.icon.ico,0',
      'InfoTip=Lightbox photo library. Open it with the Lightbox app, not by hand.', 'ConfirmFileOp=1', ''].join(String.fromCharCode(13, 10));
    await fsp.writeFile(ini, String.fromCharCode(0xfeff) + text, 'utf16le');
    for (const f of [ini, path.join(this.root, '.icon.ico')]) await run(['+h', '+s', f]);
    for (const f of ['Originals', '.cache', '.vault', 'database', '.picker']) if (fs.existsSync(path.join(this.root, f))) await run(['+h', path.join(this.root, f)]);
    await run(['+r', this.root]);
  }

  // Writes are batched: every 400 ms normally, every 3 s while an import is adding files.
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.flush().catch(() => {}); }, this.importing ? 3000 : 400);
  }

  // One write at a time, each through its own temp file. A write that finishes after a newer one
  // (only possible against flushSync at quit) is dropped instead of putting old data back.
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const run = async () => {
      const gen = ++this.gen;
      const tmp = `${this.dbFile}.${gen}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(this.db));
      if (gen < this.committed) return fsp.rm(tmp, { force: true });
      await fsp.rename(tmp, this.dbFile);
      this.committed = gen;
    };
    this.writes = this.writes.then(run, run);
    return this.writes;
  }

  flushSync() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const gen = ++this.gen;
    const tmp = `${this.dbFile}.${gen}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.db));
    fs.renameSync(tmp, this.dbFile);
    this.committed = gen;
  }

  // Writes the index right now, even if nothing is waiting to be saved. For quitting, and for
  // taking a copy of it, where the file on disk has to be the latest.
  writeSync() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const gen = ++this.gen;
    const tmp = `${this.dbFile}.${gen}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.db));
    fs.renameSync(tmp, this.dbFile);
    this.committed = gen;
  }

  // At quit: don't leave a half-copied file behind.
  abortCopy() {
    if (this.partFile) { try { fs.rmSync(this.partFile, { force: true }); } catch { /* gone */ } }
  }

  snapshot() {
    return { root: this.root, items: this.db.items, albums: this.db.albums };
  }

  // library.json is a plain file anyone can edit, so a path in it must stay inside the library.
  originalPath(item) {
    const p = path.resolve(this.root, item.file);
    if (!p.startsWith(path.resolve(this.root) + path.sep)) throw new Error('That file is outside the library.');
    return p;
  }

  thumbFile(id) {
    return path.join(this.cache, 'thumbs', id.slice(0, 2), id + '.jpg');
  }

  // Grid thumbnail for a library item, made on first request and kept on disk.
  thumb(id, urgent) {
    if (this.thumbs.has(id)) return this.thumbs.get(id);
    const item = this.byId.get(id);
    if (!item) return Promise.resolve(null);
    const out = this.thumbFile(id);
    const p = (async () => {
      if (fs.existsSync(out)) return out;
      return this.thumbPool(async () => {
        try {
          const img = await nativeImage.createThumbnailFromPath(this.originalPath(item), { width: THUMB_BOX, height: THUMB_BOX });
          if (img.isEmpty()) throw new Error('empty');
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await fsp.writeFile(out, img.toJPEG(82));
          const { width, height } = img.getSize();
          const ar = +(width / height).toFixed(4);
          if (item.ar !== ar || item.noThumb) {
            item.ar = ar;
            delete item.noThumb;
            this.save();
            this.emit('changed', [item]);
          }
          return out;
        } catch {
          if (!item.noThumb) { item.noThumb = true; this.save(); this.emit('changed', [item]); }
          return null;
        }
      }, urgent);
    })();
    this.thumbs.set(id, p);
    p.then(r => { if (!r) this.thumbs.delete(id); });
    return p;
  }

  // A thumbnail the renderer drew itself (a video frame), for files Windows can't thumbnail.
  async putThumb(id, jpegBase64, ar) {
    const item = this.byId.get(id);
    if (!item) return;
    const out = this.thumbFile(id);
    await fsp.mkdir(path.dirname(out), { recursive: true });
    await fsp.writeFile(out, Buffer.from(jpegBase64, 'base64'));
    this.thumbs.set(id, Promise.resolve(out));
    item.ar = ar;
    delete item.noThumb;
    this.save();
    this.emit('changed', [item]);
  }

  // A thumbnail and a full-size JPEG made straight from a file that is not in the library (Hidden
  // import). They come back as bytes: nothing is written to disk here. Null when Windows can't read it.
  async thumbBytes(file) {
    try {
      const img = await nativeImage.createThumbnailFromPath(file, { width: THUMB_BOX, height: THUMB_BOX });
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      return { buf: img.toJPEG(82), ar: +(width / height).toFixed(4) };
    } catch { return null; }
  }
  async previewBytes(file) {
    try {
      const img = await nativeImage.createThumbnailFromPath(file, { width: PREVIEW_BOX, height: PREVIEW_BOX });
      return img.isEmpty() ? null : img.toJPEG(90);
    } catch { return null; }
  }

  // A full-size JPEG for photos Chromium can't decode (HEIC, RAW, TIFF), via the Windows codecs.
  preview(id) {
    if (this.previews.has(id)) return this.previews.get(id);
    const item = this.byId.get(id);
    if (!item) return Promise.resolve(null);
    const out = path.join(this.cache, 'previews', id + '.jpg');
    const p = (async () => {
      if (fs.existsSync(out)) return out;
      try {
        const img = await nativeImage.createThumbnailFromPath(this.originalPath(item), { width: PREVIEW_BOX, height: PREVIEW_BOX });
        if (img.isEmpty()) return null;
        await fsp.writeFile(out, img.toJPEG(90));
        return out;
      } catch { return null; }
    })();
    this.previews.set(id, p);
    p.then(r => { if (!r) this.previews.delete(id); });
    return p;
  }

  clearSourceThumbs() { this.srcThumbs.clear(); }

  // Thumbnail for a file on a card or drive that hasn't been imported yet. Kept in memory only,
  // and only for the source being looked at (cleared when another one is opened).
  sourceThumb(file) {
    if (this.srcThumbs.has(file)) return this.srcThumbs.get(file);
    const p = this.thumbPool(async () => {
      try {
        const img = await nativeImage.createThumbnailFromPath(file, { width: 360, height: 360 });
        return img.isEmpty() ? null : img.toJPEG(78);
      } catch { return null; }
    });
    this.srcThumbs.set(file, p);
    if (this.srcThumbs.size > 1500) this.srcThumbs.delete(this.srcThumbs.keys().next().value);
    return p;
  }

  static isWebPhoto(item) { return WEB_PHOTO.has(item.ext); }
  static isWebVideo(item) { return WEB_VIDEO.has(item.ext); }

  knows(name, size) { return this.known.has(keyOf(name, size)); }

  // Lists the photos and videos in a folder or drive, newest first, marking ones already in the library.
  async scanSource(dir) {
    const files = [];
    await walk(dir, files);
    const out = [];
    for (const f of files) {
      try {
        const st = await fsp.stat(f);
        const name = path.basename(f);
        out.push({ path: f, name, size: st.size, mtime: st.mtimeMs, kind: kindOf(f), known: this.known.has(keyOf(name, st.size)) });
      } catch { /* vanished */ }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  }

  // Copies files into the library. `move` is for staged phone files, which we own.
  async importFiles(files, { move = false, label, signal } = {}) {
    if (this.importing) throw new Error('An import is already running.');
    const job = { total: files.length, done: 0, added: 0, skipped: 0, failed: 0, label, cancelled: false };
    this.importing = job;
    const batch = [];
    const added = [];
    let lastEmit = 0, lastProgress = 0;
    // New items go out every 250 ms and progress about 10 times a second, not once per file.
    const flushBatch = (force) => {
      const now = Date.now();
      if (batch.length && (force || now - lastEmit > 250)) {
        this.emit('added', batch.splice(0));
        lastEmit = now;
      }
      if (force || now - lastProgress > 100) { this.emit('progress', { ...job }); lastProgress = now; }
    };
    try {
      for (const src of files) {
        if (job.cancelled || signal?.aborted) break;
        try {
          const item = await this.importOne(src, move);
          if (item) { batch.push(item); added.push(item); job.added++; } else job.skipped++;
        } catch (e) {
          job.failed++;
          console.error('import failed', src, e.message);
        }
        job.done++;
        flushBatch(false);
      }
      const hidden = this.pairLivePhotos(added).concat(this.pairStacks());
      flushBatch(true);
      if (hidden.length) this.emit('changed', hidden);
      this.save();
      return { ...job, ids: added.map(i => i.id) };
    } finally {
      this.importing = null;
      this.emit('progress', null);
      // Written now, not in three seconds. A crash in that gap would leave photos in Originals
      // that the index doesn't list.
      await this.flush().catch(() => {});
    }
  }

  async importOne(src, move) {
    const kind = kindOf(src);
    if (!kind) return null;
    const st = await fsp.stat(src);
    const hash = await quickHash(src, st.size);
    if (this.hashes.has(hash)) {
      // The fingerprint is only the size and the two ends of the file. It says "maybe the same".
      // Only a full comparison says "same", and only then is the source thrown away.
      const mates = this.db.items.filter(i => i.hash === hash);
      // Only a hidden photo has this fingerprint, and it can't be compared. Leave the source alone.
      if (!mates.length) return null;
      for (const it of mates) {
        let file;
        try { file = this.originalPath(it); } catch { continue; }
        if (path.resolve(src).toLowerCase() === file.toLowerCase()) return null; // that is the library's own copy
        if (await sameFile(src, file)) {
          if (move) await shell.trashItem(src).catch(() => {});
          return null;
        }
      }
      // Same fingerprint, different photo (or the library's copy is gone): import it like any other.
    }
    const meta = await readMeta(src, kind, st);
    const d = new Date(meta.taken);
    const dir = path.join(this.root, 'Originals', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'));
    await fsp.mkdir(dir, { recursive: true });
    const name = path.basename(src);
    const ext = path.extname(name);
    const base = name.slice(0, -ext.length || undefined);
    let dest = path.join(dir, name);
    for (let n = 2; fs.existsSync(dest); n++) dest = path.join(dir, `${base} (${n})${ext}`);
    // Copies land as .part and get their real name only once complete, so a crash or a pulled
    // card never leaves a cut-off photo in Originals.
    const copyIn = async () => {
      const part = dest + '.part';
      this.partFile = part;
      try {
        await fsp.copyFile(src, part);
        if ((await fsp.stat(part)).size !== st.size) throw new Error('The copy came out a different size.');
        await fsp.rename(part, dest);
      } catch (e) {
        await fsp.rm(part, { force: true }).catch(() => {});
        throw e;
      } finally { this.partFile = null; }
    };
    if (move) {
      // A rename on the same drive is all-or-nothing. Across drives, copy first, then remove the source.
      try { await fsp.rename(src, dest); } catch { await copyIn(); await fsp.rm(src, { force: true }); }
    } else {
      await copyIn();
    }
    await fsp.utimes(dest, new Date(), new Date(st.mtimeMs)).catch(() => {});
    const item = makeItem({ root: this.root, dest, name, kind, st, meta, hash });
    this.db.items.push(item);
    this.byId.set(item.id, item);
    this.hashes.add(hash);
    this.known.add(keyOf(name, st.size));
    this.thumb(item.id); // warm the cache in the background
    return item;
  }

  // A Live Photo is a still plus a short clip with the same name. Show it as one item.
  pairLivePhotos(items) {
    const stills = new Map();
    for (const i of items) if (i.kind === 'photo') stills.set(path.posix.dirname(i.file) + '/' + i.name.replace(/\.[^.]+$/, '').toLowerCase(), i);
    const hidden = [];
    for (const v of items) {
      if (v.kind !== 'video' || !(v.duration <= 4)) continue;
      const still = stills.get(path.posix.dirname(v.file) + '/' + v.name.replace(/\.[^.]+$/, '').toLowerCase());
      if (!still) continue;
      still.live = v.id;
      v.liveOf = still.id;
      hidden.push(still, v);
    }
    return hidden;
  }

  // A RAW and a JPEG/HEIC of the same shot, in the same folder with the same name, show as one
  // item: the JPEG is shown (`raw` = the RAW's id), the RAW is hidden (`rawOf` = the JPEG's id).
  // Looks at the whole library so a RAW imported later still finds its JPEG. Two or more
  // candidates for one name pair with nothing. No file is touched. Returns the items it changed.
  pairRawJpeg(items = this.db.items) {
    const byId = new Map(items.map(i => [i.id, i]));
    const changed = [];
    // A link is only good if both ends agree. Anything else (a half-deleted pair, an older
    // version that removed one side) would leave a photo hidden for nothing.
    for (const i of items) {
      if (i.raw && byId.get(i.raw)?.rawOf !== i.id) { delete i.raw; changed.push(i); }
      if (i.rawOf && byId.get(i.rawOf)?.raw !== i.id) { delete i.rawOf; changed.push(i); }
    }
    const groups = new Map();
    for (const i of items) {
      if (i.kind !== 'photo' || i.deleted || i.raw || i.rawOf || i.live || i.liveOf || !i.name) continue;
      const ext = path.extname(i.name).toLowerCase();
      const side = RAW_EXT.has(ext) ? 'raws' : RAW_COVER.has(ext) ? 'jpgs' : null;
      if (!side) continue;
      const key = path.posix.dirname(i.file).toLowerCase() + '/' + i.name.slice(0, -ext.length).toLowerCase();
      let g = groups.get(key);
      if (!g) groups.set(key, g = { raws: [], jpgs: [] });
      g[side].push(i);
    }
    for (const g of groups.values()) {
      if (g.raws.length !== 1 || g.jpgs.length !== 1) continue;
      const [raw] = g.raws, [jpg] = g.jpgs;
      // Camera file numbers repeat, so a name match alone could join two different shots. A real
      // pair is written at the same moment. Without both dates, leave them apart.
      const gap = Math.abs(new Date(raw.taken) - new Date(jpg.taken));
      if (!(gap <= 2000)) continue;
      jpg.raw = raw.id;
      raw.rawOf = jpg.id;
      changed.push(jpg, raw);
    }
    return changed;
  }

  // One-time pass over a library that existed before bursts: an iPhone's burst id is in the file's
  // EXIF, and was only read at import. Reads just that one tag from Apple photos that have none yet,
  // a few at a time with a pause between, then groups once. READ ONLY: no photo is written to,
  // moved or renamed, and a file that can't be read is skipped. `db.burstScan = 1` says it is done,
  // so it runs once per library. Each photo it has looked at carries `burstChecked` until the end,
  // so a stop (app closed, an import started) carries on where it was. `pause()` says to stop now
  // (an import is running). Returns { state: 'done' | 'paused' | 'already', checked, found, grouped }.
  async backfillBurstIds({ pause = () => false, batch = 20, gap = 60 } = {}) {
    const out = { state: 'done', checked: 0, found: 0, grouped: 0 };
    if (this.db.burstScan === 1) return { ...out, state: 'already' };
    const todo = this.db.items.filter(i => i.kind === 'photo' && !i.deleted && !i.burstId && !i.burstChecked && /apple/i.test(i.camera?.make || ''));
    for (let k = 0; k < todo.length; k += batch) {
      if (this.scanStop || pause() || this.importing) { this.save(); return { ...out, state: 'paused' }; }
      for (const it of todo.slice(k, k + batch)) {
        let file;
        try { file = this.originalPath(it); } catch { it.burstChecked = 1; continue; }
        try {
          const x = await exifr.parse(file, { tiff: false, ifd0: false, exif: true, gps: false, xmp: false, icc: false, iptc: false, ifd1: false, makerNote: true, pick: ['makerNote'] });
          const id = appleBurstId(x?.makerNote ?? x?.MakerNote);
          if (id) { it.burstId = id; out.found++; }
        } catch { /* unreadable or gone: skipped */ }
        it.burstChecked = 1;
        out.checked++;
      }
      this.save();
      await new Promise(r => setTimeout(r, gap));
    }
    for (const i of this.db.items) delete i.burstChecked;
    this.db.burstScan = 1;
    const changed = out.found ? this.pairStacks() : [];
    out.grouped = new Set(changed.filter(i => i.burst).map(i => i.id)).size;
    this.save();
    if (changed.length) this.emit('changed', [...new Set(changed)]);
    return out;
  }

  // Everything that stands several files in for one item: RAW + JPEG pairs first, then bursts.
  pairStacks(items = this.db.items) {
    return this.pairRawJpeg(items).concat(this.pairBursts(items));
  }

  // A burst shows as one item: the cover is shown and lists the other photos (`burst`: their ids),
  // each of which points back (`burstOf`). Grouped only on a real burst signal, never because
  // photos were taken close together:
  //   - Pixel and other Android names with BURST: ..._BURST20190830175200234(_COVER).jpg (one id
  //     for the whole burst) or IMG_20200101_120000_BURST001.jpg, ..._BURST002.jpg (same name before
  //     _BURST). Two or more.
  //   - Samsung's series 20190830_175200_001.jpg, _002, ... Three or more, same folder, same
  //     second-stamped base, taken within 10 s.
  //   - An iPhone's burst id in the file's EXIF (`burstId`). Two or more.
  // Photos already in a Live Photo or a RAW + JPEG pair are left out. No file is touched.
  // Returns the items it changed.
  pairBursts(items = this.db.items) {
    const byId = new Map(items.map(i => [i.id, i]));
    const changed = [];
    // Both ends of a link must agree, or the photo would stay hidden for nothing.
    for (const i of items) {
      if (Array.isArray(i.burst)) {
        const keep = i.burst.filter(id => byId.get(id)?.burstOf === i.id);
        if (keep.length !== i.burst.length) { if (keep.length) i.burst = keep; else delete i.burst; changed.push(i); }
      } else if (i.burst) { delete i.burst; changed.push(i); }
      if (i.burstOf && !byId.get(i.burstOf)?.burst?.includes(i.id)) { delete i.burstOf; changed.push(i); }
    }
    const groups = new Map();
    const add = (key, i, extra) => { let g = groups.get(key); if (!g) groups.set(key, g = { min: 2, spread: 60000, list: [] }); g.list.push({ i, ...extra }); return g; };
    for (const i of items) {
      if (i.kind !== 'photo' || i.deleted || !i.name || i.burst || i.burstOf || i.raw || i.rawOf || i.live || i.liveOf) continue;
      const dir = path.posix.dirname(i.file).toLowerCase();
      let m;
      if ((m = /^(.*?)_?BURST(\d+)(_COVER)?\.[^.]+$/i.exec(i.name))) {
        // A long number is the burst's own id (shared by every frame). A short one counts frames.
        if (m[2].length >= 10) add(`${dir}|id|${m[2]}`, i, { seq: 0, cover: !!m[3] });
        else if (m[1].length >= 3) add(`${dir}|pre|${m[1].toLowerCase()}`, i, { seq: +m[2], cover: !!m[3] });
      } else if ((m = /^(\d{8}_\d{6})_(\d{3})\.(?:jpe?g|heic|heif)$/i.exec(i.name))) {
        const g = add(`${dir}|sam|${m[1]}`, i, { seq: +m[2], cover: false });
        g.min = 3; g.spread = 10000;
      }
      if (i.burstId) add(`apple|${i.burstId}`, i, { seq: 0, cover: false });
    }
    // One photo can match two signals: the first group to take it wins.
    for (const g of groups.values()) {
      const list = g.list.filter(x => !x.i.burstOf && !x.i.burst);
      if (list.length < g.min || new Set(list.map(x => x.i.id)).size !== list.length) continue;
      const times = list.map(x => +new Date(x.i.taken));
      if (times.some(t => !Number.isFinite(t)) || Math.max(...times) - Math.min(...times) > g.spread) continue;
      list.sort((a, b) => (b.cover - a.cover) || (a.seq - b.seq) || (a.i.taken - b.i.taken) || (a.i.name < b.i.name ? -1 : 1));
      const [cover, ...rest] = list.map(x => x.i);
      cover.burst = rest.map(r => r.id);
      for (const r of rest) r.burstOf = cover.id;
      changed.push(cover, ...rest);
    }
    return changed;
  }

  // Makes a burst member the cover. Likes, title and the albums the old cover was in move over.
  setBurstCover(id) {
    const m = this.byId.get(id);
    const oldId = m?.burstOf;
    const changed = makeCover((x) => this.byId.get(x), id);
    if (!changed.length) return [];
    for (const a of this.db.albums) {
      if (!a.items.includes(oldId)) continue;
      a.items = a.items.filter(x => x !== oldId);
      if (!a.items.includes(id)) a.items.push(id);
    }
    this.save();
    this.emit('changed', changed);
    this.emit('albums', this.db.albums);
    return changed;
  }

  // Forget a fingerprint, unless a photo that stays still has it (two different photos can share one).
  releaseHash(hash, going) {
    if (!this.db.items.some(i => i.hash === hash && !going.has(i.id))) this.hashes.delete(hash);
  }

  // Removes items from the index without touching files (the vault has taken them).
  dropItems(ids, keepHashes) {
    const drop = new Set(ids);
    for (const id of ids) {
      const it = this.byId.get(id);
      if (!it) continue;
      this.byId.delete(id);
      this.thumbs.delete(id);
      this.previews.delete(id);
      this.known.delete(keyOf(it.name, it.size));
      if (keepHashes) this.db.hiddenHashes.push(it.hash); else this.releaseHash(it.hash, drop);
    }
    this.db.items = this.db.items.filter(i => !drop.has(i.id));
    for (const a of this.db.albums) a.items = a.items.filter(id => !drop.has(id));
    this.save();
    this.emit('removed', ids);
    this.emit('albums', this.db.albums);
  }

  // Puts an item back (from the vault). Its file must already be at item.file.
  addItem(item) {
    this.db.items.push(item);
    this.byId.set(item.id, item);
    this.db.hiddenHashes = this.db.hiddenHashes.filter(h => h !== item.hash);
    this.hashes.add(item.hash);
    this.known.add(keyOf(item.name, item.size));
    this.save();
    this.emit('added', [item]);
  }

  forgetHiddenHash(hash) {
    this.db.hiddenHashes = this.db.hiddenHashes.filter(h => h !== hash);
    this.hashes.delete(hash);
    this.save();
  }

  // Folder for an original taken at `ms`, and a free file name in it.
  async destFor(name, ms) {
    const d = new Date(ms);
    const dir = path.join(this.root, 'Originals', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'));
    await fsp.mkdir(dir, { recursive: true });
    const ext = path.extname(name);
    const base = name.slice(0, -ext.length || undefined);
    let dest = path.join(dir, name);
    for (let n = 2; fs.existsSync(dest); n++) dest = path.join(dir, `${base} (${n})${ext}`);
    return dest;
  }

  update(ids, patch) {
    const changed = [];
    for (const id of ids) {
      const it = this.byId.get(id);
      if (!it) continue;
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === false) delete it[k]; else it[k] = v;
      }
      changed.push(it);
      for (const pid of partsOf(it)) {
        const part = this.byId.get(pid);
        if (part && 'deleted' in patch) { if (patch.deleted) part.deleted = patch.deleted; else delete part.deleted; changed.push(part); }
      }
    }
    this.save();
    this.emit('changed', changed);
  }

  // Removes items for good. Originals go to the Windows Recycle Bin, not straight off the disk.
  // If the Recycle Bin won't take a file (too big, network drive, bin turned off), the item stays
  // and its id is returned, so the person can choose to delete it permanently instead.
  async purge(ids, { permanent = false } = {}) {
    const all = new Set(ids);
    for (const id of ids) for (const p of partsOf(this.byId.get(id))) all.add(p);
    const stuck = [];
    for (const id of [...all]) {
      const it = this.byId.get(id);
      if (!it) { all.delete(id); continue; }
      let file;
      try { file = this.originalPath(it); } catch { file = null; } // a forged path: drop the entry, touch nothing
      if (file && fs.existsSync(file)) {
        try { await shell.trashItem(file); } catch {
          if (!permanent) { stuck.push(id); all.delete(id); continue; }
          try { await fsp.rm(file, { force: true }); } catch { stuck.push(id); all.delete(id); continue; }
        }
      }
      await fsp.rm(this.thumbFile(id), { force: true }).catch(() => {});
      await fsp.rm(path.join(this.cache, 'previews', id + '.jpg'), { force: true }).catch(() => {});
      this.byId.delete(id);
      this.releaseHash(it.hash, all);
      this.known.delete(keyOf(it.name, it.size));
      this.thumbs.delete(id);
    }
    this.db.items = this.db.items.filter(i => !all.has(i.id));
    // A pair that lost one side (the Recycle Bin refused the other) is two plain photos again.
    for (const i of this.db.items) {
      if (i.raw && all.has(i.raw)) delete i.raw;
      if (i.rawOf && all.has(i.rawOf)) delete i.rawOf;
      if (i.burst) { i.burst = i.burst.filter(x => !all.has(x)); if (!i.burst.length) delete i.burst; }
      if (i.burstOf && all.has(i.burstOf)) delete i.burstOf;
    }
    for (const a of this.db.albums) a.items = a.items.filter(id => !all.has(id));
    this.save();
    if (all.size) { this.emit('removed', [...all]); this.emit('albums', this.db.albums); }
    return { failed: stuck };
  }

  // Puts an unhidden item back into the albums it was in before it was hidden.
  restoreAlbums(id, albumIds) {
    if (!Array.isArray(albumIds) || !albumIds.length) return;
    for (const a of this.db.albums) if (albumIds.includes(a.id) && !a.items.includes(id)) a.items.push(id);
    this.save();
    this.emit('albums', this.db.albums);
  }

  // Clean Up groups the person said to keep as they are.
  cleanupKeep(key) {
    if (!this.db.cleanupKept.includes(key)) this.db.cleanupKept.push(key);
    this.save();
  }

  albumCreate(name, ids = []) {
    const a = { id: newId(), name: name || 'Untitled Album', items: [...new Set(ids)], created: Date.now() };
    this.db.albums.push(a);
    this.save();
    this.emit('albums', this.db.albums);
    return a;
  }

  albumUpdate(id, { name, add, remove, cover }) {
    const a = this.db.albums.find(x => x.id === id);
    if (!a) return;
    if (name !== undefined) a.name = name.trim() || a.name;
    if (add) for (const i of add) if (!a.items.includes(i)) a.items.push(i);
    if (remove) a.items = a.items.filter(i => !remove.includes(i));
    if (cover !== undefined) a.cover = cover;
    this.save();
    this.emit('albums', this.db.albums);
  }

  albumDelete(id) {
    this.db.albums = this.db.albums.filter(a => a.id !== id);
    this.save();
    this.emit('albums', this.db.albums);
  }
}

module.exports = { Library, kindOf, quickHash, sameFile, readMeta, makeItem, walk, appleBurstId, isWebPhoto: (it) => WEB_PHOTO.has(it.ext), PHOTO_EXT, VIDEO_EXT };
