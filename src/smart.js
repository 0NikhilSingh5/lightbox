// Smart search and Clean Up.
//
// Looks at every photo and video once (in a worker thread) and keeps what it learned in
// <library>/.cache/smart/clip-b16.bin. Hidden items are never looked at, and leave the file
// as soon as they're hidden.
const { Worker } = require('worker_threads');
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { isPart } = require('./groups');

const DIM = 512;
const REC = 16 + 8 + 4 + DIM * 4; // id, dhash, sharpness, vector
const BATCH = 16;
// The model takes about a gigabyte while it's loaded. Once everything is looked at, it's let go
// after a minute of quiet. A search brings back only the small text half, in a second or two.
const IDLE = 60 * 1000;

// A photo matches when it fits the search clearly better than it fits plain descriptions
// like "a photo" or "a screenshot". Raw scores alone can't tell "a bit like a dog" from
// "a dog", so a search for something that isn't in the library would show noise.
const NEUTRAL = ['a photo', 'a picture', 'an image', 'a screenshot', 'a wallpaper', 'an illustration', 'a drawing', 'a photo of something'];
const MIN_P = 0.1;      // share of the match the search has to win against the plain descriptions
const MIN_SCORE = 0.19;
// Matches far below the best one are noise: in a library of landscapes, "mountains" scores
// every field and beach a little. So keep only what's close to the best match.
const NEAR_BEST = 0.035;

// Clean Up: how alike two photos must be to count as the same shot.
const SIMILAR = 0.93;      // CLIP similarity, for photos taken close together
const SIMILAR_WINDOW = 3 * 60 * 1000;
const DUP_BITS = 6;        // dhash distance, for copies taken at any time
const DUP_CLIP = 0.9;

const popcount = (x) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
const dot = (a, b) => { let s = 0; for (let i = 0; i < DIM; i++) s += a[i] * b[i]; return s; };

class Smart extends EventEmitter {
  constructor(lib, modelDir) {
    super();
    this.lib = lib;
    this.modelDir = modelDir;
    this.file = path.join(lib.cache, 'smart', 'clip-b16.bin');
    this.index = new Map();   // id -> { vec, dh: [hi, lo], sh }
    this.failed = new Set();
    this.state = 'off';       // off | loading | downloading | indexing | ready | error
    this.download = null;
    this.calls = new Map();
    this.n = 0;
    this.onAdded = () => this.pump();
    this.onRemoved = (ids) => this.forget(ids);
  }

  status() {
    const total = this.candidates().length;
    let done = 0;
    for (const it of this.candidates()) if (this.index.has(it.id) || this.failed.has(it.id)) done++;
    return { state: this.state, done, total, download: this.download, device: this.device, error: this.error };
  }

  emitStatus() {
    clearTimeout(this.statusT);
    this.statusT = setTimeout(() => this.emit('status', this.status()), 150);
  }

  candidates() {
    return this.lib.db.items.filter(i => !isPart(i) && !i.noThumb);
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.error = null;
    await this.load();
    this.lib.on('added', this.onAdded);
    this.lib.on('removed', this.onRemoved);
    this.state = 'loading';
    this.emitStatus();
    try {
      await this.spawn('all');
      this.download = null;
      this.state = 'indexing';
      this.emitStatus();
      this.pump();
    } catch (e) {
      this.fail(e);
    }
  }

