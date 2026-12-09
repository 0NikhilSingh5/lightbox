// The Hidden album. Hidden photos and videos are encrypted and taken out of library.json,
// so without the password there is nothing to see: no thumbnails, no names, no dates.
//
// <root>/.vault/
//   meta.json        salt + a check value, to tell a right password from a wrong one
//   index.enc        the hidden items' records (AES-256-GCM)
//   files/<id>       originals,  AES-256-CTR, 16-byte IV first (CTR so video can seek)
//   thumbs/<id>      thumbnails, same format
//   previews/<id>    full-size JPEGs for HEIC/RAW, same format
//   rekey.json       only while a password change is being finished (see changePassword)
//
// There is no recovery: forget the password and the hidden items are gone. The app says so.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const snapshots = require('./snapshots');
const { partsOf, makeCover } = require('./groups');

const CHECK = 'lightbox-vault-v1';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// New passwords only. Older, shorter ones still unlock.
const MIN_PASSWORD = 8;
const tooShort = (pw) => typeof pw !== 'string' || pw.length < MIN_PASSWORD;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function writeAtomic(file, data) {
  await fsp.writeFile(file + '.tmp', data);
  await fsp.rename(file + '.tmp', file);
}

function gcmSeal(key, buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
function gcmOpen(key, buf) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

// CTR counter for byte `offset`: the IV plus offset/16 blocks, as a 128-bit big-endian add.
function ivAt(iv, offset) {
  const out = Buffer.from(iv);
  let carry = BigInt(Math.floor(offset / 16));
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(out[i]) + (carry & 0xffn);
    out[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return out;
}

class Vault {
  constructor(root) {
    this.dir = path.join(root, '.vault');
    this.key = null;
    this.items = [];
    this.fails = 0; // wrong passwords in a row: each one waits a little longer
    this.recovered = null; // set when the list of hidden items was brought back from a saved copy
  }

  get exists() { return fs.existsSync(path.join(this.dir, 'meta.json')); }
  get unlocked() { return !!this.key; }

  async derive(password, salt) {
    return new Promise((res, rej) => crypto.scrypt(password, salt, 32, SCRYPT, (e, k) => e ? rej(e) : res(k)));
  }

  async setup(password) {
    if (this.exists) throw new Error('Hidden is already set up.');
    // meta.json is gone but the rest is here. Setting up again would write a new empty list over
    // the real one and leave every hidden file without a name.
    if (fs.existsSync(path.join(this.dir, 'index.enc')) || this.hasFiles()) {
      throw Object.assign(new Error('Hidden’s settings file is missing, so it can’t be set up again without losing your hidden photos. Nothing was changed.'), { code: 'EVAULTMETA' });
    }
    if (tooShort(password)) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
    for (const d of ['files', 'thumbs', 'previews']) await fsp.mkdir(path.join(this.dir, d), { recursive: true });
    const salt = crypto.randomBytes(16);
    const key = await this.derive(password, salt);
    const meta = { v: 1, salt: salt.toString('base64'), check: gcmSeal(key, Buffer.from(CHECK)).toString('base64') };
    await fsp.writeFile(path.join(this.dir, 'meta.json'), JSON.stringify(meta));
    require('child_process').execFile('attrib', ['+h', this.dir], { windowsHide: true }, () => {});
    this.key = key;
    this.items = [];
    await this.saveIndex();
  }

  async unlock(password) {
    if (this.fails) await sleep(Math.min(this.fails * 600, 5000));
    // meta.json holds the salt and the password check. If it's damaged there is no way to tell a
    // right password from a wrong one, and it is never rebuilt or taken from a copy: an old copy
    // after a password change would lock the person out. So stop and say so.
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(this.dir, 'meta.json'), 'utf8'));
      if (typeof meta?.salt !== 'string' || typeof meta?.check !== 'string') throw new Error('incomplete');
    } catch {
      throw Object.assign(new Error('Hidden’s settings file is damaged, so the password can’t be checked. Nothing was changed, and your hidden photos are still on disk.'), { code: 'EVAULTMETA' });
    }
    const key = await this.derive(String(password), Buffer.from(meta.salt, 'base64'));
    let ok = false;
    try { ok = gcmOpen(key, Buffer.from(meta.check, 'base64')).toString() === CHECK; } catch { ok = false; }
    if (!ok) { this.fails++; return false; }
    this.fails = 0;
    await this.finishRekey(meta);
    this.recovered = null;
    await this.cleanTemp();
    let items;
    try { items = await this.readIndex(key); } catch (e) {
      // No list at all is only normal for a vault with nothing in it.
      if (e.code === 'ENOENT' && !this.hasFiles()) items = [];
      // Otherwise the list can't be read, though the password is right. Try the saved copies.
      else items = await this.recoverIndex(key, e);
    }
    this.key = key;
    this.items = items;
    return true;
  }

  hasFiles() {
    try { return fs.readdirSync(path.join(this.dir, 'files')).length > 0; } catch { return false; }
  }

  // The hidden items' list, decrypted with `key`. Throws if it can't be read or isn't a list.
  async readIndex(key, file = path.join(this.dir, 'index.enc')) {
    const items = JSON.parse(gcmOpen(key, await fsp.readFile(file)).toString());
    if (!Array.isArray(items)) throw new Error('not a list');
    return items;
  }

  // The password is right (it was checked against meta.json), but index.enc can't be read or
  // decrypted. Look for the newest saved copy of it that opens with this same key. A copy made
  // before a password change was sealed with the old key, so it doesn't open and is skipped.
  //
  // Only index.enc is ever replaced, and only after a copy of the damaged one is kept next to it.
  // meta.json and the hidden files are not touched. Files the restored list doesn't name (hidden
  // after that copy was made) are counted, not deleted.
  async recoverIndex(key, cause) {
    const root = path.dirname(this.dir);
    const dir = snapshots.dirOf(root);
    for (const n of snapshots.names(root)) {
      const file = path.join(dir, n.name.replace(/\.json$/, '') + '.vault-index.enc');
      let items;
      try { items = await this.readIndex(key, file); } catch { continue; }
      const broken = path.join(this.dir, 'index.enc');
      if (fs.existsSync(broken)) await fsp.copyFile(broken, broken + '.broken-' + Date.now());
      await writeAtomic(broken, await fsp.readFile(file)); // the copy's own bytes, as they were sealed
      const named = new Set(items.map(i => i.id));
      let onDisk = [];
      try { onDisk = fs.readdirSync(path.join(this.dir, 'files')).filter(f => !f.endsWith('.re') && !f.endsWith('.tmp')); } catch { /* none */ }
      this.recovered = {
        from: n.name, time: n.time, items: items.length,
        unlisted: onDisk.filter(f => !named.has(f)).length,        // hidden after that copy: still safe on disk
        noFile: items.filter(i => !onDisk.includes(i.id)).length,  // listed, but the file is gone
      };
      return items;
    }
    throw Object.assign(new Error('Hidden’s list of photos can’t be read, and no saved copy of it matches your password. Nothing was changed, and your hidden photos are still on disk.'), { code: 'EVAULTINDEX', cause });
  }

  // Files are encrypted with the password's key, so a new password means re-encrypting them all.
  // It must never stop halfway with some files under each key, so it goes in steps:
  //   1. write every file again under the new key, next to the old one, as <file>.re
  //   2. write rekey.json: the new salt and the list of .re files
  //   3. swap in the new meta.json. This is the moment the new password takes over.
  //   4. rename each .re over its file, then delete rekey.json
  // Stopped before 3: the old password still works and the .re files are thrown away.
  // Stopped after 3: the next unlock (with the new password) finishes step 4 from rekey.json.
  async changePassword(oldPw, newPw, onProgress) {
    this.need(); this.idle();
    if (tooShort(newPw)) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
    const meta = JSON.parse(await fsp.readFile(path.join(this.dir, 'meta.json'), 'utf8'));
    const oldKey = await this.derive(String(oldPw), Buffer.from(meta.salt, 'base64'));
    if (!oldKey.equals(this.key)) throw new Error('The current password is wrong.');
    const salt = crypto.randomBytes(16);
    const newKey = await this.derive(newPw, salt);
    const files = [];
    for (const it of this.items) for (const d of ['files', 'thumbs', 'previews']) {
      const f = path.join(this.dir, d, it.id);
      if (fs.existsSync(f)) files.push(f);
    }
    const staged = [];
    try {
      for (let i = 0; i < files.length; i++) {
        onProgress?.({ done: i, total: files.length });
        await pipeline(this.decryptStream(files[i]), this.encryptTransform(newKey, files[i] + '.re'));
        staged.push(files[i]);
      }
      await fsp.writeFile(path.join(this.dir, 'index.enc.re'), gcmSeal(newKey, Buffer.from(JSON.stringify(this.items))));
      const rel = f => path.relative(this.dir, f);
      await writeAtomic(path.join(this.dir, 'rekey.json'), JSON.stringify({ salt: salt.toString('base64'), files: [...staged.map(rel), 'index.enc'] }));
    } catch (e) {
      for (const f of staged) await fsp.rm(f + '.re', { force: true }).catch(() => {});
      await fsp.rm(path.join(this.dir, 'index.enc.re'), { force: true }).catch(() => {});
      throw e;
    }
    const next = { v: 1, salt: salt.toString('base64'), check: gcmSeal(newKey, Buffer.from(CHECK)).toString('base64') };
    await writeAtomic(path.join(this.dir, 'meta.json'), JSON.stringify(next));
    this.key = newKey;
    await this.finishRekey(next);
    onProgress?.({ done: files.length, total: files.length });
  }

  // Finishes or rolls back a password change that was stopped partway (see changePassword).
  async finishRekey(meta) {
    let job;
    try { job = JSON.parse(await fsp.readFile(path.join(this.dir, 'rekey.json'), 'utf8')); } catch { return; }
    const commit = job.salt === meta.salt;
    for (const rel of job.files || []) {
      const f = path.join(this.dir, rel);
      if (!f.startsWith(this.dir + path.sep)) continue;
      if (commit) { if (fs.existsSync(f + '.re')) await fsp.rename(f + '.re', f); }
      else await fsp.rm(f + '.re', { force: true });
    }
    await fsp.rm(path.join(this.dir, 'rekey.json'), { force: true });
  }

  lock() { this.key = null; this.items = []; }

  // Writes the list. One write at a time, so two never fight over index.enc.tmp. An import that
  // was locked out partway passes the key and list it started with, to finish its current file.
  saveIndex(key = this.key, items = this.items) {
    const run = async () => {
      const tmp = path.join(this.dir, 'index.enc.tmp');
      await fsp.writeFile(tmp, gcmSeal(key, Buffer.from(JSON.stringify(items))));
      await fsp.rename(tmp, path.join(this.dir, 'index.enc'));
    };
    this.writing = (this.writing || Promise.resolve()).then(run, run);
    return this.writing;
  }

  // Leftovers of an import that was stopped or crashed: files that never got their real name.
  async cleanTemp() {
    for (const d of ['files', 'thumbs', 'previews']) {
      let names = [];
      try { names = await fsp.readdir(path.join(this.dir, d)); } catch { continue; }
      for (const n of names) if (n.endsWith('.tmp')) await fsp.rm(path.join(this.dir, d, n), { force: true }).catch(() => {});
    }
  }

  need() { if (!this.key) throw new Error('Hidden is locked.'); }
  // Hide, unhide, delete and a password change replace the list, so they wait for an import.
  idle() { if (this.importing) throw new Error('Hidden is busy importing. Try again when it’s done.'); }

  // A writable that encrypts into `file`, IV first.
  encryptTransform(key, file) {
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-ctr', key, iv);
    const out = fs.createWriteStream(file);
    out.write(iv);
    const t = new Transform({ transform(chunk, _, cb) { cb(null, c.update(chunk)); }, flush(cb) { cb(null, c.final()); } });
    t.pipe(out);
    // Resolve the pipeline only once the file is fully written.
    const finished = new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); });
    return new (require('stream').Writable)({
      write(chunk, enc, cb) { t.write(chunk, enc) ? cb() : t.once('drain', cb); },
      final(cb) { t.end(); finished.then(() => cb(), cb); },
    });
  }

  async encryptFile(src, dest, signal, key = this.key) {
    await pipeline(fs.createReadStream(src), this.encryptTransform(key, dest), signal ? { signal } : {});
  }
  async encryptBuffer(buf, dest, key = this.key) {
    await pipeline(Readable.from([buf]), this.encryptTransform(key, dest));
  }

  // Decrypting read stream for bytes [start, end] of the plaintext.
  decryptStream(file, start = 0, end) {
    const fd = fs.openSync(file, 'r');
    const iv = Buffer.alloc(16);
    fs.readSync(fd, iv, 0, 16, 0);
    fs.closeSync(fd);
    const blockStart = start - (start % 16);
    const d = crypto.createDecipheriv('aes-256-ctr', this.key, ivAt(iv, blockStart));
    let skip = start - blockStart;
    const raw = fs.createReadStream(file, { start: 16 + blockStart, end: end === undefined ? undefined : 16 + end });
    const t = new Transform({
      transform(chunk, _, cb) {
        let out = d.update(chunk);
        if (skip) { const s = Math.min(skip, out.length); out = out.subarray(s); skip -= s; }
        cb(null, out);
      },
    });
    raw.on('error', e => t.destroy(e));
    return raw.pipe(t);
  }

  async decryptToBuffer(file) {
    const chunks = [];
    for await (const c of this.decryptStream(file)) chunks.push(c);
    return Buffer.concat(chunks);
  }

  sizeOf(id, kind = 'files') {
    const f = path.join(this.dir, kind, id);
    return fs.existsSync(f) ? fs.statSync(f).size - 16 : -1;
  }
  fileOf(id, kind = 'files') { return path.join(this.dir, kind, id); }

  // Moves library items in: encrypt original + thumbnail (+ preview), then delete the plain files.
  async hide(lib, ids, isWebPhoto) {
    this.need(); this.idle();
    const moved = [];
    const all = new Set(ids);
    for (const id of ids) for (const p of partsOf(lib.byId.get(id))) all.add(p);
    for (const id of all) {
      const it = lib.byId.get(id);
      if (!it) continue;
      const src = lib.originalPath(it);
      await this.encryptFile(src, this.fileOf(id));
      const thumb = await lib.thumb(id);
      if (thumb) await this.encryptFile(thumb, this.fileOf(id, 'thumbs'));
      if (it.kind === 'photo' && !isWebPhoto(it)) {
        const prev = await lib.preview(id);
        if (prev) await this.encryptFile(prev, this.fileOf(id, 'previews'));
      }
      const rec = { ...it, hiddenAt: Date.now() };
      delete rec.deleted;
      // Remembered so unhiding puts it back in the same albums.
      const albums = lib.db.albums.filter(a => a.items.includes(id)).map(a => a.id);
      if (albums.length) rec.albums = albums;
      this.items.push(rec);
      await this.saveIndex();
      for (const f of [src, thumb, path.join(lib.cache, 'previews', id + '.jpg')]) if (f) await fsp.rm(f, { force: true });
      moved.push(id);
    }
    lib.dropItems(moved, true);
    return moved;
  }

  // Decrypts items back into the library's Originals.
  async unhide(lib, ids) {
    this.need(); this.idle();
    const all = new Set(ids);
    for (const id of ids) for (const p of partsOf(this.items.find(i => i.id === id))) all.add(p);
    for (const id of all) {
      const rec = this.items.find(i => i.id === id);
      if (!rec) continue;
      const dest = await lib.destFor(rec.name, rec.taken);
      await pipeline(this.decryptStream(this.fileOf(id)), fs.createWriteStream(dest));
      const thumb = this.fileOf(id, 'thumbs');
      if (fs.existsSync(thumb)) {
        await fsp.mkdir(path.dirname(lib.thumbFile(id)), { recursive: true });
        await pipeline(this.decryptStream(thumb), fs.createWriteStream(lib.thumbFile(id)));
      }
      const item = { ...rec, file: path.relative(lib.root, dest).split(path.sep).join('/') };
      delete item.hiddenAt;
      delete item.albums;
      this.items = this.items.filter(i => i.id !== id);
      await this.saveIndex();
      for (const d of ['files', 'thumbs', 'previews']) await fsp.rm(this.fileOf(id, d), { force: true });
      lib.addItem(item);
      lib.restoreAlbums(item.id, rec.albums);
    }
  }

  // Deletes hidden items for good. Their plain files are already gone, so this is final.
  async remove(lib, ids) {
    this.need(); this.idle();
    const all = new Set(ids);
    for (const id of ids) for (const p of partsOf(this.items.find(i => i.id === id))) all.add(p);
    for (const id of all) {
      const rec = this.items.find(i => i.id === id);
      for (const d of ['files', 'thumbs', 'previews']) await fsp.rm(this.fileOf(id, d), { force: true });
      if (rec) lib.forgetHiddenHash(rec.hash);
    }
    this.items = this.items.filter(i => !all.has(i.id));
    await this.saveIndex();
  }

  // Makes a burst member the cover. The records are changed in place and the list is saved.
  async setBurstCover(id) {
    this.need();
    if (makeCover((x) => this.items.find(i => i.id === x), id).length) await this.saveIndex();
  }

  async updateItems(ids, patch) {
    this.need();
    for (const it of this.items) {
      if (!ids.includes(it.id)) continue;
      for (const [k, v] of Object.entries(patch)) { if (v === null || v === false) delete it[k]; else it[k] = v; }
    }
    await this.saveIndex();
    return this.items.filter(i => ids.includes(i.id));
  }

  // ---- Import straight into Hidden

  // Is this file, byte for byte, the hidden copy `id`? Anything that goes wrong counts as "no".
  sameAsHidden(id, file) { return this.sameAsEncrypted(this.fileOf(id), file); }

  // Does the encrypted file `enc` decrypt to exactly the bytes of `file`?
  async sameAsEncrypted(enc, file) {
    if (!this.key) return false;
    let fh = null;
    try {
      fh = await fsp.open(file, 'r');
      const size = (await fh.stat()).size;
      if (fs.statSync(enc).size - 16 !== size) return false;
      let pos = 0;
      for await (const chunk of this.decryptStream(enc)) {
        const buf = Buffer.alloc(chunk.length);
        const { bytesRead } = await fh.read(buf, 0, chunk.length, pos);
        if (bytesRead !== chunk.length || !buf.equals(chunk)) return false;
        pos += chunk.length;
      }
      return pos === size;
    } catch { return false; } finally { await fh?.close().catch(() => {}); }
  }

  // Sends the sources of an import to the Recycle Bin (`trash`), but only those whose hidden copy
  // decrypts and matches them byte for byte. Never deletes for good. A file the bin refuses stays.
  async trashVerified(items, trash) {
    this.need();
    const out = { binned: 0, mismatch: 0, refused: 0, gone: 0 };
    for (const { src, id } of items) {
      if (!fs.existsSync(src)) { out.gone++; continue; }
      if (!await this.sameAsHidden(id, src)) { out.mismatch++; continue; }
      try { await trash(src); out.binned++; } catch { out.refused++; }
    }
    return out;
  }

  // Encrypts photos and videos from anywhere on the PC into Hidden, without a plain copy touching
  // the library, its cache or the vault folder. The thumbnail and preview are made from the source
  // as bytes and encrypted from memory. Each piece is written as <id>.tmp and renamed only when it
  // is whole, and the list is saved after every file, so a stop or a crash never leaves a cut-off
  // file that the list names.
  //
  // Skipped: a file that is already in Hidden (same fingerprint AND every byte), and one that is
  // already visible in the library (counted: the person can hide it from there).
  // Returns { added, inHidden, inLibrary, failed, locked, cancelled, items: [{ src, id }] }. `items`
  // holds every source whose bytes are now in Hidden, for the "remove the originals" step.
  async importFiles(lib, files, { signal, onProgress } = {}) {
    this.need();
    this.idle();
    const key = this.key, items = this.items; // kept: Hidden can be locked while a file is being written
    this.importing = true;
    const res = { total: files.length, done: 0, added: 0, inHidden: 0, inLibrary: 0, failed: 0, locked: false, cancelled: false, items: [] };
    const { quickHash, readMeta, makeItem, kindOf, sameFile } = require('./library');
    const tell = () => onProgress?.({ ...res, items: undefined });
    try {
      for (const src of files) {
        if (signal?.aborted) { res.cancelled = true; break; }
        if (this.key !== key) { res.locked = true; break; }
        try {
          const kind = kindOf(src);
          const st = await fsp.stat(src);
          if (!kind || !st.isFile()) { res.failed++; continue; }
          const hash = await quickHash(src, st.size);
          let known = false;
          if (lib.hashes.has(hash)) {
            for (const it of lib.db.items.filter(i => i.hash === hash)) {
              let f; try { f = lib.originalPath(it); } catch { continue; }
              if (await sameFile(src, f)) { res.inLibrary++; known = true; break; }
            }
          }
          if (!known) {
            for (const rec of items.filter(i => i.hash === hash)) {
              if (await this.sameAsHidden(rec.id, src)) { res.inHidden++; res.items.push({ src, id: rec.id }); known = true; break; }
            }
          }
          if (known) continue;
          const id = crypto.randomBytes(8).toString('hex');
          const piece = (d) => this.fileOf(id, d) + '.tmp';
          const made = [];
          try {
            const meta = await readMeta(src, kind, st);
            const web = lib.constructor.isWebPhoto({ ext: path.extname(src).toLowerCase() });
            await this.encryptFile(src, piece('files'), signal, key);
            made.push('files');
            const t = await lib.thumbBytes(src);
            if (t) { await this.encryptBuffer(t.buf, piece('thumbs'), key); made.push('thumbs'); }
            if (kind === 'photo' && !web) {
              const p = await lib.previewBytes(src);
              if (p) { await this.encryptBuffer(p, piece('previews'), key); made.push('previews'); }
            }
            if (signal?.aborted) throw Object.assign(new Error('stopped'), { code: 'ABORT_ERR' });
            // The copy must open and match the source before it counts. Only then do the pieces get their names.
            if (!await this.sameAsEncrypted(piece('files'), src)) throw new Error('The hidden copy did not match the original.');
            const d = new Date(meta.taken);
            const dest = path.join(lib.root, 'Originals', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), path.basename(src));
            const rec = makeItem({ root: lib.root, dest, name: path.basename(src), kind, st, meta, hash });
            rec.id = id;
            if (t && !(meta.w && meta.h)) rec.ar = t.ar;
            rec.hiddenAt = Date.now();
            for (const d2 of made) await fsp.rename(piece(d2), this.fileOf(id, d2));
            items.push(rec);
            await this.saveIndex(key, items);
            // Remembered like any hidden photo, so importing it into the library later finds it.
            lib.db.hiddenHashes.push(hash); lib.hashes.add(hash); lib.save();
            res.added++;
            res.items.push({ src, id });
          } catch (e) {
            for (const d2 of ['files', 'thumbs', 'previews']) await fsp.rm(piece(d2), { force: true }).catch(() => {});
            // renamed pieces of a file whose list entry was never written
            if (!items.some(i => i.id === id)) for (const d2 of ['files', 'thumbs', 'previews']) await fsp.rm(this.fileOf(id, d2), { force: true }).catch(() => {});
            throw e;
          }
        } catch (e) {
          if (signal?.aborted || e?.code === 'ABORT_ERR') { res.cancelled = true; break; }
          res.failed++;
          console.error('hidden import failed', src, e.message);
        } finally {
          res.done++;
          tell();
        }
      }
      // RAW + JPEG pairs and bursts group in Hidden too, by the same rules as the library. Only list
      // fields change.
      if (res.added && lib.pairStacks(items).length) await this.saveIndex(key, items);
    } finally {
      this.importing = false;
    }
    if (this.key !== key && !res.cancelled) res.locked = true;
    tell();
    return res;
  }
}

module.exports = { Vault, ivAt };
