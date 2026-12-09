// Where the library may live.
//
// The installer replaces Lightbox's own folder on every update. A library inside it would be
// wiped, photos included. The settings folder and the temp folder are cleaned up too, by
// uninstalling and by Windows. So a library is refused in any of them.
//
// Only fs and path, so it can be tested without Electron.
const fs = require('fs');
const path = require('path');

// The real path, even if the folder doesn't exist yet: the nearest folder that does exist is
// resolved (junctions, short names, case) and the rest is put back on the end.
function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
}

const key = (p) => realish(p).toLowerCase().replace(/[\\/]+$/, '') + path.sep;

// `places` is { reason: folder }. Returns the first reason whose folder holds `root`, or null.
function unsafeLocation(root, places) {
  const me = key(root);
  for (const [reason, dir] of Object.entries(places)) {
    if (dir && me.startsWith(key(dir))) return reason;
  }
  return null;
}

const WHY = {
  install: 'Pick a folder outside Lightbox’s own folder. Updates replace that folder.',
  settings: 'Pick a folder outside Lightbox’s settings folder. It isn’t a safe place for photos.',
  temp: 'Pick a folder outside the Windows temp folder. Windows clears it out.',
};

module.exports = { unsafeLocation, realish, WHY };