  // Starts the worker with the parts of the model it needs: 'all' to look at photos,
  // 'text' to search. A text-only worker is swapped for a full one when photos come in.
  async spawn(parts) {
    while (this.spawning) await this.spawning.catch(() => {});
    if (this.stopped) throw new Error('stopped');
    if (this.worker && (this.parts === 'all' || this.parts === parts)) return;
    this.spawning = (async () => {
      if (this.worker) { const old = this.worker; this.worker = null; await old.terminate().catch(() => {}); }
      const w = new Worker(path.join(__dirname, 'smart-worker.js'));
      w.on('message', (m) => {
        // Reloading after a rest reads from disk but reports it as progress too, so only the
        // first start shows it.
        if (m.type === 'download') {
          if (this.state !== 'loading' && this.state !== 'downloading') return;
          this.state = 'downloading';
          this.download = { loaded: m.loaded, total: m.total };
          this.emitStatus();
        } else if (m.type === 'reply') {
          const c = this.calls.get(m.n);
          this.calls.delete(m.n);
          if (c) m.error ? c.reject(new Error(m.error)) : c.resolve(m.result);
        }
      });
      w.on('error', (e) => this.fail(e));
      w.on('exit', () => {
        if (this.worker !== w) return;
        for (const c of this.calls.values()) c.reject(new Error('stopped'));
        this.calls.clear();
        this.worker = null;
        this.parts = null;
      });
      this.worker = w;
      this.parts = parts;
      await fsp.mkdir(this.modelDir, { recursive: true });
      const r = await this.call({ cmd: 'init', cacheDir: this.modelDir, parts });
      if (parts === 'all') this.device = r.device;
    })();
    try { await this.spawning; } finally { this.spawning = null; }
  }

  // Lets go of the model after a quiet minute. The index stays, so nothing is looked at twice.
  rest() {
    clearTimeout(this.idleT);
    this.idleT = setTimeout(() => {
      if (this.pumping || this.spawning || this.calls.size) return this.rest();
      const w = this.worker;
      this.worker = null;
      this.parts = null;
      w?.terminate().catch(() => {});
    }, IDLE);
  }

  fail(e) {
    if (this.stopped) return;
    console.error('smart search', e?.message || e);
    this.error = /fetch|network|ENOTFOUND|ECONN|getaddrinfo/i.test(String(e?.message)) ? 'offline' : String(e?.message || e);
    this.state = 'error';
    this.emitStatus();
    this.stop(true);
  }

  async stop(keepState) {
    this.stopped = true;
    this.started = false;
    clearTimeout(this.idleT);
    this.lib.off('added', this.onAdded);
    this.lib.off('removed', this.onRemoved);
    const w = this.worker;
    this.worker = null;
    if (w) await w.terminate().catch(() => {});
    if (!keepState) { this.state = 'off'; this.emitStatus(); }
    await this.persist();
  }

