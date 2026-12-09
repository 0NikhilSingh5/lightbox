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
