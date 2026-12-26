const { app, BrowserWindow, protocol, ipcMain, dialog, shell, nativeTheme, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { Readable } = require('stream');
const { Library, kindOf, walk, PHOTO_EXT, VIDEO_EXT } = require('./library');
const snapshots = require('./snapshots');
const updatePrep = require('./updateprep');
const updateCheck = require('./updatecheck');
const { unsafeLocation, WHY } = require('./location');
const { Vault } = require('./vault');
const { DeviceWatcher, listPhone, copyFromPhone } = require('./devices');
const { Smart } = require('./smart');
const { Backups } = require('./backup');
const { Updates } = require('./updates');
const { Watcher } = require('./watch');
const { ScreenshotInbox, resolveScreenshotsDir } = require('./screenshots');
const picker = require('./picker');

app.setAppUserModelId('app.lightbox.photos');
if (!app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'Lightbox Dev'));
// For testing next to a running copy: a separate settings folder (and so a separate instance).
if (process.env.LIGHTBOX_USERDATA) app.setPath('userData', process.env.LIGHTBOX_USERDATA);
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

protocol.registerSchemesAsPrivileged([{
  scheme: 'lb',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

const RENDERER = path.join(__dirname, 'renderer');
const configFile = () => path.join(app.getPath('userData'), 'config.json');
let config = {};
let win = null;
let lib = null;
let vault = null;
let smart = null;
let backups = null;
let watcher = null;
let busy = null; // AbortController of the running import
let quitting = false;
const devices = new DeviceWatcher();
const updates = new Updates();

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.avif': 'image/avif', '.woff2': 'font/woff2',
  // Chromium plays QuickTime files fine when they hold H.264 or HEVC, but only if told they're MP4.
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/webm',
};

// Set when config.json exists but can't be read. Then nothing is saved over it until the person
// picks a library, and a copy is kept next to it.
let configBroken = null;

function loadConfig() {
  let text = null;
  try { text = fs.readFileSync(configFile(), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') configBroken = { error: e.message }; }
  if (text !== null) {
    try {
      // Notepad and PowerShell can save with a BOM. That's still a fine file.
      const parsed = JSON.parse(text.replace(/^﻿/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a settings object');
      config = parsed;
    } catch (e) {
      const copy = configFile() + '.broken-' + Date.now();
      try { fs.copyFileSync(configFile(), copy); } catch { /* keep going */ }
      configBroken = { error: e.message, copy };
      config = {};
    }
  }
  if (!config.libraryPath) config.libraryPath = path.join(app.getPath('pictures'), 'Lightbox Library.lightbox');
  // Off until the person turns it on: it downloads about 290 MB the first time.
  if (config.smartSearch === undefined) config.smartSearch = false;
  if (!Array.isArray(config.backups)) config.backups = [];
  config.watch = Array.isArray(config.watch) ? config.watch.filter(w => w && typeof w.dir === 'string').map(w => ({ dir: w.dir, since: +w.since || Date.now() })) : [];
  // Off until the person turns it on. Screenshots then move into the library on their own.
  if (config.autoScreenshots === undefined) config.autoScreenshots = false;
  if (config.autoScreenshots && !Number.isFinite(config.screenshotsSince)) config.screenshotsSince = Date.now();
  // Lightbox in other apps' Open dialogs. On unless turned off.
  if (config.pickFromLightbox === undefined) config.pickFromLightbox = true;
}
function saveConfig() {
  if (configBroken) return;
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  const tmp = configFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, configFile());
}

// Main-process errors go to a log next to config.json instead of killing the app silently.
function logError(where, e) {
  const line = `${new Date().toISOString()} ${where}: ${e?.stack || e}
`;
  console.error(line);
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'lightbox.log'), line); } catch { /* nowhere to write */ }
}
// A plain line in the same log, for things worth a record that aren't errors.
function logNote(text) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'lightbox.log'), `${new Date().toISOString()} ${text}
`); } catch { /* nowhere to write */ }
}
process.on('uncaughtException', e => logError('uncaught', e));
process.on('unhandledRejection', e => logError('unhandled rejection', e));

const send = (ch, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(ch, ...args); };

// Why the library couldn't be opened, for the "can't find your library" screen. Null when it's fine.
let libError = null;

// Opens the library at `root`. The current one stays open until the new one has opened, so a
// failure leaves everything as it was.
// Why a library can't live at `root`, or null. Not inside a folder that an update, an uninstall
// or Windows would clear out. A library given through LIGHTBOX_LIBRARY is a developer's own
// choice, so that one is left alone.
function badPlace(root) {
  const forced = process.env.LIGHTBOX_LIBRARY && path.resolve(process.env.LIGHTBOX_LIBRARY).toLowerCase() === path.resolve(root).toLowerCase();
  if (forced) return null;
  return unsafeLocation(root, {
    install: app.isPackaged ? path.dirname(process.execPath) : null,
    settings: app.getPath('userData'),
    temp: app.getPath('temp'),
  });
}

async function openLibrary(root) {
  const bad = badPlace(root);
  if (bad) throw Object.assign(new Error(WHY[bad]), { code: 'ELOCATION', reason: bad });
  const next = new Library(root);
  await next.open();
  if (smart) { await smart.stop().catch(() => {}); smart = null; }
  if (lib) { lib.flushSync(); lib.removeAllListeners(); }
  lib = next;
  libError = null;
  backups?.setLibrary(lib);
  if (watcher) { watcher.setLibrary(lib); watcher.start(); }
  smart = new Smart(lib, path.join(app.getPath('userData'), 'models'));
  smart.on('status', st => send('smart:status', st));
  if (config.smartSearch) smart.start();
  vault = new Vault(root);
  lib.on('added', items => { send('lib:added', items); queuePickerSync(); });
  lib.on('changed', items => { send('lib:changed', items); queuePickerSync(); });
  lib.on('removed', ids => { send('lib:removed', ids); queuePickerSync(); });
  lib.on('albums', albums => send('lib:albums', albums));
  lib.on('progress', p => send('import:progress', p));
  // A copy of the index once a day, after everything else has started. It never holds anything up.
  snapshots.maybeDaily(lib);
  setupPicker();
}

