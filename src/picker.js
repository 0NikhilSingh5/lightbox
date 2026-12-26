// "Pick from Lightbox": makes the library's photos available inside other apps' Open dialogs
// (WhatsApp, browsers, anything that uses the Windows file picker).
//
// Two parts:
//   1. A flat folder of hard links inside the library (<library>\.picker), one per visible photo.
//      A hard link is another name for the same file, so it takes no extra disk space, and the
//      original in Originals/ is never copied, moved or changed.
//   2. A per-user shell folder entry (HKCU) that puts "Lightbox" in the navigation pane of
//      Explorer and of every Open dialog, pointing at that folder. The desktop icon is hidden.
//
// The registry is only written under HKCU, and only by the app while the setting is on.
const fsp = require('fs').promises;
const path = require('path');
const { execFile } = require('child_process');

const PICKER_DIR = '.picker';
// The shell item's own id. Fixed forever: it is how Explorer and the Open dialogs know Lightbox.
const CLSID = '{A0A60B3D-F3C9-4C16-976B-5BADD4D6042A}';
const FOLDER_INSTANCE = '{0E5AAE11-A475-4C5B-AB00-C66DE400274E}'; // a shell folder backed by a real folder
const REG = {
  clsid: `HKCU\\Software\\Classes\\CLSID\\${CLSID}`,
  desktop: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${CLSID}`,
  hideNew: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel',
  hideClassic: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\ClassicStartMenu',
};

const dirOf = (root) => path.join(root, PICKER_DIR);

// What shows in the picker: one file per photo that is actually in the library. A RAW + JPEG
// pair shows its JPEG, a burst its cover, a Live Photo its still, and Recently Deleted is left
// out. Names are made unique, so two photos called the same thing don't overwrite each other.
function pickerNames(items) {
  const used = new Set();
  const out = [];
  for (const it of items) {
    if (!it || it.deleted || it.rawOf || it.burstOf || it.liveOf) continue;
    const name = it.name || path.posix.basename(it.file || '');
    if (!name) continue;
    const ext = path.extname(name);
    const base = name.slice(0, -ext.length || undefined) || name;
    let n = name, k = 2;
    while (used.has(n.toLowerCase())) n = `${base} (${k++})${ext}`;
    used.add(n.toLowerCase());
    out.push({ name: n, item: it });
  }
  return out;
}

const statOf = (file) => fsp.stat(file, { bigint: true }).catch(() => null);

// Are these two directory entries the same file underneath? True for hard links.
function sameFile(a, b) {
  if (a.ino !== 0n) return a.ino === b.ino && a.dev === b.dev;
  return a.size === b.size && a.mtimeNs === b.mtimeNs;
}

// Brings the picker folder in line with the library: links the new photos, unlinks the ones
// that were deleted, hidden, moved to the vault or are missing. Only ever touches <root>\.picker.
async function sync(lib, items = lib.db.items) {
  const dir = dirOf(lib.root);
  let fresh = false;
  try { await fsp.access(dir); } catch { fresh = true; }
  await fsp.mkdir(dir, { recursive: true });
  if (fresh && process.platform === 'win32') execFile('attrib', ['+h', dir], { windowsHide: true }, () => {});

  const want = pickerNames(items);
  const wanted = new Set(want.map(w => w.name.toLowerCase()));
  let added = 0, removed = 0;

  // Links that no longer belong to a visible photo go first, so their names are free.
  for (const e of await fsp.readdir(dir)) {
    if (wanted.has(e.toLowerCase())) continue;
    await fsp.rm(path.join(dir, e), { force: true }).catch(() => {});
    removed++;
  }

  for (const { name, item } of want) {
    let src;
    try { src = lib.originalPath(item); } catch { continue; }
    const dest = path.join(dir, name);
    const [s, d] = await Promise.all([statOf(src), statOf(dest)]);
    if (!s || !s.isFile()) {
      // The original is gone from disk: nothing to point at.
      if (d) { await fsp.rm(dest, { force: true }).catch(() => {}); removed++; }
      continue;
    }
    if (d && sameFile(s, d)) continue; // already linked to this very file
    if (d) { await fsp.rm(dest, { force: true }).catch(() => {}); removed++; }
    try {
      await fsp.link(src, dest);
      added++;
    } catch { /* not on a filesystem with hard links, or the file went away mid-sync */ }
  }
  return { dir, added, removed, total: want.length };
}

// Takes the picker folder away (links only; the originals are untouched).
async function clearDir(root) {
  const dir = dirOf(root);
  if (process.platform === 'win32') await new Promise(r => execFile('attrib', ['-h', '-s', dir], { windowsHide: true }, () => r()));
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
}

// ---- the shell entry in the navigation pane

function reg(args) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 15000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
  });
}

const dword = (n) => '0x' + (n >>> 0).toString(16).toUpperCase();

function addValue(key, name, type, data) {
  const args = ['add', key];
  if (name) args.push('/v', name); else args.push('/ve');
  args.push('/t', type, '/d', String(data), '/f');
  return reg(args);
}

// Tells Explorer and every open window that the shell's namespace changed, so the new entry
// shows without a restart.
function notifyShell() {
  const ps = "Add-Type -Namespace Lightbox -Name Shell -MemberDefinition '[DllImport(\"shell32.dll\")] public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b);'; [Lightbox.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)";
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }, () => resolve()));
}

async function currentTarget() {
  const r = await reg(['query', `${REG.clsid}\\Instance\\InitPropertyBag`, '/v', 'TargetFolderPath']);
  if (!r.ok) return null;
  const m = /TargetFolderPath\s+REG_\w+\s+(.+?)\s*$/m.exec(r.out);
  return m ? m[1] : null;
}

// Makes sure the navigation-pane entry exists and points at this library's picker folder.
// Returns true when the registry had to be written, false when it was already right.
async function ensureShellEntry({ root, icon }) {
  if (process.platform !== 'win32') return false;
  const target = dirOf(root);
  const [cur, ns] = await Promise.all([currentTarget(), reg(['query', REG.desktop, '/ve'])]);
  if (cur && ns.ok && cur.toLowerCase() === target.toLowerCase()) return false;
  const init = `${REG.clsid}\\Instance\\InitPropertyBag`;
  await Promise.all([
    addValue(REG.clsid, '', 'REG_SZ', 'Lightbox'),
    addValue(REG.clsid, 'InfoTip', 'REG_SZ', 'Pick photos from your Lightbox library'),
    addValue(REG.clsid, 'System.IsPinnedToNameSpaceTree', 'REG_DWORD', '1'),
    addValue(REG.clsid, 'SortOrderIndex', 'REG_DWORD', dword(0x42)),
    addValue(`${REG.clsid}\\DefaultIcon`, '', 'REG_SZ', icon),
    addValue(`${REG.clsid}\\InProcServer32`, '', 'REG_EXPAND_SZ', '%SystemRoot%\\System32\\shell32.dll'),
    addValue(`${REG.clsid}\\InProcServer32`, 'ThreadingModel', 'REG_SZ', 'Both'),
    addValue(`${REG.clsid}\\Instance`, 'CLSID', 'REG_SZ', FOLDER_INSTANCE),
    addValue(init, 'Attributes', 'REG_DWORD', dword(0x11)),
    addValue(init, 'TargetFolderPath', 'REG_SZ', target),
    addValue(`${REG.clsid}\\ShellFolder`, 'Attributes', 'REG_DWORD', dword(0xF080004D)),
    addValue(`${REG.clsid}\\ShellFolder`, 'FolderValueFlags', 'REG_DWORD', dword(0x28)),
    addValue(REG.desktop, '', 'REG_SZ', 'Lightbox'),
    addValue(REG.hideNew, CLSID, 'REG_DWORD', '1'),
    addValue(REG.hideClassic, CLSID, 'REG_DWORD', '1'),
  ]);
  await notifyShell();
  return true;
}

// Removes the navigation-pane entry. Returns true when something was there to remove.
async function removeShellEntry() {
  if (process.platform !== 'win32') return false;
  const [a, b] = await Promise.all([reg(['query', REG.clsid]), reg(['query', REG.desktop])]);
  if (!a.ok && !b.ok) return false;
  await Promise.all([
    reg(['delete', REG.clsid, '/f']),
    reg(['delete', REG.desktop, '/f']),
    reg(['delete', REG.hideNew, '/v', CLSID, '/f']),
    reg(['delete', REG.hideClassic, '/v', CLSID, '/f']),
  ]);
  await notifyShell();
  return true;
}

module.exports = { CLSID, PICKER_DIR, dirOf, pickerNames, sync, clearDir, ensureShellEntry, removeShellEntry, currentTarget };
