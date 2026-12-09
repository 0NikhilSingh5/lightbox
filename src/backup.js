// Backups to another drive or folder.
//
// full   An exact copy of the library: every original, albums, and Hidden (still encrypted).
//        It is itself a library, so Lightbox can open it to get everything back.
// small  Compressed copies that open anywhere: JPEG photos (2560 px) and H.264 MP4 videos (1080p),
//        in Year / Month folders. About a third of the size.
// tiny   The same, much smaller: 1600 px photos and 720p videos.
//
// Each backup folder has a .lightbox-backup.json that records what's in it, so runs only add
// what's new. Backups never delete anything: a photo deleted from the library stays backed up.
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { quickHash, isWebPhoto } = require('./library');
const { isPart } = require('./groups');

const MARKER = '.lightbox-backup.json';
const LEVELS = {
  small: { edge: 2560, q: 80, vEdge: 1920, cq: 26, crf: 23, maxrate: '8M', audio: '128k' },
  tiny: { edge: 1600, q: 62, vEdge: 1280, cq: 33, crf: 30, maxrate: '2M', audio: '64k' },
};
const FOLDER = { full: 'Lightbox Library (Backup).lightbox', small: 'Lightbox Photos (Small)', tiny: 'Lightbox Photos (Tiny)' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function ffmpegPath() {
  try { return require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked'); } catch { return null; }
}

function run(cmd, args, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    const kill = () => p.kill();
    signal?.addEventListener('abort', kill);
    p.on('error', reject);
    p.on('close', code => {
      signal?.removeEventListener('abort', kill);
      code === 0 ? resolve() : reject(new Error(signal?.aborted ? 'cancelled' : err.trim().split('\n').pop() || 'ffmpeg failed'));
    });
  });
}

async function readJson(file) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; } }
async function writeJson(file, data) {
  await fsp.writeFile(file + '.tmp', JSON.stringify(data));
  await fsp.rename(file + '.tmp', file);
}
const exists = (p) => fsp.access(p).then(() => true, () => false);

class Backups extends EventEmitter {
  constructor(config, save) {
    super();
    this.config = config;           // config.backups: [{ id, dir, kind, auto, last, count, error }]
    this.config.backups ||= [];
    this.save = save;
    this.job = null;
    this.queue = [];
    this.lib = null;
  }

  setLibrary(lib) { this.lib = lib; }

  list() {
    return this.config.backups.map(b => ({
      ...b,
      reachable: fs.existsSync(path.join(b.dir, MARKER)),
      running: this.job?.id === b.id ? { done: this.job.done, total: this.job.total } : null,
      queued: this.queue.includes(b.id),
    }));
  }

  changed() { this.emit('list', this.list()); }

  // A drive can come back with a different letter. Look for the backup's marker on every drive.
  locate() {
    let moved = false;
    for (const b of this.config.backups) {
      if (fs.existsSync(path.join(b.dir, MARKER))) continue;
      // Only a drive-letter backup can move to another letter. A network path (\\server\share)
      // or a long path (\\?\D:\...) stays as it is.
      if (!/^[A-Za-z]:[\\/]/.test(b.dir)) continue;
      const rest = b.dir.slice(2);
      for (let c = 67; c <= 90; c++) {
        const dir = String.fromCharCode(c) + ':' + rest;
        if (dir === b.dir) continue;
        try {
          const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
          if (m.id === b.id) { b.dir = dir; moved = true; break; }
        } catch { /* not here */ }
      }
    }
    if (moved) this.save();
    return moved;
  }

  // Rough sizes for each kind, to show before a backup is made.
  estimate() {
    let full = 0, small = 0, tiny = 0;
    for (const it of this.lib.db.items) {
      full += it.size || 0;
      if (it.deleted || isPart(it)) continue;
      if (it.kind === 'video') {
        const s = it.duration || (it.size / 2e6);
        small += Math.min(it.size, s * 5.2e6 / 8);
        tiny += Math.min(it.size, s * 1.5e6 / 8);
      } else if (it.ext === '.gif') {
        small += it.size; tiny += it.size;
      } else {
        small += Math.min(it.size, 900e3);
        tiny += Math.min(it.size, 260e3);
      }
    }
    return { full, small, tiny };
  }