// ---- lb:// protocol: the app's own pages, thumbnails, and the originals (with seeking for video)

function fileResponse(req, file, type) {
  const size = fs.statSync(file).size;
  const headers = { 'Content-Type': type || MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  if (range && size > 0) {
    let start = range[1] ? +range[1] : NaN;
    let end = range[2] ? +range[2] : size - 1;
    if (isNaN(start)) { start = Math.max(0, size - end); end = size - 1; }
    end = Math.min(end, size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
      status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
}

// Decrypted bytes of a hidden item, with ranges so hidden videos can seek too.
function vaultResponse(req, id, kind, type) {
  if (!vault?.unlocked) return notFound();
  const file = vault.fileOf(id, kind);
  const size = vault.sizeOf(id, kind);
  if (size < 0) return notFound();
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  if (range && size > 0) {
    let start = range[1] ? +range[1] : NaN;
    let end = range[2] ? +range[2] : size - 1;
    if (isNaN(start)) { start = Math.max(0, size - end); end = size - 1; }
    end = Math.min(end, size - 1);
    return new Response(Readable.toWeb(vault.decryptStream(file, start, end)), {
      status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(Readable.toWeb(vault.decryptStream(file)), { headers: { ...headers, 'Content-Length': String(size) } });
}

const notFound = () => new Response('Not found', { status: 404 });

async function handle(req) {
  const url = new URL(req.url);
  const id = decodeURIComponent(url.pathname.slice(1));
  switch (url.host) {
    case 'app': {
      const file = path.normalize(path.join(RENDERER, id || 'index.html'));
      if (!file.startsWith(RENDERER) || !fs.existsSync(file)) return notFound();
      const res = fileResponse(req, file);
      res.headers.set('Cache-Control', 'no-cache');
      return res;
    }
    case 'thumb': {
      const file = await lib.thumb(id, true);
      if (!file) return notFound();
      return new Response(await fsp.readFile(file), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000' } });
    }
    case 'media': {
      const item = lib.byId.get(id);
      if (!item) return notFound();
      const file = lib.originalPath(item);
      if (!fs.existsSync(file)) return notFound();
      return fileResponse(req, file);
    }
    case 'preview': {
      const file = await lib.preview(id);
      if (!file) return notFound();
      return new Response(await fsp.readFile(file), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    case 'vthumb': return vaultResponse(req, id, 'thumbs', 'image/jpeg');
    case 'vpreview': return vaultResponse(req, id, 'previews', 'image/jpeg');
    case 'vmedia': {
      const rec = vault?.unlocked && vault.items.find(i => i.id === id);
      if (!rec) return notFound();
      return vaultResponse(req, id, 'files', MIME[rec.ext] || 'application/octet-stream');
    }
    case 'source': {
      // Thumbnail of a file on a card, drive or phone that hasn't been imported.
      const p = url.searchParams.get('p');
      if (!sourcePaths.has(p)) return notFound();
      const buf = await lib.sourceThumb(p);
      if (!buf) return notFound();
      return new Response(buf, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' } });
    }
  }
  return notFound();
}

// ---- window

// Theme: System, Light or Dark. Glass blurs the desktop through the whole window (acrylic);
// with it off, only the sidebar gets the softer Mica tint.
function applyTheme() {
  const source = ['light', 'dark'].includes(config.theme) ? config.theme : 'system';
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  if (!win || win.isDestroyed()) return;
  const glass = config.glass !== false;
  win.setBackgroundMaterial(glass ? 'acrylic' : 'mica');
  win.setTitleBarOverlay({ color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e8e8e8' : '#1d1d1f', height: 52 });
  send('theme', themeState());
}
const themeState = () => ({ theme: config.theme || 'system', glass: config.glass !== false });
nativeTheme.on('updated', () => applyTheme());

function createWindow() {
  nativeTheme.themeSource = ['light', 'dark'].includes(config.theme) ? config.theme : 'system';
  const dark = nativeTheme.shouldUseDarkColors;
  const b = config.bounds;
  const visible = b && screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y >= a.y - 10 && b.y < a.y + a.height - 100;
  });
  win = new BrowserWindow({
    ...(visible ? b : { width: 1440, height: 920 }),
    minWidth: 760,
    minHeight: 500,
    title: 'Lightbox',
    icon: path.join(RENDERER, 'icon.png'),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: dark ? '#e8e8e8' : '#1d1d1f', height: 52 },
    backgroundMaterial: config.glass !== false ? 'acrylic' : 'mica',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (config.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.loadURL('lb://app/index.html');

  const remember = () => {
    if (!win || win.isDestroyed()) return;
    config.maximized = win.isMaximized();
    if (!config.maximized && !win.isMinimized() && !win.isFullScreen()) config.bounds = win.getBounds();
  };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('close', (e) => {
    if (busy && !quitting) {
      const r = dialog.showMessageBoxSync(win, {
        type: 'question', buttons: ['Keep Importing', 'Stop and Quit'], defaultId: 0, cancelId: 0,
        message: 'An import is still running.', detail: 'If you quit now, the rest of the files won’t be imported. Nothing that’s already in the library is lost.',
      });
      if (r === 0) return e.preventDefault();
      quitting = true;
    }
    remember();
    saveConfig();
  });
  win.on('minimize', () => { vault?.lock(); send('vault:locked'); });
  win.on('enter-full-screen', () => send('win:fullscreen', true));
  win.on('leave-full-screen', () => send('win:fullscreen', false));
  win.on('closed', () => { win = null; });

  // Links in the app never navigate the window.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
}

// ---- IPC

const sources = new Map();
// Files the renderer may ask a thumbnail of through lb://source: only what was just scanned.
const sourcePaths = new Set();

// Edits arrive from the renderer, so check their shape before they reach library.json.
const YEAR_MS = 365.25 * 86400000;
function cleanPatch(patch, keys) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  const ok = {
    fav: v => v === true || v === false || v === null,
    deleted: v => v === null || (Number.isFinite(v) && v > 0),
    title: v => v === null || (typeof v === 'string' && v.length <= 500),
    // Anything from 1826 (the first photograph) to a year from now.
    taken: v => Number.isFinite(v) && v > -4600000000000 && v < Date.now() + YEAR_MS,
    rot: v => v === null || [0, 90, 180, 270].includes(v),
  };
  for (const k of keys) if (k in patch && ok[k](patch[k])) out[k] = patch[k];
  return out;
}
const idList = (ids) => Array.isArray(ids) ? ids.filter(i => typeof i === 'string') : [];
// Files on cards and USB drives are always copied, never moved, so the camera keeps its copy.
const isRemovable = (p) => !!p && devices.devices.some(d => d.kind === 'drive' && p.toUpperCase().startsWith(d.path.toUpperCase())); // scan token -> { kind, device, files }

// ---- "Add to Lightbox" from Explorer, and drag and drop: both end up here

// Photos, videos and folders. Folders are searched for photos and videos. `move` is "Keep one
// copy", but a card or USB drive is never emptied, so one file from a drive means copy them all.
async function importExternal(paths, { label, move }) {
  if (!lib) throw new Error('The library isn’t open.');
  if (busy) throw new Error('An import is already running.');
  const files = new Set();
  // Never import the library's own files. Right-clicking a folder that holds the library (like
  // Pictures) would find them all, call them copies, and with "Keep one copy" bin the originals.
  const inLibrary = (f) => (path.resolve(f) + path.sep).toLowerCase().startsWith(path.resolve(lib.root).toLowerCase() + path.sep);
  for (const p of paths) {
    const st = await fsp.stat(p).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) { for (const f of await lib.scanSource(p)) if (!inLibrary(f.path)) files.add(f.path); }
    else if (!inLibrary(p)) files.add(p);
  }
  const list = [...files];
  if (!list.length) return { total: 0, added: 0, skipped: 0, failed: 0, ids: [] };
  busy = new AbortController();
  try { return await lib.importFiles(list, { label, move: !!move && !list.some(isRemovable), signal: busy.signal }); } finally { busy = null; backups.schedule(); }
}

// Explorer runs `Lightbox.exe --add "<path>"`, once per selected file when it starts a process
// for each. Returns the paths after the first --add that exist and are a folder or a photo or
// video. Electron adds its own switches and, in development, the app folder before --add.
function pathsFromArgv(argv, cwd = process.cwd()) {
  const at = argv.indexOf('--add');
  if (at < 0) return [];
  const out = [];
  const appDir = path.resolve(app.getAppPath()).toLowerCase();
  for (const a of argv.slice(at + 1)) {
    if (!a || a.startsWith('--') || a === '.') continue;
    const p = path.resolve(cwd, a);
    if (p.toLowerCase() === appDir) continue; // Electron's own app folder argument, in development
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory() || (st.isFile() && kindOf(p))) out.push(p);
  }
  return out;
}

// Paths from several launches arrive over a moment, so they're gathered for 700 ms and imported
// together. They also wait for an import that's running, for the library to be open, and for
// the window to have its snapshot of it, so nothing is lost on a first start or a failed open.
const pendingAdd = new Set();
let addTimer = null;
let rendererReady = false; // the window has fetched the library, so it will see what's added

function queueAdd(paths) {
  if (!paths.length) return;
  for (const p of paths) pendingAdd.add(p);
  clearTimeout(addTimer);
  addTimer = setTimeout(runPending, 700);
}

async function runPending() {
  addTimer = null;
  if (!pendingAdd.size || !lib || !rendererReady) return; // held. kickPending() tries again when ready
  if (busy) { addTimer = setTimeout(runPending, 500); return; }
  const paths = [...pendingAdd];
  pendingAdd.clear();
  try {
    send('import:done', await importExternal(paths, { label: 'Added from Explorer', move: config.moveImports !== false }));
  } catch (e) {
    logError('add from Explorer', e);
    send('import:done', { error: e.message });
  }
}

// A little after the window has the library, so items added right away aren't missed.
function kickPending() {
  if (pendingAdd.size && !addTimer) addTimer = setTimeout(runPending, 800);
}

// ---- Pick from Lightbox: the library inside other apps' Open dialogs
//
// The picker folder is a flat set of hard links inside the library (see picker.js). It is kept
// in step with the library in the background, a little after anything changes, so an import or
// a delete never waits for it. The shell entry in the navigation pane points at that folder.

let pickerTimer = null;
let pickerWork = Promise.resolve();

function queuePickerSync(delay = 500) {
  if (!lib || config.pickFromLightbox === false) return;
  clearTimeout(pickerTimer);
  pickerTimer = setTimeout(() => {
    pickerTimer = null;
    if (!lib || config.pickFromLightbox === false) return;
    const mine = lib;
    pickerWork = pickerWork
      .then(() => (lib === mine && config.pickFromLightbox !== false ? picker.sync(mine) : null))
      .catch(e => logError('picker sync', e));
  }, delay);
}

function setupPicker() {
  if (!lib) return;
  if (config.pickFromLightbox === false) { picker.removeShellEntry().catch(e => logError('picker entry', e)); return; }
  picker.ensureShellEntry({ root: lib.root, icon: path.join(RENDERER, 'icon.ico') }).catch(e => logError('picker entry', e));
  queuePickerSync(1500); // after the window has the library, so starting stays fast
}

// ---- Screenshots straight to the library
//
// While Settings › Screenshots is on, the Windows Screenshots folder is watched and any new
// screenshot moves into the library, like an import with Keep one copy. Nothing waits on it:
// if an import is already running, the screenshot waits its turn.

let shots = null;        // the ScreenshotInbox while the setting is on
let shotsGen = 0;        // bumped whenever the inbox is stopped, so a start still waiting gives up
let shotsDir = null;     // Windows' Screenshots folder, asked of the shell once
let shotsDirAsked = null;
const pendingShots = new Set();
let shotsTimer = null;

function screenshotsDir() {
  if (shotsDir) return Promise.resolve(shotsDir);
  shotsDirAsked ??= resolveScreenshotsDir(app.getPath('pictures')).then(d => { shotsDir = d; return d; });
  return shotsDirAsked;
}

// Starts (or restarts) watching the Screenshots folder.
async function startShots() {
  stopShots(false);
  const gen = shotsGen;
  if (!config.autoScreenshots) return;
  let dir;
  try {
    dir = await screenshotsDir();
    await fsp.mkdir(dir, { recursive: true });
  } catch (e) { logError('screenshots folder', e); return; }
  if (!config.autoScreenshots || gen !== shotsGen) return; // turned off while we were looking
  if (!Number.isFinite(config.screenshotsSince)) { config.screenshotsSince = Date.now(); saveConfig(); }
  shots = new ScreenshotInbox(dir, { since: config.screenshotsSince });
  shots.on('found', files => queueShots(files));
  shots.start();
}

function stopShots(clearPending = true) {
  shotsGen++;
  shots?.stop();
  shots = null;
  if (clearPending) {
    clearTimeout(shotsTimer); shotsTimer = null;
    pendingShots.clear();
  }
}

function queueShots(files) {
  if (!config.autoScreenshots) return;
  for (const f of files) pendingShots.add(f);
  clearTimeout(shotsTimer);
  shotsTimer = setTimeout(runShots, 300);
}

function kickShots() {
  if (pendingShots.size && !shotsTimer) shotsTimer = setTimeout(runShots, 600);
}

// New screenshots reach the window through lib:added like any other import; one quiet line says
// where the screenshot went. If one can't be imported it stays in the folder and is tried again
// next time Lightbox opens.
async function runShots() {
  shotsTimer = null;
  if (!pendingShots.size || !config.autoScreenshots || !lib || !rendererReady) return; // held; kicked when ready
  if (busy || lib.importing) { shotsTimer = setTimeout(runShots, 700); return; }
  const files = [...pendingShots].filter(f => fs.existsSync(f));
  pendingShots.clear();
  if (!files.length) return;
  try {
    const r = await importExternal(files, { label: 'Screenshots', move: true });
    if (r.failed) return;
    config.screenshotsSince = Date.now();
    saveConfig();
    if (r.added) send('screenshots:added', { added: r.added });
  } catch (e) { logError('screenshots import', e); }
}

// ---- after an update: is the library all there?

let checkResult = null; // what the window is told, once

// On the first run of a version. The quick part (going back to the copy from before the update if
// the index came up short) finishes before the window opens. Looking for every original runs in
// the background and the window hears about it when it's done.
async function checkAfterUpdate() {
  const version = app.getVersion();
  if (!lib || !updateCheck.isNewVersion(config, version)) return;
  const checking = lib;
  const step1 = await updateCheck.afterUpdate({ lib: checking, config, version });
  saveConfig(); // the numbers saved before the update are used up
  updateCheck.scan({ lib: checking, step1, logFile: path.join(app.getPath('userData'), 'update-check.log') })
    .then(result => {
      config.lastRunVersion = version;
      saveConfig();
      checkResult = result;
      if (rendererReady) send('library:checked', result);
    })
    .catch(e => logError('library check after update', e));
}

// ---- photos an interrupted import left in Originals

let adoptStarted = null; // the library this was already started for

// Once per opened library, a few seconds after the window has it, so starting stays fast. If an
// import is running, it waits for it to end instead of racing it. Only ever adds.
// One-time read of iPhone burst ids in a library from before bursts (see Library.backfillBurstIds).
// It waits for imports and carries on at the next start if it is stopped.
function scanBursts(mine, tries) {
  if (lib !== mine || mine.db.burstScan === 1) return;
  mine.backfillBurstIds({ pause: () => !!busy }).then((r) => {
    if (r.state === 'paused' && tries < 40 && !quitting) return setTimeout(() => scanBursts(mine, tries + 1), 30000);
    if (r.state === 'done') logNote(`burst scan: looked at ${r.checked} Apple photos, found ${r.found} with a burst id, ${r.grouped} bursts grouped`);
  }).catch((e) => logError('burst scan', e));
}

function scheduleAdopt() {
  if (!lib || adoptStarted === lib) return;
  const mine = adoptStarted = lib;
  const attempt = async (tries) => {
    if (lib !== mine) return; // another library was opened meanwhile
    if (mine.importing || busy) {
      if (tries < 120) setTimeout(() => attempt(tries + 1), 5000); // up to 10 minutes
      return;
    }
    try {
      const r = await mine.adoptUnlisted();
      if (r.busy && tries < 120) return setTimeout(() => attempt(tries + 1), 5000);
      if (r.added || r.hidden || r.duplicates) {
        logNote(`adopt at start: added ${r.added}, left ${r.hidden} hidden-photo copies and ${r.duplicates} duplicates alone`);
      }
      if (r.added) send('library:adopted', { added: r.added });
    } catch (e) { logError('adopt at start', e); }
    scanBursts(mine, 0);
  };
  setTimeout(() => attempt(0), 4000);
}

// ---- before an update installs

let preparedFor = null; // the update version the library has already been saved and checked for

function rememberForUpdate() {
  config.lastGoodVersion = app.getVersion();
  config.preUpdateCount = lib.db.items.length;
  saveConfig();
}

// Restart to Update: wait for imports and backups, save the index, copy it, check the copy.
// Throws if any of that fails, and then the update isn't installed.
updates.beforeInstall = async () => {
  if (!lib) return; // no library open, nothing to protect
  try {
    await updatePrep.prepareForUpdate({
      lib,
      version: app.getVersion(),
      isBusy: () => (busy || lib.importing) ? 'importing' : (backups?.job || backups?.queue?.length) ? 'backing up' : null,
      say: (msg) => updates.setState({ waiting: msg }), // the update sheet shows why it's holding on
    });
    rememberForUpdate();
    preparedFor = updates.ready;
  } catch (e) {
    // Our own messages are already plain. Anything else (a disk error, say) is logged in full and
    // the person gets a sentence they can act on.
    logError('before update', e);
    if (/^Lightbox /.test(e.message)) throw e;
    throw new Error('Lightbox couldn’t save a copy of your library first, so it didn’t update. Your photos are fine. Check the drive has free space.');
  } finally {
    if (updates.state.waiting) updates.setState({ waiting: null });
  }
};

function ipc() {
  ipcMain.handle('lib:get', () => {
    if (lib) { rendererReady = true; kickPending(); kickShots(); scheduleAdopt(); }
    if (!lib) return { error: libError || { message: 'The library isn’t open.' }, items: [], albums: [], devices: devices.devices };
    return { ...lib.snapshot(), devices: devices.devices, importing: lib.importing, damaged: lib.damaged || null, restored: lib.restored, rebuilt: lib.rebuilt, skipped: lib.skipped || 0, check: checkResult, configBroken };
  });
  // From the "can't open your library" screen.
  ipcMain.handle('library:retry', async () => {
    await openLibrary(process.env.LIGHTBOX_LIBRARY || config.libraryPath);
    backups.schedule();
    rendererReady = true;
    kickPending();
    kickShots();
    return lib.snapshot();
  });
  ipcMain.handle('lib:update', (_, ids, patch) => {
    const allowed = cleanPatch(patch, ['fav', 'deleted', 'title', 'taken', 'rot']);
    if (Object.keys(allowed).length) lib.update(idList(ids), allowed);
  });
  // Hidden
  const vaultState = () => vault ? { exists: vault.exists, unlocked: vault.unlocked, items: vault.unlocked ? vault.items : [] } : { exists: false, unlocked: false, items: [] };
  ipcMain.handle('vault:state', vaultState);
  ipcMain.handle('vault:setup', async (_, pw) => { await vault.setup(pw); return vaultState(); });
  ipcMain.handle('vault:unlock', async (_, pw) => {
    const ok = await vault.unlock(pw);
    if (ok && vault.recovered) {
      const r = vault.recovered;
      try { fs.appendFileSync(path.join(app.getPath('userData'), 'lightbox.log'), `${new Date().toISOString()} Hidden: list restored from ${r.from} (${r.items} items, ${r.unlisted} files not in it, ${r.noFile} listed without a file)
`); } catch { /* nowhere to write */ }
    }
    return { ok, recovered: ok ? vault.recovered : null, ...vaultState() };
  });
  ipcMain.handle('vault:lock', () => { vault.lock(); return vaultState(); });
  ipcMain.handle('vault:password', (_, oldPw, newPw) => vault.changePassword(oldPw, newPw, p => send('vault:progress', p)));
  ipcMain.handle('vault:hide', async (_, ids) => { await vault.hide(lib, ids, Library.isWebPhoto); return vaultState(); });
  ipcMain.handle('vault:unhide', async (_, ids) => { await vault.unhide(lib, ids); return vaultState(); });
  ipcMain.handle('burst:cover', (_, id) => { if (typeof id === 'string') lib.setBurstCover(id); });
  ipcMain.handle('vault:burst-cover', async (_, id) => { if (typeof id === 'string') await vault.setBurstCover(id); return vaultState(); });
  ipcMain.handle('vault:remove', async (_, ids) => { await vault.remove(lib, ids); return vaultState(); });

  // Import straight into Hidden. The files are encrypted from where they are: no plain copy is
  // made in the library. What the last import put in Hidden is kept here (not sent from the page),
  // so "remove the originals" can only ever touch files that went through this import.
  let hiddenJob = null; // { items: [{ src, id }], where }
  ipcMain.handle('vault:import', async (_, mode) => {
    if (busy) throw new Error('An import is already running.');
    if (!vault.unlocked) throw new Error('Hidden is locked.');
    hiddenJob = null;
    const exts = [...PHOTO_EXT, ...VIDEO_EXT].map(e => e.slice(1));
    const pick = await dialog.showOpenDialog(win, mode === 'folder'
      ? { title: 'Hide photos from a folder', properties: ['openDirectory'] }
      : { title: 'Hide photos and videos', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Photos and videos', extensions: exts }] });
    if (pick.canceled || !pick.filePaths.length) return null;
    const files = [];
    for (const p of pick.filePaths) {
      let st; try { st = await fsp.stat(p); } catch { continue; }
      if (st.isDirectory()) await walk(p, files); else if (kindOf(p)) files.push(p);
    }
    if (!files.length) return { total: 0 };
    const dirs = new Set(files.map(f => path.dirname(f)));
    const where = mode === 'folder' ? pick.filePaths[0] : dirs.size === 1 ? [...dirs][0] : null;
    const label = where ? path.basename(where) || where : `${dirs.size} folders`;
    busy = new AbortController();
    try {
      const r = await vault.importFiles(lib, files, {
        signal: busy.signal,
        onProgress: (p) => send('import:progress', { phase: 'hide', label, done: p.done, total: p.total }),
      });
      hiddenJob = r.items.length && !r.locked ? { items: r.items, where: where ? label : 'the folders you picked' } : null;
      try { fs.appendFileSync(path.join(app.getPath('userData'), 'lightbox.log'), `${new Date().toISOString()} Hidden import: ${r.added} added, ${r.inHidden} already hidden, ${r.inLibrary} in the library, ${r.failed} failed${r.cancelled ? ', stopped' : ''}${r.locked ? ', Hidden locked' : ''}
`); } catch { /* nowhere to write */ }
      const { items, ...summary } = r;
      return { ...summary, removable: hiddenJob ? hiddenJob.items.length : 0, where: hiddenJob?.where || label, ...vaultState() };
    } finally { busy = null; send('import:progress', null); backups.schedule(); }
  });
  // Moves the originals of the last Hidden import to the Recycle Bin. A source goes only if its
  // hidden copy decrypts and matches it byte for byte. Never deleted for good.
  ipcMain.handle('vault:import-remove', async () => {
    if (!hiddenJob) return { binned: 0, mismatch: 0, refused: 0, gone: 0 };
    if (!vault.unlocked) throw new Error('Hidden is locked. Unlock it, then try again.');
    const job = hiddenJob;
    hiddenJob = null;
    return vault.trashVerified(job.items, (f) => shell.trashItem(f));
  });
  ipcMain.handle('vault:import-keep', () => { hiddenJob = null; });
  ipcMain.handle('vault:update', async (_, ids, patch) => {
    await vault.updateItems(idList(ids), cleanPatch(patch, ['fav', 'title', 'taken', 'rot']));
    return vaultState();
  });

  // Returns the ids whose files couldn't go to the Recycle Bin. With `permanent`, those are deleted outright.
  ipcMain.handle('lib:purge', (_, ids, permanent) => lib.purge(idList(ids), { permanent: permanent === true }));
  ipcMain.handle('album:create', (_, name, ids) => lib.albumCreate(name, ids));
  ipcMain.handle('album:update', (_, id, patch) => lib.albumUpdate(id, patch));
  ipcMain.handle('album:delete', (_, id) => lib.albumDelete(id));
  ipcMain.handle('thumb:put', (_, id, b64, ar) => {
    // A video frame drawn by the renderer: a JPEG of a few hundred KB at most.
    if (typeof b64 !== 'string' || b64.length > 4 * 1024 * 1024 || !(ar > 0.05 && ar < 20)) return;
    return lib.putThumb(id, b64, ar);
  });

  ipcMain.handle('item:reveal', (_, id) => { const it = lib.byId.get(id); if (it) shell.showItemInFolder(lib.originalPath(it)); });
  // shell.openPath answers with an error message, or '' when it worked.
  ipcMain.handle('item:open', async (_, id) => { const it = lib.byId.get(id); return it ? shell.openPath(lib.originalPath(it)) : 'That item is gone.'; });
  ipcMain.handle('item:source-reveal', (_, p) => shell.showItemInFolder(p));

  ipcMain.handle('export', async (_, ids) => {
    const r = await dialog.showOpenDialog(win, { title: 'Export originals to', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return 0;
    let n = 0, failed = 0;
    // A RAW + JPEG pair exports both files, a burst all its photos. A Live Photo exports the still, as before.
    const want = [];
    for (const id of idList(ids)) { const it = lib.byId.get(id); want.push(id); if (it?.raw) want.push(it.raw); if (it?.burst) want.push(...it.burst); }
    for (const id of want) {
      const it = lib.byId.get(id);
      if (!it) continue;
      // `|| undefined`: a name with no extension slices to the end, not to nothing.
      const ext = path.extname(it.name), base = it.name.slice(0, -ext.length || undefined);
      let dest = path.join(r.filePaths[0], it.name);
      for (let k = 2; fs.existsSync(dest); k++) dest = path.join(r.filePaths[0], `${base} (${k})${ext}`);
      try {
        const src = lib.originalPath(it);
        await fsp.copyFile(src, dest);
        if ((await fsp.stat(dest)).size !== (await fsp.stat(src)).size) throw new Error('size differs');
        n++;
      } catch (e) {
        failed++;
        logError('export ' + it.name, e);
        await fsp.rm(dest, { force: true }).catch(() => {});
      }
    }
    shell.openPath(r.filePaths[0]);
    return { n, failed };
  });

  ipcMain.handle('import:pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import from folder', properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  // Lists what's on a source. Phones return file names only; their files are copied at import time.
  ipcMain.handle('import:scan', async (_, src) => {
    const token = Math.random().toString(36).slice(2);
    if (src.kind === 'phone') {
      const files = await listPhone(src.device);
      const list = files.map((f, i) => ({
        key: String(i), name: f.name, size: f.size, mtime: f.mtime, trail: f.trail, path: f.spath,
        kind: /\.(mp4|mov|m4v|3gp)$/i.test(f.name) ? 'video' : 'photo',
        known: lib.known.has(f.name.toLowerCase() + ':' + f.size),
      }));
      list.sort((a, b) => b.mtime - a.mtime);
      sources.set(token, { kind: 'phone', device: src.device, files: list });
      return { token, files: list };
    }
    const files = await lib.scanSource(src.path);
    const list = files.map(f => ({ ...f, key: f.path }));
    sourcePaths.clear();
    lib.clearSourceThumbs();
    for (const f of list) sourcePaths.add(f.path);
    sources.set(token, { kind: 'folder', files: list });
    return { token, files: list };
  });

  ipcMain.handle('import:run', async (_, token, keys, label, move) => {
    const src = sources.get(token);
    if (!src) throw new Error('That source is gone. Open it again.');
    if (busy) throw new Error('An import is already running.');
    const want = new Set(keys);
    const picked = src.files.filter(f => want.has(f.key));
    busy = new AbortController();
    const signal = busy.signal;
    let staging = null;
    try {
      if (src.kind === 'phone') {
        staging = path.join(lib.cache, 'staging', String(Date.now()));
        const staged = [];
        send('import:progress', { label, phase: 'copy', total: picked.length, done: 0, added: 0 });
        await copyFromPhone(src.device, picked, staging, p => {
          if (p.ok) staged.push(path.join(staging, p.name));
          send('import:progress', { label, phase: 'copy', total: picked.length, done: p.i, added: 0 });
        }, busy.signal);
        if (signal.aborted) return { cancelled: true };
        const res = await lib.importFiles(staged, { move: true, label, signal });
        return { ...res, failed: res.failed + (picked.length - staged.length) };
      }
      return await lib.importFiles(picked.map(f => f.path), { label, move: !!move && !isRemovable(picked[0]?.path), signal });
    } finally {
      // Copies off a phone that weren't imported (cancelled or failed) don't wait for the next launch.
      if (staging) fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      busy = null;
      backups.schedule();
      for (const f of src.files) if (want.has(f.key)) f.known = true;
    }
  });

  ipcMain.handle('import:paths', (_, paths, move) => importExternal(paths, { label: 'Dropped files', move }));

  // Watched folders: the list lives in config.watch, the Watcher only offers, and this imports what the person says yes to.
  const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const inWatched = (p) => config.watch.some(w => path.resolve(p).toLowerCase().startsWith(path.resolve(w.dir).toLowerCase() + path.sep));
  ipcMain.handle('watch:list', () => ({
    folders: config.watch.map(w => ({ ...w, ok: fs.existsSync(w.dir) })),
    downloads: app.getPath('downloads'),
  }));
  ipcMain.handle('watch:add', (_, dir) => {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('That isn’t a folder.');
    if (lib) {
      const rel = path.relative(lib.root, dir);
      if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw new Error('That folder is inside your library.');
    }
    if (config.watch.some(w => sameDir(w.dir, dir))) throw new Error('Already watching that folder.');
    watcher.add(dir);
  });
  ipcMain.handle('watch:remove', (_, dir) => { const w = typeof dir === 'string' && config.watch.find(x => sameDir(x.dir, dir)); if (w) watcher.remove(w.dir); });
  ipcMain.handle('watch:import', async (_, paths) => {
    if (busy) throw new Error('An import is already running.');
    const files = (Array.isArray(paths) ? paths : []).filter(p => typeof p === 'string' && inWatched(p));
    busy = new AbortController();
    try { return await lib.importFiles(files, { label: 'Watched folders', move: config.moveImports !== false && !isRemovable(files[0]), signal: busy.signal }); } finally { busy = null; watcher.answered(files); backups.schedule(); }
  });
  ipcMain.handle('watch:dismiss', (_, dirs) => watcher.mark((Array.isArray(dirs) ? dirs : []).filter(d => typeof d === 'string')));

  ipcMain.handle('import:cancel', () => busy?.abort());
  ipcMain.handle('import:eject', async (_, letter) => {
    // Same as "Eject" in Explorer's right-click menu.
    const { execFile } = require('child_process');
    const ps = `(New-Object -ComObject Shell.Application).Namespace(17).ParseName('${letter.replace(/[^A-Z:]/gi, '')}').InvokeVerb('Eject')`;
    await new Promise(r => execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => r()));
  });

  // Smart search and Clean Up
  ipcMain.handle('smart:status', () => smart ? smart.status() : { state: 'off' });
  ipcMain.handle('smart:search', (_, q) => smart.search(q));
  ipcMain.handle('smart:groups', () => smart.groups());
  ipcMain.handle('smart:set', async (_, on) => {
    config.smartSearch = !!on;
    saveConfig();
    if (on) { await smart.stop(true); smart.start(); } else await smart.stop();
    return smart.status();
  });
  ipcMain.handle('cleanup:keep', (_, key) => lib.cleanupKeep(key));

  // Backups
  ipcMain.handle('backup:list', () => { if (!lib) return []; backups.locate(); return backups.list(); });
  ipcMain.handle('backup:estimate', () => backups.estimate());
  ipcMain.handle('backup:pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Back up to', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return null;
    const dir = r.filePaths[0];
    return { dir, free: await backups.freeSpace(dir), sameDrive: path.parse(dir).root.toUpperCase() === path.parse(lib.root).root.toUpperCase() };
  });
  ipcMain.handle('backup:add', (_, dir, kind) => backups.add(dir, kind));
  ipcMain.handle('backup:remove', (_, id) => backups.remove(id));
  ipcMain.handle('backup:run', (_, id) => { backups.locate(); backups.start(id); });
  ipcMain.handle('backup:cancel', () => backups.cancel());
  ipcMain.handle('backup:set', (_, id, patch) => {
    const b = config.backups.find(x => x.id === id);
    if (b && 'auto' in patch) b.auto = !!patch.auto;
    saveConfig();
    backups.changed();
  });
  ipcMain.handle('backup:reveal', (_, id) => { const b = config.backups.find(x => x.id === id); if (b) shell.openPath(b.dir); });

  ipcMain.handle('library:choose', async () => {
    // The library folder is hidden and marked as a system folder (so Explorer shows it as one
    // item), so the picker has to be told to show hidden folders or it can't be picked.
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose where the library lives, or open an existing one',
      properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'],
      defaultPath: fs.existsSync(path.dirname(config.libraryPath)) && !badPlace(config.libraryPath) ? path.dirname(config.libraryPath) : app.getPath('pictures'),
    });
    if (r.canceled) return null;
    // Picking a drive or an ordinary folder makes a library inside it, not out of it.
    let dir = r.filePaths[0];
    const isLibrary = /\.lightbox$/i.test(dir) || fs.existsSync(path.join(dir, 'database', 'library.json'));
    if (!isLibrary) dir = path.join(dir, 'Lightbox Library.lightbox');
    await openLibrary(dir); // throws, and keeps the current library, if this one can't open
    config.libraryPath = dir;
    configBroken = null;
    saveConfig();
    backups.schedule();
    rendererReady = true;
    kickPending();
    kickShots();
    return lib.snapshot();
  });
  ipcMain.handle('library:reveal', () => shell.openPath(lib.root));
  ipcMain.handle('settings:get', () => ({
    libraryPath: lib?.root || config.libraryPath, moveImports: config.moveImports !== false,
    autoScreenshots: !!config.autoScreenshots, screenshotsDir: shotsDir || path.join(app.getPath('pictures'), 'Screenshots'),
    pickFromLightbox: config.pickFromLightbox !== false, version: app.getVersion(), update: updates.ready,
  }));
  ipcMain.handle('update:install', () => updates.install());
  ipcMain.handle('update:get', () => updates.state);
  ipcMain.handle('update:check', () => updates.check());
  ipcMain.handle('theme:get', () => themeState());
  ipcMain.handle('theme:set', (_, p) => {
    if (['system', 'light', 'dark'].includes(p?.theme)) config.theme = p.theme;
    if (typeof p?.glass === 'boolean') config.glass = p.glass;
    saveConfig();
    applyTheme();
    return themeState();
  });
  ipcMain.handle('settings:set', async (_, patch) => {
    if ('moveImports' in patch) config.moveImports = !!patch.moveImports;
    if ('autoScreenshots' in patch) {
      const on = !!patch.autoScreenshots;
      if (on !== !!config.autoScreenshots) {
        config.autoScreenshots = on;
        if (on) config.screenshotsSince = Date.now();
        saveConfig();
        if (on) await startShots(); else stopShots();
      }
    }
    if ('pickFromLightbox' in patch) {
      const on = !!patch.pickFromLightbox;
      if (on !== (config.pickFromLightbox !== false)) {
        config.pickFromLightbox = on;
        saveConfig();
        if (on) { setupPicker(); queuePickerSync(50); }
        else {
          clearTimeout(pickerTimer); pickerTimer = null;
          await pickerWork.catch(() => {}); // a sync already running finishes before its folder goes
          await picker.removeShellEntry().catch(e => logError('picker entry', e));
          if (lib) await picker.clearDir(lib.root).catch(() => {});
        }
      }
    }
    saveConfig();
  });
}

// Explorer's "Add to Lightbox" and "Send to" start Lightbox again with --add. This copy keeps
// running, so the files go to it.
app.on('second-instance', (_, argv, cwd) => {
  queueAdd(pathsFromArgv(argv, cwd));
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

app.whenReady().then(async () => {
  loadConfig();
  saveConfig();
  // This app needs no camera, microphone, location or notifications from the web layer.
  session.defaultSession.setPermissionRequestHandler((_, perm, cb) => cb(perm === 'fullscreen'));
  session.defaultSession.setPermissionCheckHandler((_, perm) => perm === 'fullscreen');
  backups = new Backups(config, saveConfig);
  queueAdd(pathsFromArgv(process.argv));
  // A window always opens. If the library can't, the window says why and how to fix it.
  if (configBroken) {
    libError = { kind: 'config', message: 'Lightbox couldn’t read its settings file, so it doesn’t know where your library is.', copy: configBroken.copy || null };
  } else {
    const root = process.env.LIGHTBOX_LIBRARY || config.libraryPath;
    try { await openLibrary(root); } catch (e) {
      logError('open library', e);
      // A library in a place that gets wiped. It isn't opened and it isn't moved: the window
      // explains, and the person moves it themselves.
      if (e.code === 'ELOCATION') libError = { kind: 'location', path: root, reason: e.reason, message: e.message };
      else libError = { kind: 'missing', path: root, message: e.code === 'ENOENT' || e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'ENODEV'
        ? 'Lightbox can’t reach your library. If it’s on an external drive, plug the drive in and try again.'
        : 'Lightbox couldn’t open your library: ' + e.message };
    }
  }
  await checkAfterUpdate().catch(e => logError('library check after update', e));
  watcher = new Watcher(config, saveConfig, lib);
  watcher.on('found', p => send('watch:found', p));
  if (lib) watcher.start();
  screenshotsDir().catch(() => {}); // in the background, so Settings has the folder right away
  if (config.autoScreenshots) startShots().catch(e => logError('screenshots start', e));
  backups.on('list', list => send('backup:list', list));
  backups.on('progress', p => send('backup:progress', p));
  backups.on('done', r => send('backup:done', r));
  if (lib) backups.schedule(15000);
  protocol.handle('lb', req => handle(req).catch(e => new Response(String(e.message), { status: 500 })));
  ipc();
  devices.on('change', list => { send('devices', list); watcher?.retry(); if (lib && (backups.locate() || list.length)) backups.schedule(8000); });
  devices.start();
  createWindow();
  updates.on('ready', v => send('update:ready', v));
  updates.on('state', s => send('update:state', s));
  updates.start();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (lib) lib.scanStop = true;
  devices.stop(); watcher?.stop(); stopShots(); clearTimeout(pickerTimer); busy?.abort(); backups?.cancel(); smart?.stop(); lib?.abortCopy(); lib?.flushSync();
  // electron-updater also installs a downloaded update on a normal quit, without the Restart
  // button. So the same copy is made here, in one go. If it can't be made, the update waits.
  if (updates.ready && lib && preparedFor !== updates.ready) {
    try { updatePrep.copyForUpdateSync(lib, app.getVersion()); rememberForUpdate(); preparedFor = updates.ready; } catch (e) {
      logError('library copy before update', e);
      try { updates.updater.autoInstallOnAppQuit = false; } catch { /* nothing to switch off */ }
    }
  }
});
