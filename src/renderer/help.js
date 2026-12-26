// The in-app help sheet, and the shortcut list Settings shows too.

export const SHORTCUTS = [
  ['Space or Enter', 'Open the photo'],
  ['← →', 'Previous or next (on a video: 5 seconds back or forward; previous or next once it ends)'],
  ['Esc', 'Go back, or clear the selection'],
  ['.', 'Favourite'],
  ['Del', 'Delete'],
  ['R', 'Rotate (Shift+R turns the other way)'],
  ['I', 'Info'],
  ['Ctrl+L', 'Hide (or unhide in Hidden)'],
  ['Ctrl+F', 'Search and filter'],
  ['Ctrl+A', 'Select all'],
  ['Ctrl + / −', 'Bigger or smaller tiles (or Ctrl + scroll)'],
  ['Ctrl+1 / 2 / 3', 'Years, Months, All Photos'],
  ['Ctrl+I', 'Import from a folder'],
  ['Ctrl+N', 'New album'],
  ['F1', 'This help'],
];

const keys = k => k.split(/ (\/|or) /).map(p => (p === '/' || p === 'or') ? `<span class="kj">${p}</span>` : `<kbd>${p}</kbd>`).join(' ');

export function shortcutTable() {
  return `<table class="keys">${SHORTCUTS.map(([k, a]) => `<tr><td>${keys(k)}</td><td>${a}</td></tr>`).join('')}</table>`;
}