  async freeSpace(dir) {
    try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return null; }
  }

  async add(parent, kind) {
    if (!FOLDER[kind]) throw new Error('Unknown backup kind');
    const root = path.resolve(this.lib.root).toLowerCase();
    const p = path.resolve(parent).toLowerCase();
    if (p === root || p.startsWith(root + path.sep)) throw new Error('Pick a folder outside the library.');
    const dir = path.join(parent, FOLDER[kind]);
    let marker = await readJson(path.join(dir, MARKER));
    if (marker && this.config.backups.some(b => b.id === marker.id)) throw new Error('That backup is already in the list.');
    await fsp.mkdir(dir, { recursive: true });
    if (!marker) {
      marker = { id: crypto.randomBytes(6).toString('hex'), kind, items: {} };
      await writeJson(path.join(dir, MARKER), marker);
      if (process.platform === 'win32') execFile('attrib', ['+h', path.join(dir, MARKER)], { windowsHide: true }, () => {});
    }
    const b = { id: marker.id, dir, kind: marker.kind, auto: true, created: Date.now() };
    this.config.backups.push(b);
    this.save();
    this.changed();
    this.start(b.id);
    return b;
  }

  remove(id) {
    if (this.job?.id === id) this.job.ctl.abort();
    this.queue = this.queue.filter(x => x !== id);
    this.config.backups = this.config.backups.filter(b => b.id !== id);
    this.save();
    this.changed();
  }

  cancel() {
    this.queue = [];
    this.job?.ctl.abort();
  }

  // Runs every automatic backup whose drive is plugged in, a little after things settle.
  schedule(delay = 20000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.lib) return;
      this.locate();
      for (const b of this.config.backups) if (b.auto && fs.existsSync(path.join(b.dir, MARKER))) this.start(b.id);
    }, delay);
  }

  start(id) {
    if (this.job?.id === id || this.queue.includes(id)) return;
    this.queue.push(id);
    this.changed();
    this.drain();
  }

  async drain() {
    if (this.job || !this.queue.length) return;
    const id = this.queue.shift();
    const b = this.config.backups.find(x => x.id === id);
    if (!b) return this.drain();
    this.job = { id, done: 0, total: 0, ctl: new AbortController(), name: path.basename(path.dirname(b.dir)) || b.dir };
    this.changed();
    try {
      const r = await this.runOne(b, this.job);
      b.last = Date.now();
      b.count = r.count;
      b.size = r.size;
      b.error = r.failed ? `${r.failed} item${r.failed === 1 ? '' : 's'} couldn’t be copied` : null;
      this.emit('done', { id, added: r.added, failed: r.failed, name: b.dir });
    } catch (e) {
      b.error = e.message === 'cancelled' ? null : e.message;
      if (e.message !== 'cancelled') this.emit('done', { id, error: e.message, name: b.dir });
    } finally {
      this.job = null;
      this.save();
      this.changed();
      this.drain();
    }
  }

  progress(job) {
    const now = Date.now();
    if (now - (job.lastEmit || 0) < 300 && job.done < job.total) return;
    job.lastEmit = now;
    this.emit('progress', { id: job.id, done: job.done, total: job.total, name: job.name });
  }

  async runOne(b, job) {
    const lib = this.lib;
    const markerFile = path.join(b.dir, MARKER);
    const marker = await readJson(markerFile);
    if (!marker) throw new Error('The backup drive isn’t connected.');
    marker.items ||= {};
    const signal = job.ctl.signal;
    const items = lib.db.items.filter(it => !marker.items[it.id] && (b.kind === 'full' || (!it.deleted && !isPart(it))));
    job.total = items.length;
    this.progress(job);

    // Check there's room before starting.
    const need = b.kind === 'full' ? items.reduce((s, i) => s + (i.size || 0), 0) : items.length * (b.kind === 'small' ? 1.2e6 : 0.4e6);
    const free = await this.freeSpace(b.dir);
    if (free !== null && need > free) {
      throw new Error(`Not enough space: needs about ${(need / 1e9).toFixed(1)} GB, the drive has ${(free / 1e9).toFixed(1)} GB free.`);
    }

    const used = new Set(Object.values(marker.items).map(x => x.file.toLowerCase()));
    let added = 0, failed = 0, sinceSave = 0;
    const encoder = b.kind === 'full' ? null : await this.videoEncoder();
    for (const it of items) {
      if (signal.aborted) break;
      try {
        const rec = b.kind === 'full' ? await this.copyOriginal(b, it) : await this.compress(b, it, LEVELS[b.kind], used, encoder, signal);
        if (rec) { marker.items[it.id] = rec; used.add(rec.file.toLowerCase()); added++; }
      } catch (e) {
        if (signal.aborted) break;
        failed++;
        console.error('backup', it.name, e.message);
      }
      job.done++;
      this.progress(job);
      if (++sinceSave >= 25) { sinceSave = 0; await writeJson(markerFile, marker); }
    }
    if (b.kind === 'full' && !signal.aborted) await this.copyExtras(b);
    marker.last = Date.now();
    await writeJson(markerFile, marker);
    if (signal.aborted) throw new Error('cancelled');
    const recs = Object.values(marker.items);
    return { added, failed, count: recs.length, size: recs.reduce((s, r) => s + (r.size || 0), 0) };
  }

  // ---- full copies

  async copyOriginal(b, it) {
    const src = this.lib.originalPath(it);
    const dest = path.join(b.dir, it.file);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await fsp.copyFile(src, dest + '.part');
      const st = await fsp.stat(dest + '.part');
      // Read the copy back and check it matches the original.
      if (st.size === it.size && await quickHash(dest + '.part', st.size) === it.hash) {
        await fsp.rename(dest + '.part', dest);
        await fsp.utimes(dest, new Date(), (await fsp.stat(src)).mtime).catch(() => {});
        return { file: it.file, size: it.size };
      }
    }
    await fsp.rm(dest + '.part', { force: true });
    throw new Error('The copy didn’t match the original');
  }

  // The index (albums, edits) and Hidden, which stays encrypted.
  async copyExtras(b) {
    const lib = this.lib;
    await lib.flush();
    await fsp.mkdir(path.join(b.dir, 'database'), { recursive: true });
    await fsp.copyFile(lib.dbFile, path.join(b.dir, 'database', 'library.json'));
    const vault = path.join(lib.root, '.vault');
    if (await exists(vault)) await this.mirror(vault, path.join(b.dir, '.vault'));
    const ico = path.join(lib.root, '.icon.ico');
    if (await exists(ico) && !(await exists(path.join(b.dir, '.icon.ico')))) {
      await fsp.copyFile(ico, path.join(b.dir, '.icon.ico')).catch(() => {});
      await fsp.copyFile(path.join(lib.root, 'desktop.ini'), path.join(b.dir, 'desktop.ini')).catch(() => {});
      execFile('attrib', ['+r', b.dir], { windowsHide: true }, () => {});
    }
  }

  async mirror(src, dest) {
    await fsp.mkdir(dest, { recursive: true });
    for (const e of await fsp.readdir(src, { withFileTypes: true })) {
      const s = path.join(src, e.name), d = path.join(dest, e.name);
      if (e.isDirectory()) { await this.mirror(s, d); continue; }
      const [a, z] = await Promise.all([fsp.stat(s), fsp.stat(d).catch(() => null)]);
      if (!z || z.size !== a.size || z.mtimeMs < a.mtimeMs) {
        await fsp.copyFile(s, d + '.part');
        await fsp.rename(d + '.part', d);
      }
    }
  }

  // ---- compressed copies

  async videoEncoder() {
    if (this.encoder !== undefined) return this.encoder;
    const ff = ffmpegPath();
    if (!ff) return (this.encoder = null);
    try {
      await run(ff, ['-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-']);
      this.encoder = 'nvenc';
    } catch {
      this.encoder = 'x264';
    }
    return this.encoder;
  }

  target(b, it, ext, used) {
    const d = new Date(it.taken);
    const folder = path.join(String(d.getFullYear()), `${String(d.getMonth() + 1).padStart(2, '0')} ${MONTHS[d.getMonth()]}`);
    let base = (it.title || it.name.replace(/\.[^.]+$/, '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    // Windows won't make a file whose name ends in a dot or space, or is CON, NUL, AUX, COM1 and so on.
    base = base.replace(/[. ]+$/, '') || 'Photo';
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(base)) base += '_';
    let rel = path.join(folder, base + ext);
    for (let n = 2; used.has(rel.toLowerCase()) || fs.existsSync(path.join(b.dir, rel)); n++) rel = path.join(folder, `${base} (${n})${ext}`);
    return rel;
  }

  async compress(b, it, L, used, encoder, signal) {
    const lib = this.lib;
    if (it.kind === 'video') {
      const rel = this.target(b, it, '.mp4', used);
      const dest = path.join(b.dir, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const ff = ffmpegPath();
      if (!ff) throw new Error('Video compression isn’t available');
      const scale = `scale='if(gt(iw,ih),min(${L.vEdge},iw),-2)':'if(gt(iw,ih),-2,min(${L.vEdge},ih))',format=yuv420p`;
      const v = encoder === 'nvenc'
        ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(L.cq), '-b:v', '0', '-maxrate', L.maxrate, '-bufsize', L.maxrate.replace('M', '') * 2 + 'M']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(L.crf), '-maxrate', L.maxrate, '-bufsize', L.maxrate.replace('M', '') * 2 + 'M'];
      await run(ff, ['-hide_banner', '-nostdin', '-y', '-i', lib.originalPath(it), '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale, ...v,
        '-c:a', 'aac', '-b:a', L.audio, '-map_metadata', '0', '-movflags', '+faststart', '-f', 'mp4', dest + '.part'], signal);
      await fsp.rename(dest + '.part', dest);
      return this.finish(dest, rel, it);
    }
    const sharp = require('sharp');
    if (it.ext === '.gif') {
      // Animated GIFs stay as they are.
      const rel = this.target(b, it, '.gif', used);
      const dest = path.join(b.dir, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(lib.originalPath(it), dest);
      return this.finish(dest, rel, it);
    }
    // HEIC, RAW and TIFF go through the Windows codecs (the same full-size preview the viewer uses).
    const web = isWebPhoto(it);
    const src = web ? lib.originalPath(it) : await lib.preview(it.id);
    if (!src) throw new Error('Windows can’t read this photo');
    const rel = this.target(b, it, '.jpg', used);
    const dest = path.join(b.dir, rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const stamp = new Date(it.taken - new Date(it.taken).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, ':');
    let img = sharp(src, { failOn: 'none', limitInputPixels: false }).autoOrient();
    if (it.rot) img = img.rotate(it.rot);
    img = img.resize({ width: L.edge, height: L.edge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: L.q, mozjpeg: true });
    img = web ? img.keepExif().withExifMerge({ IFD0: { Orientation: '1' } }) : img.withExif({ IFD0: { DateTime: stamp }, IFD2: { DateTimeOriginal: stamp } });
    await img.toFile(dest + '.part');
    // A small JPEG can come out bigger after re-saving. Keep the original then.
    const outSize = (await fsp.stat(dest + '.part')).size;
    if (/\.jpe?g$/.test(it.ext) && !it.rot && outSize >= it.size && Math.max(it.w || 0, it.h || 0) <= L.edge) {
      await fsp.copyFile(lib.originalPath(it), dest + '.part');
    }
    await fsp.rename(dest + '.part', dest);
    return this.finish(dest, rel, it);
  }

  async finish(dest, rel, it) {
    const t = new Date(it.taken);
    await fsp.utimes(dest, t, t).catch(() => {});
    return { file: rel.split(path.sep).join('/'), size: (await fsp.stat(dest)).size };
  }
}

module.exports = { Backups, FOLDER };