  // Every call has a deadline, so one stuck image can't stall indexing forever. The first call
  // loads the model, which can take a while on a slow disk, so it gets longer.
  call(msg, ms = this.loadedOnce ? 120000 : 600000) {
    if (!this.worker) return Promise.reject(new Error('stopped'));
    const n = ++this.n;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.calls.delete(n)) return;
        reject(new Error('timed out'));
        // The worker may be wedged. Start it fresh next time it's needed.
        const w = this.worker;
        this.worker = null;
        w?.terminate().catch(() => {});
      }, ms);
      this.calls.set(n, {
        resolve: v => { clearTimeout(timer); this.loadedOnce = true; resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.worker.postMessage({ ...msg, n });
    });
  }

  // ---- the index file

  async load() {
    this.index.clear();
    let buf;
    try { buf = await fsp.readFile(this.file); } catch { return; }
    for (let o = 0; o + REC <= buf.length; o += REC) {
      const id = buf.toString('latin1', o, o + 16);
      if (!this.lib.byId.has(id)) { this.dirty = true; continue; }
      const vec = new Float32Array(DIM);
      for (let i = 0; i < DIM; i++) vec[i] = buf.readFloatLE(o + 28 + i * 4);
      this.index.set(id, { vec, dh: [buf.readUInt32LE(o + 16), buf.readUInt32LE(o + 20)], sh: buf.readFloatLE(o + 24) });
    }
    if (this.dirty) this.persistSoon();
  }

  record(id, e) {
    const b = Buffer.alloc(REC);
    b.write(id, 0, 16, 'latin1');
    b.writeUInt32LE(e.dh[0], 16);
    b.writeUInt32LE(e.dh[1], 20);
    b.writeFloatLE(e.sh, 24);
    for (let i = 0; i < DIM; i++) b.writeFloatLE(e.vec[i], 28 + i * 4);
    return b;
  }

  async append(entries) {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    await fsp.appendFile(this.file, Buffer.concat(entries.map(([id, e]) => this.record(id, e))));
  }

  forget(ids) {
    let hit = false;
    for (const id of ids) if (this.index.delete(id)) hit = true;
    if (hit) { this.dirty = true; this.persistSoon(); }
    this.emitStatus();
  }

  persistSoon() {
    clearTimeout(this.persistT);
    this.persistT = setTimeout(() => this.persist(), 3000);
  }

  // Rewrites the file without forgotten items. Runs right away when something was hidden.
  async persist() {
    clearTimeout(this.persistT);
    if (!this.dirty) return;
    this.dirty = false;
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    await fsp.writeFile(tmp, Buffer.concat([...this.index].map(([id, e]) => this.record(id, e))));
    await fsp.rename(tmp, this.file);
  }

  // ---- indexing, newest first

  async pump() {
    if (this.pumping || !this.started || this.stopped || this.state === 'loading' || this.state === 'downloading') return;
    this.pumping = true;
    try {
      while (!this.stopped) {
        const todo = this.candidates().filter(i => !this.index.has(i.id) && !this.failed.has(i.id))
          .sort((a, b) => b.taken - a.taken).slice(0, BATCH);
        if (!todo.length) break;
        await this.spawn('all');
        this.state = 'indexing';
        const jobs = [];
        for (const it of todo) {
          const file = await this.lib.thumb(it.id).catch(() => null);
          if (file) jobs.push({ id: it.id, file }); else this.failed.add(it.id);
        }
        if (!jobs.length) continue;
        let res;
        try { res = await this.call({ cmd: 'images', jobs }); } catch (e) {
          // A batch that hangs is skipped, not retried forever. The worker restarts on the next one.
          if (e.message !== 'timed out') throw e;
          for (const j of jobs) this.failed.add(j.id);
          continue;
        }
        const fresh = [];
        for (const r of res) {
          if (r.failed || !this.lib.byId.has(r.id)) { this.failed.add(r.id); continue; }
          const e = { vec: r.vec, dh: r.dh, sh: r.sh };
          this.index.set(r.id, e);
          fresh.push([r.id, e]);
        }
        if (fresh.length) await this.append(fresh);
        this.emitStatus();
      }
      if (!this.stopped) { this.state = 'ready'; this.emitStatus(); this.rest(); }
    } catch (e) {
      if (!this.stopped) this.fail(e);
    } finally {
      this.pumping = false;
    }
  }

  // ---- search

  async search(q) {
    q = String(q || '').trim();
    if (!q || !this.started || !['indexing', 'ready'].includes(this.state)) return null;
    await this.spawn('text');
    this.rest();
    if (!this.neutral) this.neutral = await this.call({ cmd: 'texts', list: NEUTRAL });
    const [tv] = await this.call({ cmd: 'texts', list: [`a photo of ${q}`] });
    const out = [];
    for (const [id, e] of this.index) {
      const s = dot(tv, e.vec);
      if (s < MIN_SCORE) continue;
      e.nd ||= this.neutral.map(n => dot(n, e.vec));
      // Softmax of the search against the plain descriptions, at CLIP's own scale of 100.
      let rest = 0;
      for (const n of e.nd) rest += Math.exp(100 * (n - s));
      const p = 1 / (1 + rest);
      if (p >= MIN_P) out.push([id, s]);
    }
    out.sort((a, b) => b[1] - a[1]);
    const floor = out.length ? out[0][1] - NEAR_BEST : 0;
    return out.filter(([, sc]) => sc >= floor);
  }

  // ---- Clean Up: groups of copies and near-identical shots

  groups() {
    const items = this.lib.db.items.filter(i => i.kind === 'photo' && !i.deleted && !i.liveOf && !i.burst && !i.burstOf && this.index.has(i.id))
      .sort((a, b) => a.taken - b.taken);
    const parent = new Map(items.map(i => [i.id, i.id]));
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const dupEdge = new Set();

    // Copies: same picture at any date, found by hash buckets so it stays fast on big libraries.
    const buckets = new Map();
    for (const it of items) {
      const [hi, lo] = this.index.get(it.id).dh;
      for (const [k, v] of [[0, hi & 0xffff], [1, hi >>> 16], [2, lo & 0xffff], [3, lo >>> 16]]) {
        const key = k * 65536 + v;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(it);
      }
    }
    for (const list of buckets.values()) {
      if (list.length < 2 || list.length > 200) continue; // a huge bucket is flat colour, not a copy
      for (let a = 0; a < list.length; a++) {
        for (let b = a + 1; b < list.length; b++) {
          const A = this.index.get(list[a].id), B = this.index.get(list[b].id);
          const bits = popcount((A.dh[0] ^ B.dh[0]) >>> 0) + popcount((A.dh[1] ^ B.dh[1]) >>> 0);
          const shot = list[a].screenshot || list[b].screenshot;
          if (bits <= (shot ? 2 : DUP_BITS) && dot(A.vec, B.vec) >= (shot ? 0.98 : DUP_CLIP)) {
            union(list[a].id, list[b].id);
            dupEdge.add(list[a].id).add(list[b].id);
          }
        }
      }
    }
    // Similar shots: bursts and retakes, taken within a few minutes of each other. Only for
    // camera photos. Screenshots and saved images look alike but hold different text, so
    // they're only grouped when they're actual copies (above).
    const shots = items.filter(i => !i.screenshot && i.ext !== '.png' && i.ext !== '.gif');
    for (let a = 0; a < shots.length; a++) {
      const A = this.index.get(shots[a].id);
      for (let b = a + 1; b < shots.length && b < a + 40 && shots[b].taken - shots[a].taken <= SIMILAR_WINDOW; b++) {
        if (dot(A.vec, this.index.get(shots[b].id).vec) >= SIMILAR) union(shots[a].id, shots[b].id);
      }
    }

    const kept = new Set(this.lib.db.cleanupKept || []);
    const sets = new Map();
    for (const it of items) {
      const r = find(it.id);
      if (!sets.has(r)) sets.set(r, []);
      sets.get(r).push(it);
    }
    const out = [];
    for (const list of sets.values()) {
      if (list.length < 2) continue;
      const key = list.map(i => i.id).sort().join(',');
      if (kept.has(key)) continue;
      const dup = list.every(i => dupEdge.has(i.id));
      out.push({ key, type: dup ? 'duplicate' : 'similar', ids: list.map(i => i.id), keep: this.pickKeep(list, dup) });
    }
    out.sort((a, b) => this.lib.byId.get(b.ids[0]).taken - this.lib.byId.get(a.ids[0]).taken);
    return out;
  }

  // Which ones to keep: every favourite, otherwise the biggest copy (for duplicates) or the
  // sharpest shot (for similar ones), with resolution as the tie-breaker.
  pickKeep(list, dup) {
    const favs = list.filter(i => i.fav);
    if (favs.length) return favs.map(i => i.id);
    const px = (i) => (i.w || 0) * (i.h || 0);
    const maxPx = Math.max(1, ...list.map(px));
    const maxSh = Math.max(1, ...list.map(i => this.index.get(i.id).sh));
    const score = (i) => dup
      ? px(i) / maxPx * 10 + i.size / 1e9
      : this.index.get(i.id).sh / maxSh + px(i) / maxPx * 0.25 - (i.screenshot ? 0.1 : 0);
    return [list.reduce((a, b) => score(b) > score(a) ? b : a).id];
  }
}

module.exports = { Smart };
