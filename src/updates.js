// New versions come from GitHub Releases. When one is out, it downloads in the background,
// a Windows notification says so, and it installs on the next restart (or straight away from
// the notification). Only the installed app checks, not `npm start`.
const { app, Notification } = require('electron');
const path = require('path');
const { EventEmitter } = require('events');

const CHECK_EVERY = 6 * 60 * 60 * 1000;
const ICON = path.join(__dirname, 'renderer', 'icon.png');

class Updates extends EventEmitter {
  constructor() {
    super();
    this.ready = null; // version waiting to install
    this.live = new Set(); // Electron drops click handlers on notifications that get garbage collected
  }

  start() {
    if (!app.isPackaged) return;
    const { autoUpdater } = require('electron-updater');
    this.updater = autoUpdater;
    autoUpdater.on('error', e => console.warn('update check failed:', e?.message || e));
    autoUpdater.on('update-downloaded', info => {
      if (this.ready === info.version) return;
      this.ready = info.version;
      this.emit('ready', info.version);
      this.notify(`Lightbox ${info.version} is here`, 'It installs next time you open Lightbox. Click to restart now.', () => this.install());
    });
    const check = () => autoUpdater.checkForUpdates().catch(e => console.warn('update check failed:', e?.message || e));
    // Let the library open first.
    setTimeout(check, 30_000);
    setInterval(check, CHECK_EVERY);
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

  // Silent install, then open the new version straight away. Quitting runs the usual
  // before-quit tidy-up, so the library is saved and Hidden is locked.
  // beforeInstall saves and checks the library first. If it says no, nothing is installed.
  async install() {
    if (!this.ready) return;
    try { await this.beforeInstall?.(); } catch (e) {
      this.emit('blocked', e?.message || String(e));
      return;
    }
    this.updater.quitAndInstall(true, true);
  }
}

module.exports = { Updates };
