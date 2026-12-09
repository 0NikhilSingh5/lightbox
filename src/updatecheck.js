// After an update (or the first run of a new version): is the library all there?
//
// Two steps. The first is quick and runs before the window opens, because it may swap the index:
// if the index came up with fewer photos than it had before the update, and there are more photos
// on disk than the index lists, it goes back to the copy taken before the update.
// The second runs in the background: it looks for every photo's original file, in small batches,
// so a library of 50,000 photos doesn't freeze the window.
//
// Neither step ever deletes anything. A photo whose file can't be found stays in the index, and
// is reported.
const fs = require('fs');
const snapshots = require('./snapshots');

const SAMPLE = 50; // how many missing files to write in the log

// True on the first run of a version, which is after an update (or a first install).
function isNewVersion(config, version) {
  return config.lastRunVersion !== version;
}

// Step 1. Returns what the window and the log need. It takes the numbers saved before the update
// out of `config` (the caller saves it): they are for this update only, and a stale one must
// never make a later start look like a loss.
async function afterUpdate({ lib, config, version }) {
  const from = config.lastRunVersion || null;
  const expected = Number.isFinite(config.preUpdateCount) && config.lastGoodVersion && config.lastGoodVersion !== version ? config.preUpdateCount : null;
  delete config.preUpdateCount;
  let restored = null, adopted = 0, error = null;
  try {
    if (expected !== null && lib.db.items.length < expected) {
      // Fewer than before. That can be real: photos deleted, then the update. So only go back to
      // the old copy if the photos are still on disk, more than the index lists. If the files
      // aren't there either, the index is right and the old copy would only bring back ghosts.
      const onDisk = (await lib.originalFiles()).length;
      if (onDisk > lib.db.items.length) {
        const snap = snapshots.newestUsable(lib.root, { tag: 'before-update' });
        if (snap) restored = await lib.restoreFrom(snap);
        else {
          // No copy to go back to, but the photos are there. Add the ones the list is missing.
          adopted = await lib.reconcile();
          if (adopted) { lib.buildMaps(); await lib.flush(); }
        }
      }
    }
  } catch (e) { error = e?.message || String(e); }
  return { from, to: version, expected, restored, adopted, error };
}

// Step 2. Writes one line to `logFile` and returns the result for the window.
async function scan({ lib, step1, logFile }) {
  const started = Date.now();
  let missing = [], error = step1.error;
  try { missing = await lib.checkOriginals(); } catch (e) { error = e?.message || String(e); }
  const result = {
    from: step1.from, to: step1.to,
    items: lib.db.items.length,
    expected: step1.expected,
    restored: step1.restored ? { from: step1.restored.from, items: step1.restored.items } : null,
    adopted: step1.adopted || 0,
    missing: missing.length,
    // A first run of an empty library isn't news.
    quiet: lib.db.items.length === 0 && step1.expected === null,
    log: logFile,
  };
  try {
    fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...result, missingSample: missing.slice(0, SAMPLE).map(i => i.file), ms: Date.now() - started, error }) + '\n');
  } catch { /* nowhere to write: the window still gets the result */ }
  return result;
}

module.exports = { isNewVersion, afterUpdate, scan };
