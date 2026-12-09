// Library self-test. Run: npm run selftest   (or: npx electron scripts/selftest.js)
//
// The one promise Lightbox must keep is that nobody loses their photos. This checks it with the
// real library code, on generated photos in a temp folder (never anyone's real library):
//   - import by copy and by move, reopen, every original is there
//   - the index is damaged: it comes back from a copy, same photos, plus the ones added later
//   - the copies are gone and the index is damaged again: it is rebuilt from the photos
//   - the save-and-check that runs before an update, and the check that runs after
//   - and through all of it, no file under Originals was ever removed
//
// Prints PASS or FAIL for each check and exits 0, or 1 if anything failed. The release workflow
// runs it before a release is made, so a build that could lose photos is never published.
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { execFileSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'src');
const sharp = require('sharp');
const { Library, quickHash, sameFile } = require(path.join(SRC, 'library.js'));
const snapshots = require(path.join(SRC, 'snapshots.js'));
const updatePrep = require(path.join(SRC, 'updateprep.js'));
const updateCheck = require(path.join(SRC, 'updatecheck.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightbox-selftest-'));
// Never touch real settings. Electron keeps files open in its settings folder until it exits, so
// that folder can't be deleted from in here. One fixed folder is reused on every run instead.
app.setPath('userData', path.join(os.tmpdir(), 'lightbox-selftest-userdata'));
const root = path.join(tmp, 'Test Library.lightbox');
const srcDir = path.join(tmp, 'photos');
const originals = path.join(root, 'Originals');

let failed = 0, passed = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) passed++; else failed++; };

// Library folders are marked read-only so Explorer shows them as one item. Clear that to delete.
function removeAll(dir) {
  try {
    if (fs.existsSync(dir)) {
      for (const args of [[dir + '\\*', '/s', '/d'], [dir]]) execFileSync('attrib', ['-r', '-s', '-h', ...args], { windowsHide: true, stdio: 'ignore' });
    }
  } catch { /* not Windows, or nothing to clear */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

// Every file under Originals, as library-relative paths. Kept for the whole run.
const everSeen = new Set();
const listOriginals = () => {
  const out = [];
  const go = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) go(f); else out.push(path.relative(root, f)); } };
  if (fs.existsSync(originals)) go(originals);
  return out;
};
const remember = () => { const now = listOriginals(); for (const f of now) everSeen.add(f); return now; };
const nothingLost = (when) => {
  const lost = [...everSeen].filter(f => !fs.existsSync(path.join(root, f)));
  ok(lost.length === 0, `no original removed ${when}${lost.length ? ' (LOST: ' + lost.slice(0, 3).join(', ') + ')' : ''}`);
};

// Coloured JPEGs, each different, with a date in the EXIF so they land in different months.
async function makePhotos(dir, from, to) {
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (let i = from; i < to; i++) {
    const d = new Date(2024, i % 12, 1 + (i % 27), 10, i % 60, 0), p = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
    const file = path.join(dir, `selftest_${p(i)}.jpg`);
    await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: (i * 37) % 255, g: (i * 91) % 255, b: (i * 53) % 255 } } })
      .composite([{ input: Buffer.from(`<svg width="320" height="200"><circle cx="${40 + i * 11}" cy="100" r="${20 + i * 3}" fill="rgb(${255 - i * 9},${(i * 17) % 255},90)"/></svg>`) }])
      .withExif({ IFD2: { DateTimeOriginal: stamp } }).jpeg({ quality: 85 }).toFile(file);
    out.push(file);
  }
  return out;
}

const listOriginalsOf = (r) => {
  const out = [];
  const go = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) go(f); else out.push(path.relative(r, f)); } };
  go(path.join(r, 'Originals'));
  return out.sort();
};
const open = async () => { const lib = new Library(root); await lib.open(); return lib; };
const indexFile = () => path.join(root, 'database', 'library.json');
const allThere = (lib) => lib.db.items.every(i => fs.existsSync(lib.originalPath(i)));