export const TOPICS = [
  ['new', 'What’s new', `
    <p><b>Screenshots go straight into Lightbox.</b> Turn on <b>Settings › Screenshots</b>, and every screenshot you take with PrtScn, Win+Shift+S or Snipping Tool moves into your library on its own. Find them under <b>Screenshots</b> in the sidebar.</p>
    <p><b>Pick from Lightbox in other apps.</b> When WhatsApp, a browser or another app asks you to choose a photo, <b>Lightbox</b> is on the left of the Open window. Click it and pick from your whole library. It uses links to your originals, so no extra disk space. Turn it off in <b>Settings › General</b>.</p>
    <p><b>Quick tips</b></p>
    <ul><li>Turn on <b>Smart search</b> in Settings, then press <kbd>Ctrl+F</kbd> and type things like “beach” or “dog”.</li>
    <li>Hold <kbd>Ctrl</kbd> and scroll to make tiles bigger or smaller.</li>
    <li>Press <kbd>.</kbd> to favourite the photo you’re on.</li>
    <li><b>Clean Up</b> finds duplicates and blurry shots you can let go.</li>
    <li>Press <kbd>F1</kbd> any time to come back here.</li></ul>`],
  ['start', 'Getting started', `
    <p>Lightbox keeps all your photos and videos in one place, sorted by date. Open the app and they’re there. No folders to dig through.</p>
    <p>Bring photos in from a card, a camera, a phone or a folder. Then scroll, search, tidy up and back up, all from here.</p>`],
  ['library', 'Your library', `
    <p>Everything lives in one library: <b>Pictures\\Lightbox Library.lightbox</b>. Windows shows it with the Lightbox icon and warns you before it’s moved or deleted.</p>
    <p>You can see where it is, and open a different one, in <b>Settings › General</b>.</p>
    <h4>One copy of everything</h4>
    <p>With <b>Keep one copy</b> on, photos imported from folders on this PC are moved into the library, not copied. So you don’t end up with the same photo twice.</p>
    <p>If a photo is already in the library, the extra copy goes to the Recycle Bin. Cards, cameras and phones are always copied, so they keep their files.</p>`],
  ['import', 'Bringing photos in', `
    <p><b>Cards, cameras and USB drives</b> show up under <b>Import</b> in the sidebar as soon as you plug them in. Click one, pick what you want, and import.</p>
    <p><b>Phones</b> (iPhone and Android) show up there too. Unlock the phone and allow access to photos if it asks.</p>
    <p><b>A folder on this PC</b>: click <b>From a folder…</b> or press <kbd>Ctrl+I</kbd>.</p>
    <p><b>Drag and drop</b>: drop photos or videos anywhere on the window.</p>
    <p><b>From Explorer</b>: right-click photos, videos or a folder and choose <b>Add to Lightbox</b>. On Windows 11 it’s under <b>Show more options</b>. <b>Send to › Lightbox</b> works too, even for a big selection. Lightbox opens if it isn’t already.</p>
    <p>Photos you already have are skipped, so it’s fine to import the same card again.</p>
    <p><b>Watched folders.</b> In Settings, pick folders like Downloads. When new photos or videos land there, Lightbox asks if you want to add them. It never adds anything on its own.</p>`],
  ['screenshots', 'Screenshots', `
    <p><b>Save screenshots to Lightbox.</b> Turn it on in <b>Settings › Screenshots</b>. Then screenshots you take with PrtScn, Win+Shift+S or Snipping Tool move straight into your library, under <b>Screenshots</b> in the sidebar. They show up there a few seconds after you take them.</p>
    <p>They leave the Windows Screenshots folder (<b>Pictures\\Screenshots</b>), so you keep one copy of everything. Screenshots you took before turning it on stay where they are.</p>`],
  ['pick', 'Picking from Lightbox', `
    <p>When an app asks you to choose a photo, like WhatsApp or a website, the Open window shows <b>Lightbox</b> on the left. Click it and every photo in your library is there to pick from.</p>
    <p>It uses links to your originals, so it takes no extra disk space and your photos aren’t copied. Photos in <b>Hidden</b> and <b>Recently Deleted</b> are not shown.</p>
    <p>Turn it off in <b>Settings › General</b>.</p>`],
  ['browse', 'Years, Months and All Photos', `
    <p>Use the buttons at the top to switch views. Newest photos are at the bottom, like on a phone.</p>
    <ul><li><b>Years</b> shows one big picture per year. Click it to jump in.</li>
    <li><b>Months</b> shows each month at a glance.</li>
    <li><b>All Photos</b> shows every photo and video.</li></ul>
    <p>Make tiles bigger or smaller with <kbd>Ctrl</kbd> + scroll, or <kbd>Ctrl +</kbd> and <kbd>Ctrl −</kbd>.</p>
    <p>The sidebar has quick spots too: Favourites, Recently Added, Videos, Screenshots and your albums.</p>`],
  ['filter', 'Filters', `
    <p>Press <kbd>Ctrl+F</kbd> or click the filter button to narrow things down.</p>
    <ul><li>Pick a quick range: Today, 7 days, This month or This year.</li>
    <li>Or set your own from and to, down to the minute.</li>
    <li>Show only photos or only videos.</li>
    <li>Type in the box to search.</li></ul>`],
  ['smart', 'Smart search', `
    <p>Type what’s in a photo, like “beach”, “dog” or “birthday cake”, and Lightbox finds it. No tags needed.</p>
    <p>It runs on this PC, using the graphics card when it can. Nothing is uploaded.</p>
    <p>It’s off to start with. Turn it on in <b>Settings › Smart search</b>. It then downloads a model of about 290 MB, once, and looks through your photos.</p>`],
  ['cleanup', 'Clean Up', `
    <p>Clean Up finds copies of the same photo, even resized or re-saved ones, and bursts of near-identical shots.</p>
    <p>For each group it suggests the best one to keep: the sharpest shot or the biggest copy. Have a look, change the pick if you like, and remove the rest.</p>
    <p>Favourites are always kept. Screenshots are only grouped when they’re real copies, since similar-looking screenshots usually hold different text.</p>
    <p>Clean Up needs Smart search to be on.</p>`],
  ['backups', 'Backups', `
    <p>A backup is a second copy on another drive, like an external drive or a pendrive. Add one in <b>Settings › Backups</b>.</p>
    <ul><li><b>Full copy</b>: every original exactly as it is, plus albums, edits and Hidden (still locked). Open it in Lightbox to get everything back.</li>
    <li><b>Small</b>: sharp JPEG photos and 1080p videos in year and month folders. Opens on any phone, TV or computer.</li>
    <li><b>Tiny</b>: much smaller, 1600 px photos and 720p videos. Good for a pendrive or for sending to family.</li></ul>
    <p>Each backup only adds what’s new, and nothing is ever deleted from it. It updates by itself whenever the drive is plugged in.</p>
    <p>Small and Tiny skip Hidden and Recently Deleted.</p>`],
  ['hidden', 'Hidden', `
    <p>Hide photos you don’t want on show with <kbd>Ctrl+L</kbd>. They move to <b>Hidden</b> and are locked with a password.</p>
    <p>Hidden items are encrypted, so nobody can open them without the password. Hidden locks itself after 5 minutes idle, when you minimise the window, and when you close Lightbox.</p>
    <p class="note">Keep the password safe. If it’s lost, there’s no way to get hidden photos back.</p>
    <p>Change the password or lock Hidden in <b>Settings › Hidden</b>.</p>`],
  ['deleted', 'Recently Deleted', `
    <p>Deleted photos go to <b>Recently Deleted</b> first and stay there for 30 days. Open it to bring something back.</p>
    <p>After 30 days they’re gone for good.</p>`],
  ['edits', 'Edits', `
    <p>Edits never touch your original file. You can always go back.</p>
    <p>You can favourite, rotate, add a title, fix the date and time, add to albums, hide and delete. Right-click a photo, or open it and use the buttons at the top.</p>
    <p>HEIC, RAW and most video formats work. Live Photos show as one item. So does a RAW next to its JPEG: the tile says RAW + JPEG, and the viewer has a switch to see the RAW. A burst shows as one tile too: open it to see every photo and pick the cover.</p>
    <p><b>Videos.</b> The round <b>5</b> buttons over a video skip 5 seconds back or forward, and so do <kbd>←</kbd> and <kbd>→</kbd>. When a video ends it stays paused; after that, <kbd>←</kbd> and <kbd>→</kbd> move to the previous or next item.</p>`],
  ['updates', 'Updates', `
    <p>Updates download by themselves. While one downloads, a small download icon shows at the bottom left of the sidebar, above <b>Tips</b>. When it’s ready the icon turns orange and says <b>Update ready</b>.</p>
    <p>Click it to see what’s new, then <b>Restart Now</b>. Lightbox saves and checks your library first. Or choose <b>Later</b>, and it installs next time you open Lightbox.</p>
    <p><b>Settings › Updates</b> shows where the update stands, and <b>Check Now</b> looks for a new one.</p>`],
  ['keys', 'Shortcuts', null],
];

