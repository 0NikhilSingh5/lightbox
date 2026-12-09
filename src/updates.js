// New versions come from GitHub Releases. When one is out, it downloads in the background,
// a Windows notification says so, and it installs on the next restart (or straight away from
// the notification). Only the installed app checks, not `npm start`.
//
// The window hears about every step through one 'state' event:
//   { status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error', version, percent, notes, error }
//
// For trying the window without a real release: LIGHTBOX_FAKE_UPDATE=1 (dev only) plays a made-up
// update, and "would install" is all that ever happens. LIGHTBOX_FAKE_UPDATE=fail does the same,
// but the save-and-check step before installing fails, to see how the window shows that.
const { app, Notification, powerMonitor } = require('electron');
const path = require('path');
const { EventEmitter } = require('events');

const CHECK_EVERY = 60 * 60 * 1000;
const CHECK_GAP = 10 * 60 * 1000; // never check more often than this on its own
const ICON = path.join(__dirname, 'renderer', 'icon.png');

// Release notes arrive as text or HTML, as one string or a list. The window wants plain text.
function plainNotes(notes) {
  if (!notes) return '';
  const text = Array.isArray(notes) ? notes.map(n => (typeof n === 'string' ? n : n?.note || '')).join('\n\n') : String(notes);
  return text
    .replace(/<br\s*\/?>|<\/(p|div|h\d|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

class Updates extends EventEmitter {
  constructor() {
    super();
    this.ready = null; // version waiting to install
    this.state = { status: 'idle', version: null, percent: 0, notes: '', error: null, waiting: null }; // waiting: why Restart Now is holding on (an import, a backup)
    this.beforeInstall = null; // set from main.js: saves and checks the library first, and may throw
    this.lastCheck = 0;
    this.live = new Set(); // Electron drops click handlers on notifications that get garbage collected
    this.fake = !app.isPackaged && process.env.LIGHTBOX_FAKE_UPDATE ? process.env.LIGHTBOX_FAKE_UPDATE : null;
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  start() {
    if (this.fake) { setTimeout(() => this.playFake(), 3000); return; }
    if (!app.isPackaged) return;
    const { autoUpdater } = require('electron-updater');
    this.updater = autoUpdater;
    autoUpdater.on('checking-for-update', () => this.setState({ status: 'checking', error: null }));
    autoUpdater.on('update-available', info => this.setState({ status: 'available', version: info.version, percent: 0, notes: plainNotes(info.releaseNotes), error: null }));
    autoUpdater.on('update-not-available', () => this.setState({ status: 'idle', error: null }));
    autoUpdater.on('download-progress', p => this.setState({ status: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('error', e => {
      console.warn('update check failed:', e?.message || e);
      // A finished download stays ready, even if a later check goes wrong.
      if (this.ready) return;
      this.setState({ status: 'error', error: String(e?.message || e) });
    });
    autoUpdater.on('update-downloaded', info => {
      if (this.ready === info.version) return;
      this.ready = info.version;
      this.setState({ status: 'ready', version: info.version, percent: 100, notes: plainNotes(info.releaseNotes) || this.state.notes, error: null });
      this.emit('ready', info.version);
      this.notify(`Lightbox ${info.version} is here`, 'It installs next time you open Lightbox. Click to restart now.', () => this.install());
    });
    // Let the library open first. After that: every hour, when the PC wakes, and when the window
    // gets focus, but never more than once every 10 minutes.
    setTimeout(() => this.auto(), 30_000);
    setInterval(() => this.auto(), CHECK_EVERY);
    powerMonitor.on('resume', () => this.auto());
    app.on('browser-window-focus', () => this.auto());
  }

  auto() {
    if (Date.now() - this.lastCheck >= CHECK_GAP) this.check();
  }

  // "Check now". Does nothing while an update is already coming or waiting.
  async check() {
    if (this.ready || ['checking', 'downloading'].includes(this.state.status)) return;
    this.lastCheck = Date.now();
    if (this.fake) return this.playFake();
    if (!this.updater) return;
    try { await this.updater.checkForUpdates(); } catch (e) { console.warn('update check failed:', e?.message || e); }
  }

  async playFake() {
    if (this.ready || this.playing) return;
    this.playing = true;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    this.setState({ status: 'checking', error: null });
    await wait(1000);
    this.setState({ status: 'available', version: '0.9.9', percent: 0, notes: 'Test notes' });
    for (let p = 0; p <= 100; p += 10) { this.setState({ status: 'downloading', percent: p }); await wait(800); }
    this.ready = '0.9.9';
    this.setState({ status: 'ready', percent: 100 });
    this.emit('ready', this.ready);
    this.playing = false;
  }

  notify(title, body, onClick) {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: ICON });
    this.live.add(n);
    const release = () => this.live.delete(n);
    n.on('click', () => { release(); onClick?.(); });
    n.on('close', release);
    n.on('failed', release);
    n.show();
  }

  // Save and check the library first (beforeInstall may throw, and then nothing is installed),
  // then a silent install that opens the new version straight away. Quitting runs the usual
  // before-quit tidy-up, so Hidden is locked. Returns an error message, or null.
  async install() {
    if (!this.ready) return null;
    try {
      const hook = this.beforeInstall || (this.fake === 'fail' ? () => { throw new Error('Your library didn’t pass its check, so the update was not installed.'); } : null);
      await hook?.();
    } catch (e) {
      this.setState({ status: 'ready', error: e?.message || String(e) });
      return this.state.error;
    }
    this.setState({ error: null });
    if (this.fake) { console.log('would install'); return null; }
    this.updater.quitAndInstall(true, true);
    return null;
  }
}

module.exports = { Updates };
