// What happens to the library just before an update installs.
//
// An update replaces Lightbox's program files and restarts it. The library isn't part of that,
// but it is the one thing that must come through untouched. So before an update installs:
//   1. wait for anything that is copying photos to finish (never stop it halfway)
//   2. write the index to disk
//   3. copy it to database/snapshots as before-update-<version>
//   4. open the copy and check it holds as many photos as the library does
// If any step fails, the update does not install.
const snapshots = require('./snapshots');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const WAIT_MS = 10 * 60 * 1000;

// Opens the copy that was just made and checks it against the library.
function verify(lib, made) {
  if (!made) return null; // an empty or damaged index with good copies already kept: nothing new to protect
  const back = snapshots.inspect(made.file);
  if (!back || back.items !== lib.db.items.length) {
    throw new Error(`The library copy didn’t check out (${back ? back.items : 'unreadable'} of ${lib.db.items.length} photos). Lightbox won’t update until that’s sorted out.`);
  }
  snapshots.prune(lib.root);
  return made;
}

async function copyForUpdate(lib, version) {
  await lib.flush();
  return verify(lib, await snapshots.snapshot(lib, 'before-update-' + version));
}

// The same, without waiting, for a normal quit. electron-updater installs on quit too, and that
// doesn't go through the Restart button.
function copyForUpdateSync(lib, version) {
  lib.writeSync();
  return verify(lib, snapshots.snapshotNow(lib, 'before-update-' + version));
}

// isBusy() says why the library is in use ('importing', 'backing up'), or returns nothing.
// Nothing is aborted: it waits, up to 10 minutes, and then refuses.
async function prepareForUpdate({ lib, version, isBusy, say, timeoutMs = WAIT_MS, pollMs = 500 }) {
  if (!lib) return null;
  const until = Date.now() + timeoutMs;
  let told = false;
  for (let round = 0; round < 5; round++) {
    for (let why = isBusy(); why; why = isBusy()) {
      if (Date.now() >= until) throw new Error(`Lightbox is still ${why}. It’ll update when that’s done.`);
      if (!told) { told = true; say?.(`Finishing ${why === 'importing' ? 'the import' : 'the backup'} first. Then Lightbox will update.`); }
      await sleep(pollMs);
    }
    const made = await copyForUpdate(lib, version);
    // Something may have started while the copy was being made. If so, wait for that too.
    if (!isBusy()) return made;
  }
  throw new Error('Lightbox is busy. It’ll update when it’s done.');
}

module.exports = { prepareForUpdate, copyForUpdate, copyForUpdateSync, verify };
