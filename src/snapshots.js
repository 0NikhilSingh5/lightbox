// Copies of the library index, kept next to it in <library>/database/snapshots/.
//
// The index (library.json) is the list of every photo, album, favourite and title. The photos
// themselves are in Originals/ and are never touched here. If the index is ever damaged, one of
// these copies brings the list back.
//
//   database/snapshots/daily-20261209-081500.json
//   database/snapshots/before-update-0.1.3-20261209-120000.json
//
// Hidden's own index (.vault/index.enc and meta.json) is copied byte for byte next to it, as
// <name>.vault-index.enc and <name>.vault-meta.json. It stays encrypted. It is never opened here.
//
// Only fs and path, so it can be tested without Electron.
const fs = require('fs');
const path = require('path');

const DAILY_EVERY_MS = 20 * 60 * 60 * 1000;
// How many of each kind to keep. Any other tag is never deleted.
const KEEP = { daily: 7, 'before-update': 5 };
const NAME = /^(.+)-(\d{8})-(\d{6})\.json$/;
const VAULT_FILES = [['index.enc', '.vault-index.enc'], ['meta.json', '.vault-meta.json']];

const dirOf = (root) => path.join(root, 'database', 'snapshots');
const pad = (n, w = 2) => String(n).padStart(w, '0');
const stampOf = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
// before-update-0.1.3 and before-update-0.1.4 are one kind, so they share one limit.
const groupOf = (tag) => (tag.startsWith('before-update') ? 'before-update' : tag);

function parseName(name) {
  const m = NAME.exec(name);
  if (!m) return null;
  const [, tag, day, clock] = m;
  const time = new Date(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8), +clock.slice(0, 2), +clock.slice(2, 4), +clock.slice(4, 6)).getTime();
  return { name, tag, time };
}

// Snapshots on disk, newest first, from their names only. Quick: nothing is opened.
function names(root) {
  let entries;
  try { entries = fs.readdirSync(dirOf(root)); } catch { return []; }
  return entries.map(parseName).filter(Boolean).sort((a, b) => b.time - a.time || (a.name < b.name ? 1 : -1));
}

// Reads an index file and says how many items it holds, or null if it can't be used.
function inspect(file) {
  try {
    const db = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (!db || typeof db !== 'object' || !Array.isArray(db.items)) return null;
    return { items: db.items.length, albums: Array.isArray(db.albums) ? db.albums.length : 0 };
  } catch { return null; }
}

// Newest first, each with its item count. Copies that can't be read are skipped.
function list(root) {
  const out = [];
  for (const n of names(root)) {
    const file = path.join(dirOf(root), n.name);
    const info = inspect(file);
    if (info) out.push({ ...n, file, ...info });
  }
  return out;
}

// The newest copy that opens and has photos in it. This is the one to restore from.
function newestUsable(root, { tag } = {}) {
  for (const n of names(root)) {
    if (tag && groupOf(n.tag) !== tag) continue;
    const file = path.join(dirOf(root), n.name);
    const info = inspect(file);
    if (info && info.items > 0) return { ...n, file, ...info };
  }
  return null;
}

function copyAtomic(src, dest) {
  const tmp = dest + '.tmp';
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

// Copies the index as it is on disk. The caller flushes first if it needs the latest edits.
// Returns { name, file, items, time }, or null when there was good reason not to copy:
//   - the index just failed to load (what's in memory isn't the person's library)
//   - the index is empty but earlier copies have photos in them. Never let an empty index push
//     good copies out of the few we keep.
function snapshotNow(lib, tag) {
  if (!/^[A-Za-z0-9.-]+$/.test(tag)) throw new Error('bad snapshot tag');
  if (lib.damaged && !lib.restored && !lib.rebuilt) return null;
  const info = inspect(lib.dbFile);
  if (!info) throw new Error('The library index can’t be read, so it wasn’t copied.');
  if (info.items === 0 && newestUsable(lib.root)) return null;

  const dir = dirOf(lib.root);
  fs.mkdirSync(dir, { recursive: true });
  const time = new Date();
  let base = `${tag}-${stampOf(time)}`;
  // Two in the same second get different names, so a later one never overwrites an earlier one.
  for (let n = 2; fs.existsSync(path.join(dir, base + '.json')); n++) {
    time.setSeconds(time.getSeconds() + 1);
    base = `${tag}-${stampOf(time)}`;
    if (n > 60) throw new Error('too many snapshots in one minute');
  }
  // Hidden's files first, the index last: a .json that exists is a complete snapshot.
  for (const [from, suffix] of VAULT_FILES) {
    const src = path.join(lib.root, '.vault', from);
    if (fs.existsSync(src)) copyAtomic(src, path.join(dir, base + suffix));
  }
  copyAtomic(lib.dbFile, path.join(dir, base + '.json'));
  return { name: base + '.json', file: path.join(dir, base + '.json'), items: info.items, time: parseName(base + '.json').time };
}

// Same, without holding anything up: it waits for the current work to finish first.
async function snapshot(lib, tag) {
  await new Promise(r => setImmediate(r));
  return snapshotNow(lib, tag);
}

// Deletes the oldest copies of each kind we limit. Other kinds, and anything else in the
// folder, are left alone.
function prune(root) {
  const seen = {};
  const gone = [];
  for (const n of names(root)) {
    const group = groupOf(n.tag);
    if (!(group in KEEP)) continue;
    seen[group] = (seen[group] || 0) + 1;
    if (seen[group] <= KEEP[group]) continue;
    const base = n.name.slice(0, -'.json'.length);
    for (const f of [n.name, ...VAULT_FILES.map(([, suffix]) => base + suffix)]) {
      try { fs.rmSync(path.join(dirOf(root), f), { force: true }); } catch { /* try again next time */ }
    }
    gone.push(n.name);
  }
  return gone;
}

// Once a day, after the library has opened. Never throws, and does nothing for an empty or
// damaged index.
async function maybeDaily(lib) {
  try {
    if (!lib.db?.items?.length) return null;
    const last = names(lib.root).find(n => n.tag === 'daily');
    if (last && Date.now() - last.time < DAILY_EVERY_MS) return null;
    const made = await snapshot(lib, 'daily');
    prune(lib.root);
    return made;
  } catch (e) {
    console.warn('index snapshot failed:', e?.message || e);
    return null;
  }
}

module.exports = { snapshot, snapshotNow, list, names, newestUsable, prune, maybeDaily, inspect, dirOf, DAILY_EVERY_MS, KEEP };