async function run() {
  console.log('Lightbox library self-test, in ' + tmp + '\n');

  // 20 photos: 8 imported by copy, 8 by move, and 4 more added later, after a copy of the index.
  const copySet = await makePhotos(path.join(srcDir, 'copy'), 0, 8);
  const moveSet = await makePhotos(path.join(srcDir, 'move'), 8, 16);
  const laterSet = await makePhotos(path.join(srcDir, 'later'), 16, 20);

  let lib = await open();
  ok(lib.db.items.length === 0 && !lib.damaged && !lib.restored && !lib.rebuilt, 'a new library starts empty, with no warning');

  // 1. Import, by copy and by move.
  const a = await lib.importFiles(copySet, { move: false, label: 'selftest' });
  ok(a.added === 8 && a.failed === 0 && copySet.every(f => fs.existsSync(f)), 'import by copy: 8 added, the sources are still there');
  const b = await lib.importFiles(moveSet, { move: true, label: 'selftest' });
  ok(b.added === 8 && b.failed === 0 && moveSet.every(f => !fs.existsSync(f)), 'import by move: 8 added, the sources moved into the library');
  ok(JSON.parse(fs.readFileSync(indexFile(), 'utf8')).items.length === 16, 'the index was written as soon as the import ended');
  ok(remember().length === 16, '16 originals in the library');
  lib.update([lib.db.items[0].id, lib.db.items[1].id], { fav: true });
  lib.update([lib.db.items[2].id], { title: 'Self-test title' });
  lib.albumCreate('Self-test album', [lib.db.items[3].id]);
  await lib.flush();

  // 2. Reopen: same photos, every original present.
  lib = await open();
  ok(lib.db.items.length === 16 && allThere(lib), 'reopen: 16 photos, every original exists');
  ok(!lib.damaged && !lib.restored && !lib.rebuilt, 'reopen: a healthy index is not "recovered"');

  // 3. A copy of the index, then more photos.
  const daily = await snapshots.maybeDaily(lib);
  ok(daily && daily.items === 16, 'a daily copy of the index was made');
  const c = await lib.importFiles(laterSet, { move: false, label: 'selftest' });
  ok(c.added === 4, '4 more photos imported after the copy');
  remember();
  await new Promise(r => setTimeout(r, 300));
  nothingLost('so far');

  // 4. The index is damaged: it comes back from the copy, and the 4 newer photos are found.
  fs.writeFileSync(indexFile(), '{ this is not a valid index');
  lib = await open();
  ok(lib.restored && /^daily-/.test(lib.restored.from), 'damaged index: restored from the daily copy');
  ok(lib.db.items.length === 20, 'damaged index: all 20 photos (16 from the copy, 4 found in Originals) (got ' + lib.db.items.length + ')');
  ok(lib.restored && lib.restored.reconciled === 4 && lib.restored.missing === 0, 'damaged index: the 4 newer photos were found, none missing');
  ok(lib.db.items.filter(i => i.fav).length === 2 && lib.db.items.some(i => i.title === 'Self-test title') && lib.db.albums.length === 1, 'damaged index: favourites, title and album came back');
  ok(fs.readdirSync(path.join(root, 'database')).some(f => f.includes('.broken-')), 'damaged index: the damaged file was kept');
  ok(JSON.parse(fs.readFileSync(indexFile(), 'utf8')).items.length === 20, 'damaged index: the index on disk is whole again');
  ok(allThere(lib), 'damaged index: every original exists');
  nothingLost('after restoring from a copy');

  // 5. The copies are gone and the index is damaged again: rebuilt from the photos.
  fs.rmSync(path.join(root, 'database', 'snapshots'), { recursive: true, force: true });
  fs.writeFileSync(indexFile(), '');
  lib = await open();
  ok(lib.rebuilt === 20 && lib.restored === null, 'no copy left: the index was rebuilt from the photos (20)');
  ok(lib.db.items.length === 20 && allThere(lib), 'rebuilt: 20 photos, every original exists');
  ok(lib.db.items.every(i => i.id && i.hash && i.size > 0 && i.kind === 'photo' && new Date(i.taken).getFullYear() === 2024), 'rebuilt: each photo has its id, hash, size and date');
  nothingLost('after rebuilding');

  // 6. Missing index file, and an empty one, with the photos still there.
  fs.rmSync(indexFile());
  lib = await open();
  ok(lib.rebuilt === 20, 'missing index with photos in Originals: rebuilt, not started empty');
  fs.writeFileSync(indexFile(), JSON.stringify({ version: 1, items: [], albums: [] }));
  lib = await open();
  ok(lib.db.items.length === 20, 'an empty index next to 20 photos is not trusted (got ' + lib.db.items.length + ')');
  nothingLost('after a missing and an empty index');

  // 7. Before an update: save, copy, check the copy.
  const made = await updatePrep.copyForUpdate(lib, '0.0.0-selftest');
  ok(made && /^before-update-0\.0\.0-selftest-/.test(made.name) && snapshots.inspect(made.file).items === 20, 'before an update: the index was saved and the copy checked (20 photos)');
  const sync = updatePrep.copyForUpdateSync(lib, '0.0.0-selftest');
  ok(sync && snapshots.inspect(sync.file).items === 20, 'before a quit that installs an update: the same copy, in one go');
  let busyError = null;
  const said = [];
  try { await updatePrep.prepareForUpdate({ lib, version: '0.0.0-selftest', isBusy: () => 'importing', say: (m) => said.push(m), timeoutMs: 120, pollMs: 20 }); } catch (e) { busyError = e; }
  ok(busyError && /still importing/.test(busyError.message), 'an update waits for an import, and refuses rather than stopping it');
  ok(said.length === 1 && /Finishing the import first/.test(said[0]), 'while it waits, it says why, once (the update sheet shows that line)');

  // 8. After an update: the index came up short, the photos are on disk: go back to the copy.
  const full = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
  fs.writeFileSync(indexFile(), JSON.stringify({ ...full, items: full.items.slice(0, 11), albums: [] }));
  lib = await open();
  ok(lib.db.items.length === 11, 'after an update: the index opens with only 11 photos');
  const config = { lastGoodVersion: '0.0.0-selftest', preUpdateCount: 20, lastRunVersion: '0.0.0-selftest' };
  const step1 = await updateCheck.afterUpdate({ lib, config, version: '9.9.9' });
  const result = await updateCheck.scan({ lib, step1, logFile: path.join(tmp, 'update-check.log') });
  ok(result.restored && lib.db.items.length === 20 && result.missing === 0, 'after an update: restored to 20 photos, none missing');
  ok(fs.readFileSync(path.join(tmp, 'update-check.log'), 'utf8').trim().split('\n').length === 1, 'after an update: one line in the log');

  // 8b. An import was killed after two files were copied in and before the index was written.
  // On the next start they are added back. Only added: nothing is removed, and files that must
  // not be adopted are left alone.
  {
    const cur = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    const keep = cur.items.slice(0, cur.items.length - 2);
    fs.writeFileSync(indexFile(), JSON.stringify({ ...cur, items: keep }));
    lib = await open();
    ok(lib.db.items.length === 18 && !lib.restored && !lib.rebuilt, 'killed import: the index opens listing 18, two files are only in Originals');
    const half = path.join(originals, '2024', 'half-copied.jpg.part'), note = path.join(originals, '2024', 'notes.txt');
    fs.mkdirSync(path.dirname(half), { recursive: true });
    fs.writeFileSync(half, 'cut off'); fs.writeFileSync(note, 'not a photo');
    remember();
    const r = await lib.adoptUnlisted();
    ok(r.added === 2 && lib.db.items.length === 20 && lib.byId.size === 20, 'killed import: the 2 files are added back on open (added ' + r.added + ')');
    ok(JSON.parse(fs.readFileSync(indexFile(), 'utf8')).items.length === 20, 'killed import: and the index is saved');
    ok(fs.existsSync(half) && fs.existsSync(note) && !lib.db.items.some(i => /\.part$|\.txt$/.test(i.name)), 'a .part file and a text file are left alone, not adopted');
    ok((await lib.adoptUnlisted()).added === 0, 'running it again adds nothing');
    nothingLost('after adopting');

    // A copy of a hidden photo that a failed delete left behind must not show up as visible.
    const [extra] = await makePhotos(path.join(srcDir, 'extra'), 30, 31);
    const leftover = path.join(originals, '2024', 'hidden-leftover.jpg');
    fs.copyFileSync(extra, leftover);
    lib.db.hiddenHashes = [(await lib.itemFromFile(leftover)).hash];
    lib.buildMaps(); // as open() does, so the hidden hash is known
    // An identical copy of a photo that is already listed is a duplicate, not a new photo.
    const dup = path.join(originals, '2024', 'copy-of-listed.jpg');
    fs.copyFileSync(lib.originalPath(lib.db.items[0]), dup);
    remember();
    const h = await lib.adoptUnlisted();
    ok(h.added === 0 && h.hidden === 1 && h.duplicates === 1 && lib.db.items.length === 20, 'the leftover copy of a hidden photo and a duplicate are counted and not added');
    ok(fs.existsSync(leftover) && fs.existsSync(dup), 'and neither is deleted');

    // An import in progress: wait, add nothing.
    fs.rmSync(leftover); fs.rmSync(dup); everSeen.delete(path.relative(root, leftover)); everSeen.delete(path.relative(root, dup));
    const cur2 = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    fs.writeFileSync(indexFile(), JSON.stringify({ ...cur2, items: cur2.items.slice(0, 19) }));
    lib = await open();
    lib.importing = { total: 1 };
    const busyRun = await lib.adoptUnlisted();
    ok(busyRun.busy && busyRun.added === 0 && lib.db.items.length === 19, 'while an import is running: nothing is adopted');
    lib.importing = null;
    ok((await lib.adoptUnlisted()).added === 1 && lib.db.items.length === 20, 'when it has ended: the missing file is adopted');
    nothingLost('after adopting with an import running');
  }

  // 9. A file that is really gone is reported, and its entry is never removed.
  const victim = lib.db.items[7];
  fs.rmSync(lib.originalPath(victim));
  everSeen.delete(path.relative(root, lib.originalPath(victim))); // this one we removed ourselves
  const gone = await lib.checkOriginals();
  ok(gone.length === 1 && gone[0].id === victim.id && lib.db.items.length === 20, 'a missing original is reported, and its entry is kept');

  // 10. Two different photos can look the same to the quick fingerprint (size, first 64 KB, last 64 KB).
  // Only a full comparison may call one a duplicate, and only then is a source thrown away.
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 90 } } }).jpeg().toBuffer();
  const twin = (middle) => { const b = Buffer.alloc(200 * 1024); jpeg.copy(b); if (middle) b.fill(7, 100 * 1024, 100 * 1024 + 100); return b; };
  const dupDir = path.join(srcDir, 'dup');
  fs.mkdirSync(dupDir, { recursive: true });
  const fileA = path.join(dupDir, 'twin_a.jpg'), fileB = path.join(dupDir, 'twin_b.jpg'), fileC = path.join(dupDir, 'twin_c.jpg');
  fs.writeFileSync(fileA, twin(false));
  fs.writeFileSync(fileB, twin(true));
  fs.writeFileSync(fileC, twin(false));
  const hashA = await quickHash(fileA, fs.statSync(fileA).size), hashB = await quickHash(fileB, fs.statSync(fileB).size);
  ok(hashA === hashB && fs.statSync(fileA).size === fs.statSync(fileB).size, 'two files with the same size and ends, but a different middle, share the quick fingerprint');
  ok(await sameFile(fileA, fileC) && !(await sameFile(fileA, fileB)) && !(await sameFile(fileA, path.join(dupDir, 'nope.jpg'))), 'sameFile: same bytes yes, different middle no, missing file no');
  const before = lib.db.items.length;
  const d1 = await lib.importFiles([fileA], { move: false, label: 'selftest' });
  ok(d1.added === 1 && lib.db.items.length === before + 1, 'the first of the two is imported');
  const bytesB = fs.readFileSync(fileB);
  const d2 = await lib.importFiles([fileB], { move: true, label: 'selftest' });
  const itemB = lib.db.items.find(i => i.name === 'twin_b.jpg');
  ok(d2.added === 1 && lib.db.items.length === before + 2, 'the look-alike with a different middle is imported too, not skipped');
  ok(itemB && Buffer.compare(fs.readFileSync(lib.originalPath(itemB)), bytesB) === 0, 'the look-alike is in the library with all its bytes (it was not sent to the Recycle Bin)');
  const d3 = await lib.importFiles([fileC], { move: false, label: 'selftest' });
  ok(d3.added === 0 && lib.db.items.length === before + 2 && fs.existsSync(fileC), 'a true copy of an imported photo is still skipped');
  // The library's own copy has gone: the source is the only one left, so it must be imported.
  const itemA = lib.db.items.find(i => i.name === 'twin_a.jpg');
  fs.rmSync(lib.originalPath(itemA));
  const d4 = await lib.importFiles([fileC], { move: false, label: 'selftest' });
  ok(d4.added === 1 && fs.existsSync(fileC), 'a photo whose library copy is missing is imported, not treated as a duplicate');

  // 11. Hidden. Its list (.vault/index.enc) is encrypted and can be damaged like the main one.
  // It comes back from a saved copy only if the password is right AND the copy opens with that
  // same password. A wrong password, or a copy from before a password change, restores nothing.
  // meta.json is never rebuilt, and no file in .vault is ever deleted. This runs in its own small
  // library, because hiding moves a photo into the vault on purpose.
  {
    const { Vault } = require(path.join(SRC, 'vault.js'));
    const vroot = path.join(tmp, 'Vault Library.lightbox');
    const vlib = new Library(vroot); await vlib.open();
    const vphotos = await makePhotos(path.join(srcDir, 'vault'), 40, 43);
    await vlib.importFiles(vphotos, { move: false, label: 'selftest' });
    const vid = vlib.db.items.map(i => i.id);
    const vdir = path.join(vroot, '.vault');
    const idx = path.join(vdir, 'index.enc'), meta = path.join(vdir, 'meta.json');
    const PW = 'correct horse battery', PW2 = 'another long password';
    const bytes = f => fs.readFileSync(f);
    const vfiles = () => fs.readdirSync(path.join(vdir, 'files')).sort();
    const asError = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

    let v = new Vault(vroot);
    await v.setup(PW);
    await v.hide(vlib, [vid[0], vid[1]], Library.isWebPhoto);
    await vlib.flush();
    snapshots.snapshotNow(vlib, 'daily');
    ok(fs.readdirSync(snapshots.dirOf(vroot)).some(f => f.endsWith('.vault-index.enc')), 'hidden: the saved copy includes the hidden list, still encrypted');
    await v.hide(vlib, [vid[2]], Library.isWebPhoto);   // hidden after the copy was made
    v.lock();
    const metaBefore = bytes(meta);
    ok(vfiles().length === 3, 'hidden: 3 hidden files in the vault');

    // A wrong password restores nothing, even though a good copy exists.
    fs.writeFileSync(idx, 'damaged list, not encrypted data');
    const damaged = bytes(idx);
    v = new Vault(vroot);
    ok(await v.unlock('not the password') === false && bytes(idx).equals(damaged), 'hidden: a wrong password restores nothing and changes nothing');
    ok(!fs.readdirSync(vdir).some(f => f.includes('.broken-')), 'hidden: a wrong password leaves no extra files');

    // The right password brings the list back from the copy.
    v = new Vault(vroot);
    ok(await v.unlock(PW) === true && v.items.length === 2, 'hidden: damaged list + right password: restored from the saved copy (2 items)');
    ok(v.recovered && v.recovered.items === 2 && v.recovered.unlisted === 1 && v.recovered.noFile === 0, 'hidden: the 1 file hidden after the copy is reported, not deleted (unlisted ' + v.recovered?.unlisted + ')');
    ok(vfiles().length === 3, 'hidden: every hidden file is still there');
    ok(bytes(meta).equals(metaBefore), 'hidden: meta.json was not touched');
    const kept = fs.readdirSync(vdir).filter(f => f.startsWith('index.enc.broken-'));
    ok(kept.length === 1 && bytes(path.join(vdir, kept[0])).equals(damaged), 'hidden: the damaged list was kept as a copy next to it');
    v.lock(); v = new Vault(vroot);
    ok(await v.unlock(PW) === true && v.items.length === 2 && !v.recovered, 'hidden: afterwards it opens normally, with the restored list saved');
    ok(await (async () => { const f = await v.decryptToBuffer(v.fileOf(vid[0])); return f.length > 100; })(), 'hidden: a hidden photo still decrypts');

    // After a password change, a copy sealed with the old password must not be used.
    await v.changePassword(PW, PW2);
    v.lock();
    fs.writeFileSync(idx, 'damaged again');
    const damaged2 = bytes(idx), metaAfterChange = bytes(meta);
    v = new Vault(vroot);
    let e1 = await asError(() => v.unlock(PW2));
    ok(e1 && e1.code === 'EVAULTINDEX' && !v.unlocked, 'hidden: only an old-password copy exists: nothing is restored, and it says so');
    ok(bytes(idx).equals(damaged2) && bytes(meta).equals(metaAfterChange), 'hidden: and nothing was changed');
    // A copy made after the change does open with the new password.
    v.lock();
    const sdir = snapshots.dirOf(vroot);
    const fresh = path.join(sdir, 'manual-29990101-000000');
    // make a list sealed with the new key by saving it through a vault that already has the key
    const k = await new Vault(vroot).derive(PW2, Buffer.from(JSON.parse(bytes(meta).toString()).salt, 'base64'));
    const tv = new Vault(vroot); tv.key = k; tv.items = [{ id: vid[0], name: 'x' }]; await tv.saveIndex();
    fs.copyFileSync(idx, fresh + '.vault-index.enc'); fs.writeFileSync(fresh + '.json', fs.readFileSync(vlib.dbFile));
    fs.writeFileSync(idx, 'damaged a third time');
    v = new Vault(vroot);
    ok(await v.unlock(PW2) === true && v.recovered && /^manual-/.test(v.recovered.from), 'hidden: a copy made after the password change is used (newest that opens)');
    ok(await v.unlock('wrong again') === false, 'hidden: a wrong password is still refused after all this');
    v.lock();

    // A damaged meta.json stops everything. It is never rebuilt or taken from a copy.
    const goodMeta = bytes(meta);
    fs.writeFileSync(meta, '{ not json');
    const brokenMeta = bytes(meta);
    v = new Vault(vroot);
    const e2 = await asError(() => v.unlock(PW2));
    ok(e2 && e2.code === 'EVAULTMETA' && bytes(meta).equals(brokenMeta), 'hidden: damaged meta.json: stops with a clear message, and meta.json is left as it was');
    fs.rmSync(meta);
    const e3 = await asError(() => new Vault(vroot).setup('a brand new password'));
    ok(e3 && e3.code === 'EVAULTMETA' && !fs.existsSync(meta) && vfiles().length === 3, 'hidden: with meta.json missing, Hidden cannot be set up over the top of the hidden files');
    fs.writeFileSync(meta, goodMeta);
    ok(vfiles().length === 3, 'hidden: no hidden file was removed at any point');
  }

  // 12. RAW + JPEG. A RAW and a JPEG of the same shot (same folder, same name) show as one item.
  // Only index fields change: no file is renamed, moved or deleted. Own small library.
  {
    const { Vault } = require(path.join(SRC, 'vault.js'));
    const rroot = path.join(tmp, 'Pairs Library.lightbox');
    const rsrc = path.join(srcDir, 'pairs');
    fs.mkdirSync(rsrc, { recursive: true });
    // A JPEG with a date in its EXIF, and a "RAW" next to it (just bytes: the pairing never reads it)
    // that carries the same time, the way a camera writes both.
    const shot = async (jpgName, rawName, i) => {
      const [f] = await makePhotos(path.join(rsrc, '_gen' + i), i, i + 1);
      const when = new Date(2024, i % 12, 1 + (i % 27), 10, i % 60, 0);
      if (jpgName) { fs.renameSync(f, path.join(rsrc, jpgName)); fs.utimesSync(path.join(rsrc, jpgName), when, when); }
      if (rawName) { fs.writeFileSync(path.join(rsrc, rawName), Buffer.from('not really a raw file ' + i + ' ' + 'x'.repeat(2000 + i))); fs.utimesSync(path.join(rsrc, rawName), when, when); }
      return when;
    };
    await shot('IMG_A.JPG', 'IMG_A.CR2', 60);
    await shot('IMG_B (2).JPG', 'IMG_B (2).cr2', 61);   // names and case as written
    await shot(null, 'LONE.NEF', 62);                   // a RAW with no JPEG
    await shot('LONE_JPG.jpg', null, 63);               // a JPEG with no RAW
    await shot('SPLIT.JPG', null, 64);                  // same name, different months
    await shot(null, 'SPLIT.ARW', 66);
    await shot('TWO.JPG', 'TWO.DNG', 68);               // two JPEGs and a RAW: nothing is paired
    await shot('TWO.JPEG', null, 80);   // 80 is the same month as 68
    const files = fs.readdirSync(rsrc).filter(f => !f.startsWith('_gen')).map(f => path.join(rsrc, f));
    const trashed = [];
    const realTrash = require('electron').shell.trashItem;
    require('electron').shell.trashItem = async (f) => { trashed.push(f); fs.rmSync(f, { force: true }); };
    try {
      const rl = new Library(rroot); await rl.open();
      const r = await rl.importFiles(files, { move: false, label: 'selftest' });
      const by = (n) => rl.db.items.find(i => i.name === n);
      ok(r.added === 11 && r.failed === 0, 'pairs: 11 files imported (' + r.added + ' added, ' + r.failed + ' failed)');
      const A = by('IMG_A.JPG'), Ar = by('IMG_A.CR2'), B = by('IMG_B (2).JPG'), Br = by('IMG_B (2).cr2');
      ok(A.raw === Ar.id && Ar.rawOf === A.id, 'pairs: IMG_A.JPG + IMG_A.CR2 are one item, the JPEG shown');
      ok(B.raw === Br.id && Br.rawOf === B.id, 'pairs: "IMG_B (2).JPG" + "IMG_B (2).cr2" pair as written, whatever the case');
      ok(!by('LONE.NEF').rawOf && !by('LONE.NEF').raw, 'pairs: a lone RAW stays a normal item');
      ok(!by('SPLIT.JPG').raw && !by('SPLIT.ARW').rawOf && by('SPLIT.JPG').file.split('/')[2] !== by('SPLIT.ARW').file.split('/')[2], 'pairs: the same name in different folders is not paired');
      ok(!by('TWO.JPG').raw && !by('TWO.JPEG').raw && !by('TWO.DNG').rawOf, 'pairs: two JPEGs for one RAW: none is paired');
      ok(rl.db.items.filter(i => i.rawOf).length === 2 && rl.db.items.filter(i => !i.rawOf).length === 9, 'pairs: 9 things to show for 11 files');
      // Camera numbers roll over: the same name in the same month can be two different shots.
      const fake = (t1, t2) => [{ id: 'fj', kind: 'photo', name: 'ROLL.JPG', file: 'Originals/2024/01/ROLL.JPG', taken: t1 }, { id: 'fr', kind: 'photo', name: 'ROLL.CR2', file: 'Originals/2024/01/ROLL.CR2', taken: t2 }];
      const far = fake('2024-01-05T10:00:00Z', '2024-01-20T15:00:00Z'); rl.pairRawJpeg(far);
      ok(!far[0].raw && !far[1].rawOf, 'pairs: same name but shot days apart is not paired');
      const near = fake('2024-01-05T10:00:00Z', '2024-01-05T10:00:01Z'); rl.pairRawJpeg(near);
      ok(near[0].raw === 'fr' && near[1].rawOf === 'fj', 'pairs: a second apart still pairs');
      const before = listOriginalsOf(rroot);
      await rl.flush();

      // An index from before this change: no raw / rawOf fields at all. It loads, then pairs.
      const idx = path.join(rroot, 'database', 'library.json');
      const old = JSON.parse(fs.readFileSync(idx, 'utf8'));
      for (const i of old.items) { delete i.raw; delete i.rawOf; }
      fs.writeFileSync(idx, JSON.stringify(old));
      let rl2 = new Library(rroot); await rl2.open();
      await rl2.flush();
      ok(rl2.db.items.length === 11 && rl2.db.items.filter(i => i.rawOf).length === 2, 'pairs: an index from before pairs loads, and its pairs are grouped at open');
      ok(JSON.parse(fs.readFileSync(idx, 'utf8')).items.filter(i => i.rawOf).length === 2, 'pairs: and the grouping was saved');
      ok(JSON.stringify(listOriginalsOf(rroot)) === JSON.stringify(before), 'pairs: no file was renamed, moved or deleted');
      // A new version's index read by an older one: the RAW is just an item that has an extra field.
      ok(rl2.db.items.every(i => i.id && i.file && fs.existsSync(rl2.originalPath(i))), 'pairs: every item, RAW too, is still a normal item with its file');

      // A link that points nowhere (an older version removed one side) is dropped, nothing is hidden for nothing.
      const raw2 = JSON.parse(fs.readFileSync(idx, 'utf8'));
      raw2.items = raw2.items.filter(i => i.name !== 'IMG_A.JPG');
      fs.writeFileSync(idx, JSON.stringify(raw2));
      rl2 = new Library(rroot); await rl2.open();
      ok(!rl2.db.items.find(i => i.name === 'IMG_A.CR2')?.rawOf, 'pairs: a RAW whose JPEG is gone is shown again');
      await rl2.flush();
      rl2 = new Library(rroot); await rl2.open(); // reconcile finds the JPEG again
      await rl2.reconcile(); rl2.pairRawJpeg(); rl2.buildMaps();
      ok(rl2.db.items.filter(i => i.rawOf).length === 2, 'pairs: a JPEG found later pairs with its RAW');

      // Recently Deleted and back
      const J = rl2.db.items.find(i => i.name === 'IMG_A.JPG');
      rl2.update([J.id], { deleted: Date.now() });
      ok(rl2.byId.get(J.raw).deleted, 'pairs: delete moves both to Recently Deleted');
      rl2.update([J.id], { deleted: null });
      ok(!rl2.byId.get(J.raw).deleted && !J.deleted, 'pairs: and restore brings both back');

      // Hide and unhide keep both
      const v = new Vault(rroot); await v.setup('a long enough password');
      await v.hide(rl2, [J.id], Library.isWebPhoto);
      ok(!rl2.byId.has(J.id) && !rl2.byId.has(J.raw) && v.items.length === 2, 'pairs: hide takes both files into Hidden');
      await v.unhide(rl2, [J.id]);
      const J2 = rl2.byId.get(J.id);
      ok(J2 && rl2.byId.get(J.raw)?.rawOf === J.id && J2.raw === J.raw && v.items.length === 0 && fs.existsSync(rl2.originalPath(J2)) && fs.existsSync(rl2.originalPath(rl2.byId.get(J.raw))), 'pairs: unhide puts both back, still one pair');
      v.lock();

      // Purge of a pair: both go to the Recycle Bin (stubbed here)
      const jp = rl2.originalPath(J2), rp = rl2.originalPath(rl2.byId.get(J.raw));
      trashed.length = 0;
      const pr = await rl2.purge([J.id]);
      ok(pr.failed.length === 0 && trashed.includes(jp) && trashed.includes(rp) && !rl2.byId.has(J.id) && !rl2.byId.has(J.raw), 'pairs: purge sends both files to the Recycle Bin');
      // One side stuck: the other is a normal photo again
      const Bj = rl2.db.items.find(i => i.name === 'IMG_B (2).JPG'), Bp = rl2.originalPath(rl2.byId.get(Bj.raw));
      const keep = require('electron').shell.trashItem;
      require('electron').shell.trashItem = async (f) => { if (f === Bp) throw new Error('bin refused'); fs.rmSync(f, { force: true }); };
      const pr2 = await rl2.purge([Bj.id]);
      require('electron').shell.trashItem = keep;
      const left = rl2.db.items.find(i => i.name === 'IMG_B (2).cr2');
      ok(pr2.failed.length === 1 && left && !left.rawOf && fs.existsSync(Bp), 'pairs: when the bin refuses the RAW it stays, and shows on its own');
    } finally {
      require('electron').shell.trashItem = realTrash;
    }
  }

  // 13. Import straight into Hidden. The files are encrypted from where they are. Nothing plain
  // lands in Originals, the cache or the vault folder. Own small library.
  {
    const { Vault } = require(path.join(SRC, 'vault.js'));
    const { walk } = require(path.join(SRC, 'library.js'));
    const hroot = path.join(tmp, 'Hidden Import.lightbox');
    const hl = new Library(hroot); await hl.open();
    const hsrc = path.join(srcDir, 'to-hide');
    const first = await makePhotos(hsrc, 70, 74);
    const nested = await makePhotos(path.join(hsrc, 'sub', 'deeper'), 74, 75);
    fs.writeFileSync(path.join(hsrc, 'notes.txt'), 'not a photo');
    const PW = 'import into hidden pw';
    let v = new Vault(hroot); await v.setup(PW);
    const bin = [];
    const stubTrash = async (f) => { bin.push(f); fs.rmSync(f, { force: true }); };
    const found = []; await walk(hsrc, found);
    ok(found.length === 5, 'hidden import: a folder is read recursively, photos and videos only (' + found.length + ' found)');

    const r1 = await v.importFiles(hl, found);
    ok(r1.added === 5 && r1.failed === 0 && v.items.length === 5, 'hidden import: 5 photos are in Hidden (' + r1.added + ' added)');
    const same = async (rec, src) => (await v.decryptToBuffer(v.fileOf(rec.id))).equals(fs.readFileSync(src));
    const bySrc = new Map(r1.items.map(x => [x.src, x.id]));
    let allSame = true;
    for (const f of found) { const rec = v.items.find(i => i.id === bySrc.get(f)); if (!rec || !await same(rec, f) || rec.name !== path.basename(f) || !rec.taken || !rec.hash || rec.kind !== 'photo') allSame = false; }
    ok(allSame, 'hidden import: every hidden file decrypts back to the source, byte for byte, with name, date and hash');
    ok(v.items.every(i => fs.existsSync(v.fileOf(i.id, 'thumbs'))), 'hidden import: each has an encrypted thumbnail');

    // Nothing plain anywhere in the library folder
    const everyFile = []; const goAll = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) goAll(f); else everyFile.push(f); } };
    goAll(hroot);
    const rel = everyFile.map(f => path.relative(hroot, f).split(path.sep).join('/'));
    ok(!fs.existsSync(path.join(hroot, 'Originals')) || !rel.some(f => f.startsWith('Originals/')), 'hidden import: nothing was written to Originals');
    ok(!rel.some(f => f.startsWith('.cache/') && /\.(jpe?g|png)$/i.test(f)), 'hidden import: nothing plain in the cache');
    ok(rel.every(f => f.startsWith('.vault/') || f.startsWith('database/') || f === 'desktop.ini' || f === '.icon.ico' || f.startsWith('.cache/')) && !rel.some(f => f.endsWith('.tmp')), 'hidden import: only encrypted files in the vault folder, no .tmp left ' + rel.filter(f => !(f.startsWith('.vault/') || f.startsWith('database/') || f === 'desktop.ini' || f === '.icon.ico' || f.startsWith('.cache/')) || f.endsWith('.tmp')).join(','));
    ok(fs.readFileSync(v.fileOf(v.items[0].id, 'thumbs')).subarray(16, 18).compare(Buffer.from([0xff, 0xd8])) !== 0 && (await v.decryptToBuffer(v.fileOf(v.items[0].id, 'thumbs'))).subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), 'hidden import: the thumbnail on disk is encrypted, and decrypts to a JPEG')

    // Duplicates, both ways
    const r2 = await v.importFiles(hl, found);
    ok(r2.added === 0 && r2.inHidden === 5 && v.items.length === 5, 'hidden import: files already in Hidden are skipped (5)');
    const vis = await makePhotos(path.join(srcDir, 'visible'), 80, 82);
    await hl.importFiles(vis, { move: false, label: 'selftest' });
    const r3 = await v.importFiles(hl, vis);
    ok(r3.added === 0 && r3.inLibrary === 2 && hl.db.items.length === 2 && v.items.length === 5, 'hidden import: files already in the library are skipped and counted (2), and stay in the library');
    // A look-alike (same size, same ends, different middle) is not a duplicate
    const twinA = path.join(srcDir, 'twin-a.jpg'), twinB = path.join(srcDir, 'twin-b.jpg');
    const base = fs.readFileSync(found[0]); const alt = Buffer.from(base); alt[Math.floor(base.length / 2)] ^= 0xff;
    fs.writeFileSync(twinA, base); fs.writeFileSync(twinB, alt);
    // Generated photos are small, so the quick fingerprint covers the whole file. The full compare is what counts here.
    ok(await v.sameAsHidden(bySrc.get(found[0]), found[0]) && !await v.sameAsHidden(bySrc.get(found[0]), twinB), 'hidden import: a different file never matches a hidden copy');

    // Remove the originals: only verified ones go to the bin
    const items = r1.items.slice();
    // damage the hidden copy of one source: flip one byte in its encrypted file
    const bad = items[1];
    const badFile = v.fileOf(bad.id); const bb = fs.readFileSync(badFile); bb[100] ^= 0x55; fs.writeFileSync(badFile, bb);
    const out = await v.trashVerified(items, stubTrash);
    ok(out.binned === 4 && out.mismatch === 1 && bin.length === 4 && !bin.includes(bad.src) && fs.existsSync(bad.src), 'hidden import: the source with a damaged hidden copy is kept, the other 4 go to the bin');
    ok(items.filter(x => x !== bad).every(x => !fs.existsSync(x.src)), 'hidden import: and the 4 verified sources are gone (to the stubbed bin)');
    // The bin refusing a file
    const solo = await makePhotos(path.join(srcDir, 'refuse'), 90, 91);
    const rr = await v.importFiles(hl, solo);
    const out2 = await v.trashVerified(rr.items, async () => { throw new Error('refused'); });
    ok(out2.refused === 1 && out2.binned === 0 && fs.existsSync(solo[0]), 'hidden import: if the Recycle Bin refuses a file, it stays');

    // Stop partway: after the first file; before any; during a big one. Never a half file, and the list matches the files.
    const consistent = () => {
      const files = fs.readdirSync(path.join(hroot, '.vault', 'files'));
      const thumbs = fs.readdirSync(path.join(hroot, '.vault', 'thumbs'));
      const prev = fs.existsSync(path.join(hroot, '.vault', 'previews')) ? fs.readdirSync(path.join(hroot, '.vault', 'previews')) : [];
      const ids = new Set(v.items.map(i => i.id));
      return ![...files, ...thumbs, ...prev].some(f => f.endsWith('.tmp')) && files.every(f => ids.has(f)) && [...ids].every(i => files.includes(i)) && thumbs.every(f => ids.has(f));
    };
    const more = await makePhotos(path.join(srcDir, 'more'), 100, 104);
    const before = v.items.length;
    const ac1 = new AbortController();
    const c1 = await v.importFiles(hl, more, { signal: ac1.signal, onProgress: (p) => { if (p.done >= 1) ac1.abort(); } });
    ok(c1.cancelled && c1.added === 1 && v.items.length === before + 1 && consistent(), 'hidden import: Cancel stops after the file in progress, with no partial file');
    const ac2 = new AbortController(); ac2.abort();
    const c2 = await v.importFiles(hl, more, { signal: ac2.signal });
    ok(c2.cancelled && c2.added === 0 && v.items.length === before + 1, 'hidden import: Cancel before the start adds nothing');
    const big = path.join(srcDir, 'big-video.mp4'); fs.writeFileSync(big, crypto.randomBytes(40 * 1024 * 1024));
    const ac3 = new AbortController();
    const pending = v.importFiles(hl, [big], { signal: ac3.signal });
    setTimeout(() => ac3.abort(), 25);
    const c3 = await pending;
    ok(consistent() && (c3.cancelled ? v.items.length === before + 1 : v.items.length === before + 2), 'hidden import: Cancel in the middle of a big file leaves no partial file (' + (c3.cancelled ? 'stopped' : 'it had already finished') + ')');

    // Hidden locks partway: the current file is finished and saved, then it stops
    const lockSet = await makePhotos(path.join(srcDir, 'lockme'), 110, 114);
    const n0 = v.items.length;
    const l1 = await v.importFiles(hl, lockSet, { onProgress: (p) => { if (p.done === 1) v.lock(); } });
    ok(l1.locked && l1.added === 1 && !v.unlocked, 'hidden import: locking stops the import after the current file (' + l1.added + ' made it in)');
    v = new Vault(hroot);
    ok(await v.unlock(PW) === true && v.items.length === n0 + 1 && v.items.some(i => i.name === path.basename(lockSet[0])) && consistent(), 'hidden import: that file is in the saved list after unlocking again');

    // A leftover .tmp from a crash is cleaned at the next unlock
    fs.writeFileSync(path.join(hroot, '.vault', 'files', 'deadbeef.tmp'), 'half a file');
    fs.writeFileSync(path.join(hroot, '.vault', 'thumbs', 'deadbeef.tmp'), 'half a thumb');
    v.lock(); v = new Vault(hroot);
    ok(await v.unlock(PW) === true && !fs.existsSync(path.join(hroot, '.vault', 'files', 'deadbeef.tmp')) && !fs.existsSync(path.join(hroot, '.vault', 'thumbs', 'deadbeef.tmp')), 'hidden import: a leftover .tmp file is removed at the next unlock');

    // A RAW + JPEG folder shows as pairs in Hidden too
    const pairDir = path.join(srcDir, 'hidden-pairs'); fs.mkdirSync(pairDir, { recursive: true });
    const [pj] = await makePhotos(path.join(pairDir, '_g'), 120, 121);
    const pwhen = new Date(2024, 120 % 12, 1 + (120 % 27), 10, 120 % 60, 0);
    fs.renameSync(pj, path.join(pairDir, 'HP_1.JPG')); fs.utimesSync(path.join(pairDir, 'HP_1.JPG'), pwhen, pwhen);
    fs.writeFileSync(path.join(pairDir, 'HP_1.CR2'), Buffer.from('fake raw for hidden ' + 'q'.repeat(3000))); fs.utimesSync(path.join(pairDir, 'HP_1.CR2'), pwhen, pwhen);
    const [pl] = await makePhotos(path.join(pairDir, '_h'), 121, 122);
    fs.renameSync(pl, path.join(pairDir, 'LONE.JPG'));
    const hp = await v.importFiles(hl, [path.join(pairDir, 'HP_1.JPG'), path.join(pairDir, 'HP_1.CR2'), path.join(pairDir, 'LONE.JPG')]);
    const hj = v.items.find(i => i.name === 'HP_1.JPG'), hr = v.items.find(i => i.name === 'HP_1.CR2');
    ok(hp.added === 3 && hj && hr && hj.raw === hr.id && hr.rawOf === hj.id && !v.items.find(i => i.name === 'LONE.JPG').raw, 'hidden import: a RAW + JPEG pair is grouped in Hidden, a lone JPEG is not');
    const vsaved = new Vault(hroot); await vsaved.unlock(PW);
    ok(vsaved.items.find(i => i.name === 'HP_1.JPG')?.raw === hr.id, 'hidden import: and the pairing was saved in the list');

    // Unhide an imported photo: it goes into the library like any other
    const pick = v.items.find(i => i.name === path.basename(found[2]));
    await v.unhide(hl, [pick.id]);
    const back = hl.byId.get(pick.id);
    ok(back && fs.existsSync(hl.originalPath(back)) && await quickHash(hl.originalPath(back), fs.statSync(hl.originalPath(back)).size) === back.hash, 'hidden import: unhide puts an imported photo into the library, intact')
    ok(back && back.hash && !v.items.some(i => i.id === pick.id), 'hidden import: and it leaves Hidden');
  }

  nothingLost('at the end');
}

const timer = setTimeout(() => { console.log('FAIL the self-test did not finish in 4 minutes'); process.exit(1); }, 4 * 60 * 1000);

app.whenReady().then(async () => {
  try { await run(); } catch (e) { console.log('FAIL the self-test stopped with an error: ' + (e?.stack || e)); failed++; }
  clearTimeout(timer);
  await new Promise(r => setTimeout(r, 500)); // let background thumbnails finish before the folder goes
  try { removeAll(tmp); } catch (e) { console.log('(could not remove ' + tmp + ': ' + e.message + ')'); }
  console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
  app.exit(failed ? 1 : 0);
});