// opts.modal / opts.close come from app.js. opts.back runs on Close (e.g. return to Settings).
export function openHelp({ modal, close, back, topic } = {}) {
  const m = modal(`<div class="help-side">
      <div class="st-head">Help</div>
      <nav class="help-toc">${TOPICS.map(([id, t]) => `<button data-h="${id}">${t}</button>`).join('')}</nav>
    </div>
    <div class="help-main">
      <button class="st-close" data-cancel title="Close (Esc)"><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
      <div class="help-body">${TOPICS.map(([id, t, html]) => `<section id="h-${id}"><h3>${t}</h3>${html ?? shortcutTable()}</section>`).join('')}</div>
    </div>`, true);
  const box = m.querySelector('.box');
  box.classList.add('help');
  const body = box.querySelector('.help-body');
  const toc = [...box.querySelectorAll('[data-h]')];
  const mark = id => toc.forEach(b => b.classList.toggle('on', b.dataset.h === id));
  const go = (id, smooth) => {
    const sec = box.querySelector('#h-' + id);
    if (!sec) return;
    body.scrollTo({ top: sec.offsetTop - 18, behavior: smooth ? 'smooth' : 'auto' });
    mark(id);
  };
  box.querySelector('[data-cancel]').onclick = () => (back ? back() : close());
  box.querySelector('.help-toc').onclick = e => { const b = e.target.closest('[data-h]'); if (b) go(b.dataset.h, true); };
  body.onscroll = () => {
    const y = body.scrollTop + 60;
    let cur = TOPICS[0][0];
    for (const [id] of TOPICS) if (box.querySelector('#h-' + id).offsetTop <= y) cur = id;
    if (body.scrollTop + body.clientHeight >= body.scrollHeight - 4) cur = TOPICS.at(-1)[0];
    mark(cur);
  };
  go(topic || TOPICS[0][0]);
  body.tabIndex = -1;
  body.focus();
}
