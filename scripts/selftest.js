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

  // 14. Bursts. One item for a burst, grouped only on a real signal (names with BURST, Samsung's
  // numbered series, an iPhone's burst id). Photos taken close together are NOT grouped.
  // Only index fields change. Own small library.
  {
    const { Vault } = require(path.join(SRC, 'vault.js'));
    const { appleBurstId } = require(path.join(SRC, 'library.js'));
    const broot = path.join(tmp, 'Bursts Library.lightbox');
    const bsrc = path.join(srcDir, 'bursts');
    fs.mkdirSync(bsrc, { recursive: true });
    let n = 0;
    // A photo with a given name, all taken at the same minute (a few seconds apart), so only the name can group them.
    const mk = async (name, sec = 0, minute = 30, day = 5) => {
      n++;
      await sharp({ create: { width: 200, height: 120, channels: 3, background: { r: (n * 41) % 255, g: (n * 87) % 255, b: (n * 23) % 255 } } })
        .composite([{ input: Buffer.from(`<svg width="200" height="120"><circle cx="${20 + n * 6}" cy="60" r="${10 + n}" fill="white"/></svg>`) }])
        .withExif({ IFD2: { DateTimeOriginal: `2024:09:${String(day).padStart(2, '0')} 14:${String(minute).padStart(2, '0')}:${String(sec).padStart(2, '0')}` } })
        .jpeg({ quality: 85 }).toFile(path.join(bsrc, name));
    };
    await mk('00000IMG_00000_BURST20190830175200234.jpg', 0);
    await mk('00001IMG_00001_BURST20190830175200234_COVER.jpg', 1);
    await mk('00002IMG_00002_BURST20190830175200234.jpg', 2);
    await mk('IMG_20200101_120000_BURST001.jpg', 0, 31); await mk('IMG_20200101_120000_BURST002.jpg', 1, 31);
    await mk('20190830_175200_001.jpg', 0, 32); await mk('20190830_175200_002.jpg', 1, 32); await mk('20190830_175200_003.jpg', 2, 32);
    await mk('20190901_100000_001.jpg', 0, 33); await mk('20190901_100000_002.jpg', 1, 33);   // only two: not a Samsung burst
    for (let i = 1; i <= 4; i++) await mk(`DSC_000${i}.jpg`, i, 34);                           // close together, no signal
    await mk('LONE_BURST001.jpg', 0, 35);                                                      // one frame only
    const files = fs.readdirSync(bsrc).map(f => path.join(bsrc, f));
    const bl = new Library(broot); await bl.open();
    await bl.importFiles(files, { move: false, label: 'selftest' });
    const by = (nm) => bl.db.items.find(i => i.name === nm);
    const total = files.length;
    ok(bl.db.items.length === total, 'bursts: ' + total + ' files imported');
    const pix = by('00001IMG_00001_BURST20190830175200234_COVER.jpg');
    ok(pix.burst?.length === 2 && by('00000IMG_00000_BURST20190830175200234.jpg').burstOf === pix.id && by('00002IMG_00002_BURST20190830175200234.jpg').burstOf === pix.id, 'bursts: Pixel names with one burst id are grouped, the _COVER photo is the cover');
    const seq = by('IMG_20200101_120000_BURST001.jpg');
    ok(seq.burst?.length === 1 && by('IMG_20200101_120000_BURST002.jpg').burstOf === seq.id, 'bursts: BURST001 / BURST002 with the same name before them are grouped');
    const sam = by('20190830_175200_001.jpg');
    ok(sam.burst?.length === 2 && by('20190830_175200_003.jpg').burstOf === sam.id, 'bursts: Samsung 001, 002, 003 are grouped');
    ok(!by('20190901_100000_001.jpg').burst && !by('20190901_100000_002.jpg').burstOf, 'bursts: only two of a Samsung-style series: not grouped');
    ok([1, 2, 3, 4].every(i => !by(`DSC_000${i}.jpg`).burst && !by(`DSC_000${i}.jpg`).burstOf), 'bursts: photos taken seconds apart with no burst signal are NOT grouped');
    ok(!by('LONE_BURST001.jpg').burst && !by('LONE_BURST001.jpg').burstOf, 'bursts: a single BURST photo is not a group');
    const shown = () => bl.db.items.filter(i => !i.burstOf && !i.rawOf && !i.liveOf);
    ok(shown().length === total - 2 - 1 - 2, 'bursts: 3 + 2 + 3 photos show as 3 items (' + shown().length + ' shown of ' + total + ')');
    const origs = listOriginalsOf(broot);
    await bl.flush();

    // an index from before bursts loads and groups at open, and no file is touched
    const bidx = path.join(broot, 'database', 'library.json');
    const old = JSON.parse(fs.readFileSync(bidx, 'utf8'));
    for (const i of old.items) { delete i.burst; delete i.burstOf; }
    fs.writeFileSync(bidx, JSON.stringify(old));
    let b2 = new Library(broot); await b2.open(); await b2.flush();
    ok(b2.db.items.filter(i => i.burst).length === 3 && JSON.stringify(listOriginalsOf(broot)) === JSON.stringify(origs), 'bursts: an index from before bursts loads, groups at open, and no file is renamed, moved or deleted');
    ok(JSON.parse(fs.readFileSync(bidx, 'utf8')).items.filter(i => i.burst).length === 3, 'bursts: and the grouping was saved');

    // Apple: the id is in the file's EXIF MakerNote. Two photos with the same id are one burst, and a bad note is ignored.
    const note = (uuid) => { const b = Buffer.alloc(14 + 2 + 12 + 4 + 40); b.write('Apple iOS\0', 0, 'latin1'); b.writeUInt16BE(1, 10); b.write('MM', 12, 'latin1'); b.writeUInt16BE(1, 14); b.writeUInt16BE(0x000B, 16); b.writeUInt16BE(2, 18); b.writeUInt32BE(uuid.length + 1, 20); b.writeUInt32BE(32, 24); b.write(uuid + '\0', 32, 'latin1'); return b; };
    ok(appleBurstId(note('A1B2C3D4-0000-4000-8000-0123456789AB')) === 'A1B2C3D4-0000-4000-8000-0123456789AB' && appleBurstId(Buffer.from('not an apple note at all, nothing here')) === null && appleBurstId(null) === null, 'bursts: an iPhone burst id is read from the MakerNote, anything else gives none');
    const plain = b2.db.items.filter(i => /^DSC_000[12]\.jpg$/.test(i.name));
    for (const i of plain) i.burstId = 'A1B2C3D4-0000-4000-8000-0123456789AB';
    b2.pairBursts();
    const ap = plain.find(i => i.burst);
    ok(ap && ap.burst.length === 1 && plain.some(i => i.burstOf === ap.id), 'bursts: two photos with the same iPhone burst id are grouped');
    b2.buildMaps();

    // Make cover: the shown photo changes, likes and albums follow, the count stays
    const alb = b2.albumCreate('Self-test burst', [by('IMG_20200101_120000_BURST001.jpg').id]);
    const c0 = b2.db.items.find(i => i.name === 'IMG_20200101_120000_BURST001.jpg');
    b2.update([c0.id], { fav: true });
    const m0 = b2.db.items.find(i => i.name === 'IMG_20200101_120000_BURST002.jpg');
    b2.setBurstCover(m0.id);
    ok(m0.burst?.length === 1 && m0.burst[0] === c0.id && c0.burstOf === m0.id && !c0.burst && m0.fav && !c0.fav, 'bursts: Make cover swaps the cover, and the like moves with it');
    ok(b2.db.albums.find(a => a.id === alb.id).items.includes(m0.id) && !b2.db.albums.find(a => a.id === alb.id).items.includes(c0.id), 'bursts: and the album now holds the new cover');
    ok(b2.setBurstCover(c0.id).length === 2 && c0.burst?.length === 1, 'bursts: and it can be changed back');

    // Delete, restore, hide, unhide act on the whole burst
    const S0 = b2.db.items.find(i => i.name === '20190830_175200_001.jpg');
    b2.update([S0.id], { deleted: Date.now() });
    ok(S0.burst.every(id => b2.byId.get(id).deleted), 'bursts: delete moves every photo to Recently Deleted');
    b2.update([S0.id], { deleted: null });
    ok(S0.burst.every(id => !b2.byId.get(id).deleted), 'bursts: and restore brings every photo back');
    const bv = new Vault(broot); await bv.setup('burst test password');
    const ids = [S0.id, ...S0.burst];
    await bv.hide(b2, [S0.id], Library.isWebPhoto);
    ok(ids.every(id => !b2.byId.has(id)) && bv.items.length === 3, 'bursts: hide takes every photo into Hidden');
    await bv.unhide(b2, [S0.id]);
    const S1 = b2.byId.get(S0.id);
    ok(ids.every(id => b2.byId.has(id) && fs.existsSync(b2.originalPath(b2.byId.get(id)))) && S1.burst?.length === 2 && S1.burst.every(id => b2.byId.get(id).burstOf === S1.id), 'bursts: unhide puts every photo back, still one burst');
    bv.lock();

    // Purge sends every file to the Recycle Bin (stubbed). If the bin refuses one, the others still go and the burst shrinks.
    const trashed = [];
    const realTrash = require('electron').shell.trashItem;
    const stuckFile = b2.originalPath(b2.byId.get(S1.burst[1]));
    require('electron').shell.trashItem = async (f) => { if (f === stuckFile) throw new Error('refused'); trashed.push(f); fs.rmSync(f, { force: true }); };
    try {
      const r = await b2.purge([S1.id]);
      ok(r.failed.length === 1 && trashed.length === 2 && !b2.byId.has(S1.id) && !b2.byId.get(S1.burst?.[0] ?? 'x'), 'bursts: purge bins the whole burst, and the file the bin refused stays');
      const left = b2.db.items.find(i => i.name === b2.byId.get(r.failed[0])?.name);
      ok(left && !left.burstOf && !left.burst && fs.existsSync(stuckFile), 'bursts: the refused photo shows on its own again');
    } finally { require('electron').shell.trashItem = realTrash; }

    // A burst imported into Hidden groups there too
    await mk('IMG_20210202_101010_BURST001.jpg', 0, 40); await mk('IMG_20210202_101010_BURST002.jpg', 1, 40);
    await bv.unlock('burst test password');
    const hb = await bv.importFiles(b2, [path.join(bsrc, 'IMG_20210202_101010_BURST001.jpg'), path.join(bsrc, 'IMG_20210202_101010_BURST002.jpg')]);
    const hc = bv.items.find(i => i.name === 'IMG_20210202_101010_BURST001.jpg');
    ok(hb.added === 2 && hc?.burst?.length === 1 && bv.items.find(i => i.name === 'IMG_20210202_101010_BURST002.jpg').burstOf === hc.id, 'bursts: a burst imported into Hidden is grouped there too');
    bv.lock();

    // 15. A library from before bursts: iPhone burst ids sit in the photos' EXIF but were never read.
    // The one-time scan reads them (read only), groups once, and does not run again.
    const aroot = path.join(tmp, 'Backfill Library.lightbox');
    const asrc = path.join(srcDir, 'backfill'); fs.mkdirSync(asrc, { recursive: true });
    const UU = '0A1B2C3D-1111-4222-8333-444455556666';
    // A JPEG with an Apple-style MakerNote in its EXIF, built by hand (no photo library can write one).
    const noteJpeg = async (name, uuid, sec) => {
      let jpg = await sharp({ create: { width: 160, height: 100, channels: 3, background: { r: (sec * 53) % 255, g: (sec * 29) % 255, b: 120 } } })
        .composite([{ input: Buffer.from(`<svg width="160" height="100"><circle cx="${20 + sec * 9}" cy="50" r="${8 + sec}" fill="white"/></svg>`) }]).jpeg().toBuffer();
      if (uuid) {
        const mn = note(uuid);
        const tiff = Buffer.alloc(44 + mn.length);
        tiff.write('MM', 0, 'latin1'); tiff.writeUInt16BE(0x2A, 2); tiff.writeUInt32BE(8, 4);
        tiff.writeUInt16BE(1, 8); tiff.writeUInt16BE(0x8769, 10); tiff.writeUInt16BE(4, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt32BE(26, 18);
        tiff.writeUInt16BE(1, 26); tiff.writeUInt16BE(0x927C, 28); tiff.writeUInt16BE(7, 30); tiff.writeUInt32BE(mn.length, 32); tiff.writeUInt32BE(44, 36);
        mn.copy(tiff, 44);
        const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
        const hdr = Buffer.alloc(4); hdr.writeUInt16BE(0xFFE1, 0); hdr.writeUInt16BE(body.length + 2, 2);
        jpg = Buffer.concat([jpg.subarray(0, 2), hdr, body, jpg.subarray(2)]);
      }
      const f = path.join(asrc, name); fs.writeFileSync(f, jpg);
      const t = new Date(2024, 9, 1, 10, 0, sec); fs.utimesSync(f, t, t);
    };
    for (let k = 0; k < 3; k++) await noteJpeg(`IMG_70${k}.JPG`, UU, k);
    await noteJpeg('IMG_703.JPG', null, 3);                              // an Apple photo with no burst id
    await noteJpeg('IMG_704.JPG', '0A1B2C3D-9999-4222-8333-000000000000', 4); // a single photo with its own id
    await noteJpeg('OTHER_1.JPG', UU, 5);                                // not an Apple photo (no Make): never read
    const al = new Library(aroot); await al.open();
    await al.importFiles(fs.readdirSync(asrc).map(f => path.join(asrc, f)), { move: false, label: 'selftest' });
    await al.flush();
    ok(al.db.items.filter(i => i.burst).length === 1, 'backfill: (new imports already group on their burst id)');
    // Make it look like a library from before: no burstId, no grouping, and the photos came from an iPhone
    const aidx = path.join(aroot, 'database', 'library.json');
    const old2 = JSON.parse(fs.readFileSync(aidx, 'utf8'));
    for (const i of old2.items) { delete i.burstId; delete i.burst; delete i.burstOf; if (!i.name.startsWith('OTHER')) i.camera = { make: 'Apple', model: 'iPhone 15' }; }
    fs.writeFileSync(aidx, JSON.stringify(old2));
    const before = listOriginalsOf(aroot);
    const sums = (r) => before.map(f => crypto.createHash('md5').update(fs.readFileSync(path.join(r, f))).digest('hex')).join();
    const sumBefore = sums(aroot);
    let a2 = new Library(aroot); await a2.open();
    ok(a2.db.items.every(i => !i.burst && !i.burstOf) && !a2.db.burstScan, 'backfill: the old library has no bursts and has not been scanned');
    // stopped partway: carries on where it left off
    let calls = 0;
    const r1 = await a2.backfillBurstIds({ batch: 1, gap: 1, pause: () => ++calls > 2 });
    ok(r1.state === 'paused' && r1.checked === 2 && a2.db.items.filter(i => i.burstChecked).length === 2 && !a2.db.burstScan, 'backfill: stopped partway (an import started): not marked done, 2 photos remembered as looked at');
    const r2 = await a2.backfillBurstIds({ batch: 2, gap: 1 });
    ok(r2.state === 'done' && r2.checked === 3 && r2.found >= 2, 'backfill: carried on with the rest only (' + r2.checked + ' more looked at)');
    const same = a2.db.items.filter(i => /^IMG_70[012]/.test(i.name));
    const cover = same.find(i => i.burst);
    ok(cover && cover.burst.length === 2 && same.filter(i => i.burstOf === cover.id).length === 2, 'backfill: the three photos with the same Apple burst id are now one burst');
    ok(!a2.db.items.find(i => i.name === 'IMG_703.JPG').burstId && !a2.db.items.find(i => i.name === 'IMG_703.JPG').burstOf && !a2.db.items.find(i => i.name === 'IMG_704.JPG').burstOf, 'backfill: a photo with no id, and one with an id of its own, are left alone');
    const oth = a2.db.items.find(i => i.name === 'OTHER_1.JPG');
    ok(!oth.burstId && !oth.burstOf, 'backfill: a photo that is not from an Apple camera is not read');
    ok(a2.db.burstScan === 1 && !a2.db.items.some(i => i.burstChecked), 'backfill: the library is marked done and the per-photo marks are gone');
    ok(sums(aroot) === sumBefore && JSON.stringify(listOriginalsOf(aroot)) === JSON.stringify(before), 'backfill: read only, every photo is byte for byte the same and in the same place');
    const idx2 = JSON.parse(fs.readFileSync(aidx, 'utf8').toString());
    await a2.flush();
    ok(JSON.parse(fs.readFileSync(aidx, 'utf8')).burstScan === 1, 'backfill: the done flag is saved');
    // a second run does nothing
    for (const i of a2.db.items) if (/^IMG_70[0-4]/.test(i.name)) delete i.burstId;
    const r3 = await a2.backfillBurstIds({ batch: 5, gap: 1 });
    ok(r3.state === 'already' && r3.checked === 0, 'backfill: the flag stops a second run');
    // and it survives a restart
    a2 = new Library(aroot); await a2.open();
    ok((await a2.backfillBurstIds({ gap: 1 })).state === 'already' && a2.db.items.filter(i => i.burst).length === 1, 'backfill: after a restart it does not run again, and the burst is still grouped');
  }

  // 16. Pick from Lightbox: a flat folder of hard links inside the library, one per visible
  // photo. Same-named photos don't collide, deleted photos leave it, originals are never touched.
  {
    const picker = require(path.join(SRC, 'picker.js'));
    const proot = path.join(tmp, 'Picker Library.lightbox');
    const pa = path.join(srcDir, 'picker-a'), pb = path.join(srcDir, 'picker-b');
    fs.mkdirSync(pa, { recursive: true }); fs.mkdirSync(pb, { recursive: true });
    await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 10, g: 20, b: 30 } } }).withExif({ IFD2: { DateTimeOriginal: '2024:03:01 10:00:00' } }).jpeg().toFile(path.join(pa, 'same.jpg'));
    await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 90, g: 80, b: 70 } } }).withExif({ IFD2: { DateTimeOriginal: '2024:05:01 10:00:00' } }).jpeg().toFile(path.join(pb, 'same.jpg'));
    const more = await makePhotos(path.join(srcDir, 'picker-c'), 60, 63);
    const pl = new Library(proot); await pl.open();
    await pl.importFiles([path.join(pa, 'same.jpg'), path.join(pb, 'same.jpg'), ...more], { move: false, label: 'selftest' });
    const pdir = picker.dirOf(proot);
    const names = () => fs.readdirSync(pdir).sort().join('|');
    let ps = await picker.sync(pl);
    ok(ps.total === 5 && ps.added === 5 && fs.existsSync(pdir) && fs.readdirSync(pdir).length === 5, 'picker: 5 photos, 5 links in the picker folder');
    ok(names() === 'same (2).jpg|same.jpg|selftest_60.jpg|selftest_61.jpg|selftest_62.jpg', 'picker: two photos with the same name are both there, under different names (' + names() + ')');
    const march = pl.db.items.find(i => i.name === 'same.jpg' && i.file.includes('/03/'));
    const link = fs.statSync(path.join(pdir, 'same.jpg'), { bigint: true }), orig = fs.statSync(pl.originalPath(march), { bigint: true });
    ok(link.ino !== 0n && link.ino === orig.ino && link.dev === orig.dev && orig.nlink >= 2n && link.size === orig.size, 'picker: an entry is a hard link to the original, so it takes no extra disk space');
    const inos = new Set(pl.db.items.map(i => fs.statSync(pl.originalPath(i), { bigint: true }).ino));
    ok(fs.readdirSync(pdir).every(f => inos.has(fs.statSync(path.join(pdir, f), { bigint: true }).ino)), 'picker: every entry points at a photo in Originals');
    const gone = pl.db.items.find(i => i.name === 'selftest_61.jpg');
    pl.update([gone.id], { deleted: Date.now() });
    ps = await picker.sync(pl);
    ok(!fs.existsSync(path.join(pdir, 'selftest_61.jpg')) && fs.existsSync(pl.originalPath(gone)), 'picker: a photo in Recently Deleted leaves the picker folder, its original stays');
    pl.update([gone.id], { deleted: null });
    await picker.sync(pl);
    ok(fs.existsSync(path.join(pdir, 'selftest_61.jpg')), 'picker: restoring it brings the link back');
    ps = await picker.sync(pl);
    ok(ps.added === 0 && ps.removed === 0, 'picker: syncing again adds and removes nothing');
    const sizeBefore = Number(orig.size), bytesBefore = crypto.createHash('md5').update(fs.readFileSync(pl.originalPath(march))).digest('hex');
    await picker.clearDir(proot);
    ok(!fs.existsSync(pdir) && pl.db.items.every(i => fs.existsSync(pl.originalPath(i))) && crypto.createHash('md5').update(fs.readFileSync(pl.originalPath(march))).digest('hex') === bytesBefore && fs.statSync(pl.originalPath(march)).size === sizeBefore, 'picker: turning it off removes the links, never an original');
  }

  // 17. Screenshots straight to the library: a new screenshot in the Screenshots folder is
  // picked up once it has finished being written, and moves into the library marked as one.
  {
    const { ScreenshotInbox, isScreenshot } = require(path.join(SRC, 'screenshots.js'));
    const sdir = path.join(tmp, 'Screenshots'); fs.mkdirSync(sdir, { recursive: true });
    const old = path.join(sdir, 'Screenshot 2020-01-01 101010.png');
    await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toFile(old);
    const t0 = new Date(Date.now() - 60000); fs.utimesSync(old, t0, t0); // saved before the setting was turned on
    ok(isScreenshot('Screenshot 2026-12-20 101010.png') && isScreenshot('Screenshot (4).PNG') && !isScreenshot('notes.txt') && !isScreenshot('clip.mp4') && !isScreenshot('~$Screenshot.png'), 'screenshots: only photo files count');
    const inbox = new ScreenshotInbox(sdir, { since: Date.now() - 1000, settleMs: 120, pollMs: 25, debounceMs: 30 });
    const got = new Promise(res => inbox.once('found', res));
    inbox.start();
    const fresh = path.join(sdir, 'Screenshot 2026-12-20 101010.png');
    // Written in two goes, like a screenshot still being saved.
    fs.writeFileSync(fresh, Buffer.from('not yet'));
    await new Promise(r => setTimeout(r, 70));
    const pngBytes = await sharp({ create: { width: 100, height: 80, channels: 3, background: { r: 200, g: 120, b: 40 } } }).png().toBuffer();
    fs.writeFileSync(fresh, pngBytes);
    const found = await got;
    inbox.stop();
    await new Promise(r => setTimeout(r, 80));
    ok(found.length === 1 && found[0] === fresh, 'screenshots: a finished screenshot is offered, one from before the setting was on is not (' + found.length + ')');
    ok(fs.readFileSync(fresh).equals(pngBytes), 'screenshots: the file is left whole and untouched while it settles');
    const sl = new Library(path.join(tmp, 'Shots Library.lightbox')); await sl.open();
    const sr = await sl.importFiles(found, { move: true, label: 'Screenshots' });
    const si = sl.db.items[0];
    ok(sr.added === 1 && !fs.existsSync(fresh) && si && si.screenshot === true && si.kind === 'photo' && fs.existsSync(sl.originalPath(si)), 'screenshots: it moves into the library, marked as a screenshot');
    ok(fs.existsSync(old), 'screenshots: a screenshot from before the setting was turned on is left alone');
    await sl.flush();
  }

  nothingLost('at the end');
}

const timer = setTimeout(() => { console.log('FAIL the self-test did not finish in 4 minutes'); process.exit(1); }, 4 * 60 * 1000);

app.whenReady().then(async () => {
  try { await run(); } catch (e) { console.log('FAIL the self-test stopped with an error: ' + (e?.stack || e)); failed++; }
  clearTimeout(timer);
  await new Promise(r => setTimeout(r, 500)); // let background thumbnails finish before the folder goes
  try { removeAll(tmp); } catch {
    await new Promise(r => setTimeout(r, 900)); // a thumbnail was still being written: one more go
    try { removeAll(tmp); } catch (e) { console.log('(could not remove ' + tmp + ': ' + e.message + ')'); }
  }
  console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
  app.exit(failed ? 1 : 0);
});
