import { icon, hydrateIcons } from './icons.js';
import { Grid, SIZES } from './grid.js';
import { Viewer } from './viewer.js';
import { openHelp, shortcutTable, TOPICS } from './help.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const errText = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WEB_PHOTO = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif']);
const WEB_VIDEO = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const DAY = 86400000;
const TRASH_DAYS = 30;
const HIDDEN_IDLE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------- state

const S = {
  items: new Map(),
  albums: [],
  devices: [],
  // Reopen where you were, but never straight into Hidden, Recently Deleted, Clean Up or an import.
  view: localStorage.view && !/^(import|hidden$|deleted$|cleanup$)/.test(localStorage.view) ? localStorage.view : 'library',
  scale: localStorage.scale || 'all',
  square: localStorage.square !== '0',
  filter: { on: false, preset: 'all', from: null, to: null, kind: 'all', q: '' },
  vault: { exists: false, unlocked: false, items: new Map() },
  imp: null,          // the open import source
  scanning: null,     // device id being read
  settings: { moveImports: true, autoScreenshots: false, pickFromLightbox: true },
  root: '',
  smart: { state: 'off' }, // smart search status from main
  sem: null,               // { q, scores: Map(id -> score) } for the current search
  cleanup: null,           // { groups, choice: Map(id -> 'keep' | 'go') }
  backups: [],
};
const smartReady = () => ['indexing', 'ready'].includes(S.smart.state);

const fmt = {
  day: (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }),
  month: (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
  short: (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
  dur: (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; },
  size: (b) => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB',
  count: (list) => {
    let p = 0, v = 0;
    for (const i of list) i.kind === 'video' ? v++ : p++;
    const n = (x, w) => `${x.toLocaleString()} ${w}${x === 1 ? '' : 's'}`;
    return [p && n(p, 'Photo'), v && n(v, 'Video')].filter(Boolean).join(', ') || 'No items';
  },
  range(a, b) {
    if (!a || !b) return '';
    const A = new Date(Math.min(a, b)), B = new Date(Math.max(a, b));
    if (A.toDateString() === B.toDateString()) return fmt.day(+A);
    if (A.getFullYear() === B.getFullYear() && A.getMonth() === B.getMonth())
      return `${A.getDate()}–${B.getDate()} ${A.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}`;
    if (A.getFullYear() === B.getFullYear())
      return `${A.toLocaleDateString(undefined, { month: 'short' })} – ${B.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}`;
    return `${A.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })} – ${B.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}`;
  },
  ago: (ms) => {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    if (h < 48) return 'yesterday';
    return fmt.day(ms);
  },
  dtLocal: (ms) => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); },
};

// ---------------------------------------------------------------- urls

const isVault = (it) => !!it?.vault;
const urls = {
  thumb: (it) => isVault(it) ? `lb://vthumb/${it.id}` : `lb://thumb/${it.id}`,
  full: (it) => {
    const web = WEB_PHOTO.has(it.ext);
    return isVault(it) ? `lb://${web ? 'vmedia' : 'vpreview'}/${it.id}` : `lb://${web ? 'media' : 'preview'}/${it.id}`;
  },
  media: (it) => WEB_VIDEO.has(it.ext) ? `lb://${isVault(it) ? 'vmedia' : 'media'}/${it.id}` : null,
  live: (it) => `lb://${isVault(it) ? 'vmedia' : 'media'}/${it.live}`,
  // The RAW half of a RAW + JPEG pair. RAW never plays in Chromium, so it is always the preview.
  raw: (it) => `lb://${isVault(it) ? 'vpreview' : 'preview'}/${it.raw}`,
};

// ---------------------------------------------------------------- lists for each view

// A part of a group (a Live Photo's clip, a RAW next to its JPEG) is not a tile of its own.
const isPart = (i) => !!(i.liveOf || i.rawOf || i.burstOf);
const isShown = (i) => !i.deleted && !isPart(i);
const byTaken = (a, b) => a.taken - b.taken;

function baseList(view = S.view) {
  const all = [...S.items.values()];
  if (view === 'library') return all.filter(isShown).sort(byTaken);
  if (view === 'favorites') return all.filter(i => isShown(i) && i.fav).sort(byTaken);
  if (view === 'videos') return all.filter(i => isShown(i) && i.kind === 'video').sort(byTaken);
  if (view === 'screenshots') return all.filter(i => isShown(i) && i.screenshot).sort(byTaken);
  if (view === 'recent') return all.filter(i => isShown(i) && i.added > Date.now() - 30 * DAY).sort((a, b) => a.added - b.added || a.taken - b.taken);
  if (view === 'deleted') return all.filter(i => i.deleted && !isPart(i)).sort((a, b) => a.deleted - b.deleted);
  if (view === 'hidden') return [...S.vault.items.values()].filter(i => !isPart(i)).sort(byTaken);
  if (view.startsWith('album:')) {
    const a = S.albums.find(x => 'album:' + x.id === view);
    return a ? a.items.map(id => S.items.get(id)).filter(i => i && isShown(i)).sort(byTaken) : [];
  }
  return [];
}

function presetRange(p) {
  const now = new Date();
  const sod = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  switch (p) {
    case 'today': return [sod, sod + DAY - 1];
    case 'yesterday': return [sod - DAY, sod - 1];
    case 'week': return [sod - 6 * DAY, sod + DAY - 1];
    case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), sod + DAY - 1];
    case 'year': return [new Date(now.getFullYear(), 0, 1).getTime(), sod + DAY - 1];
    case 'lastyear': return [new Date(now.getFullYear() - 1, 0, 1).getTime(), new Date(now.getFullYear(), 0, 1).getTime() - 1];
    default: return [null, null];
  }
}

function filterActive() {
  const f = S.filter;
  return f.on && (f.from || f.to || f.kind !== 'all' || f.q.trim());
}

// Search matches names, titles and dates as text, plus what's in the photo (smart search).
// With smart results, the best matches come first instead of date order.
function applyFilter(list) {
  if (!filterActive()) return list;
  const f = S.filter;
  const q = f.q.trim().toLowerCase();
  const sem = q && S.sem?.q === q && S.sem.scores ? S.sem.scores : null;
  const textHit = new Set();
  const out = list.filter(i => {
    if (f.from && i.taken < f.from) return false;
    if (f.to && i.taken > f.to) return false;
    if (f.kind !== 'all' && i.kind !== f.kind) return false;
    if (q) {
      const d = new Date(i.taken);
      const hay = `${i.name} ${i.title || ''} ${d.toLocaleDateString(undefined, { month: 'long', year: 'numeric', weekday: 'long' })} ${i.camera?.model || ''}`.toLowerCase();
      if (q.split(/\s+/).every(w => hay.includes(w))) textHit.add(i.id);
      else if (!sem?.has(i.id)) return false;
    }
    return true;
  });
  if (sem && sem.size) out.sort((a, b) => textHit.has(b.id) - textHit.has(a.id) || (sem.get(b.id) || 0) - (sem.get(a.id) || 0));
  return out;
}

const searching = () => filterActive() && !!S.filter.q.trim();

async function runSmart(raw) {
  const q = raw.trim().toLowerCase();
  if (!q || !smartReady()) { S.sem = null; return; }
  if (S.sem?.q === q) return;
  const token = S.sem = { q, scores: null };
  try {
    const r = await window.lb.smartSearch(q);
    if (S.sem !== token) return;
    token.scores = new Map(r || []);
    refilter(true);
  } catch { /* search still works on names and dates */ }
}

const currentList = () => applyFilter(baseList());

// ---------------------------------------------------------------- grid + viewer

const scroller = $('#scroller');
const grid = new Grid(scroller, $('#canvas'), {
  thumb: (e) => S.view.startsWith('import') ? (e.path ? 'lb://source/?p=' + encodeURIComponent(e.path) : null) : urls.thumb(e),
  classes: (e) => [
    e.known && 'known',
    e.rot && 'r' + e.rot,
  ].filter(Boolean).join(' '),
  decorate: (e) => {
    let h = '';
    if (S.view.startsWith('import')) {
      h += `<div class="ph">${esc(e.name)}</div>`;
      if (e.kind === 'video') h += `<div class="shade"></div><div class="b br">${icon('video')}</div>`;
      if (e.known) h += `<div class="check">${icon('check')}</div>`;
      return h;
    }
    const bottom = e.kind === 'video' || e.fav || S.view === 'deleted';
    if (bottom) h += '<div class="shade"></div>';
    if (e.kind === 'video') h += `<div class="b br">${e.duration ? fmt.dur(e.duration) : icon('play')}</div>`;
    if (e.fav) h += `<div class="b bl">${icon('heartFill')}</div>`;
    if (e.live) h += `<div class="b tl">${icon('live')}</div>`;
    if (e.raw) h += `<div class="b tl tag">RAW + JPEG</div>`;
    if (e.burst) h += `<div class="b tl tag">Burst · ${e.burst.length + 1}</div>`;
    if (S.view === 'deleted') {
      const left = Math.max(0, Math.ceil((e.deleted + TRASH_DAYS * DAY - Date.now()) / DAY));
      h += `<div class="b br">${left} day${left === 1 ? '' : 's'}</div>`;
    }
    return h;
  },
  thumbError: (e, el) => {
    if (!S.view.startsWith('import') && e.kind === 'video' && !isVault(e)) videoThumb(e);
    else el.insertAdjacentHTML('beforeend', `<div class="ph">${esc(e.name)}</div>`);
  },
  open: (id) => openViewer(id),
  context: (e, ids) => itemMenu(e, ids),
  selection: () => renderTools(),
  scrolled: (first, last) => {
    $('#toolbar').classList.toggle('scrolled', scroller.scrollTop > 2);
    if (S.view === 'library' && S.scale === 'all' && first && !filterActive()) $('#title').textContent = fmt.range(first.taken, last.taken);
  },
  zoomed: (idx) => { localStorage.size = idx; const z = $('#zoom'); if (z) z.value = idx; },
});
grid.sizeIdx = Math.min(SIZES.length - 1, +(localStorage.size ?? 5));

const viewer = new Viewer({
  thumbUrl: urls.thumb,
  fullUrl: urls.full,
  mediaUrl: urls.media,
  liveUrl: urls.live,
  rawUrl: urls.raw,
  burstItems: (it) => (it.burst || []).map(id => (isVault(it) ? S.vault.items : S.items).get(id)).filter(Boolean),
  makeCover: async (id) => {
    const cur = viewer.item;
    if (!cur) return;
    try {
      if (isVault(cur)) applyVault(await window.lb.vaultBurstCover(id)); else await window.lb.burstCover(id);
    } catch (e) { return toast('Couldn’t change the cover: ' + errText(e)); }
    // The cover is a different item now, so the list under the viewer changes.
    const next = (isVault(cur) ? S.vault.items : S.items).get(id);
    if (next) viewer.replaceList(viewer.list.map(x => x.id === cur.id ? next : x), id);
  },
  revealTile: (id) => {
    if (S.view === 'cleanup') return $(`.cl-tile[data-id="${id}"]`)?.getBoundingClientRect() || null;
    if (!grid.index.has(id)) return null;
    grid.scrollToId(id, 'ifneeded');
    return grid.rectOf(id);
  },
  moved: (id) => grid.select([id], id),
  closed: () => scroller.focus(),
  fav: (it) => toggleFav([it.id]),
  del: (it) => removeItems([it.id]),
  rotate: (it, deg) => rotate([it.id], deg),
  more: (e, it) => itemMenu(e, [it.id], true),
  panel: (it, el) => infoPanel(it, el),
  openExternal: (it) => openDefault(it.id),
  learnSize: (it, w, h) => { it.w = w; it.h = h; },
});

function openViewer(id) {
  if (S.view.startsWith('import')) return;
  const list = grid.list;
  const i = grid.index.get(id);
  if (i === undefined) return;
  viewer.open(list, i, grid.rectOf(id));
}

// ---------------------------------------------------------------- render

let renderQueued = false;
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render({ scroll: 'keep', keepSel: true }); });
}

function setView(view, opts = {}) {
  const change = () => {
    if (view !== S.view) { S.view = view; grid.lead = null; }
    if (!view.startsWith('import') && view !== 'hidden') localStorage.view = view;
    if (opts.scale) { S.scale = opts.scale; localStorage.scale = opts.scale; }
    render({ scroll: opts.scroll || (view === 'library' && S.scale === 'all' ? 'bottom' : view.startsWith('import') ? 'top' : 'bottom') });
    if (opts.after) opts.after();
  };
  if (document.startViewTransition && !opts.instant) document.startViewTransition(change);
  else change();
}

function render({ scroll = 'keep', keepSel = false } = {}) {
  if (S.libError) return; // the "can't find your library" screen stays until it's fixed
  for (const a of $$('#nav .nav[data-view], #devices .nav, #albums .nav')) a.classList.toggle('on', a.dataset.view === S.view);
  $('#hidden-state').innerHTML = S.vault.exists ? icon(S.vault.unlocked ? 'unlock' : 'lock') : '';
  $('#hidden-state').style.opacity = .55;
  const isLib = S.view === 'library';
  $('#scale').parentElement.hidden = !isLib;
  for (const b of $$('#scale button')) b.classList.toggle('on', b.dataset.scale === S.scale);
  $('#canvas').classList.toggle('fit', !S.square && !S.view.startsWith('import'));
  const showFilter = S.filter.on && !S.view.startsWith('import') && S.view !== 'cleanup' && !(S.view === 'hidden' && !S.vault.unlocked);
  $('#filterbar').hidden = !showFilter;
  if (showFilter) renderFilterBar();
  grid.top = showFilter ? 96 : 52;
  $('#cards').classList.toggle('with-filter', showFilter);
  $('#banner').hidden = true;

  if (S.view.startsWith('import')) return renderImport(scroll);
  if (S.view === 'hidden' && !S.vault.unlocked) return renderLock();
  if (S.view === 'cleanup') return renderCleanup();

  const list = currentList();
  const cards = isLib && S.scale !== 'all' && !searching();
  $('#cards').hidden = !cards;
  $('#canvas').hidden = cards;
  grid.active = !cards;
  if (cards) {
    grid.setList([], {});
    renderCards(list, S.scale);
    if (scroll === 'bottom' || scroll === 'top') scroller.scrollTop = scroll === 'top' ? 0 : scroller.scrollHeight;
  } else {
    $('#cards').innerHTML = '';
    grid.setList(list, { scroll, keepSel });
  }
  renderTitle(list);
  renderTools();
  renderEmpty(list);
  if (S.view === 'deleted' && list.length) banner(`Items are deleted for good after ${TRASH_DAYS} days. Originals then go to the Recycle Bin.`);
  if (viewer.isOpen && !S.view.startsWith('import')) viewer.replaceList(grid.list);
}

function banner(text) {
  const b = $('#banner');
  b.textContent = text;
  b.classList.toggle('low', !$('#filterbar').hidden);
  b.hidden = false;
}

function viewName(view = S.view) {
  if (view.startsWith('album:')) return S.albums.find(a => 'album:' + a.id === view)?.name || 'Album';
  if (view.startsWith('import')) return S.imp?.src.name || 'Import';
  return { cleanup: 'Clean Up', library: 'Library', favorites: 'Favourites', recent: 'Recently Added', videos: 'Videos', screenshots: 'Screenshots', deleted: 'Recently Deleted', hidden: 'Hidden' }[view];
}

function renderTitle(list) {
  const t = $('#title'), s = $('#subtitle');
  if (S.view === 'library' && S.scale === 'all' && list.length && !filterActive()) {
    const f = grid.firstVisible(), l = grid.lastVisible();
    t.textContent = f ? fmt.range(f.taken, l.taken) : 'Library';
  } else if (S.view === 'library' && S.scale !== 'all' && !searching()) {
    t.textContent = S.scale === 'years' ? 'Years' : 'Months';
  } else t.textContent = viewName();
  const best = searching() && S.sem?.scores?.size;
  s.textContent = fmt.count(list) + (best ? ' · best matches first' : filterActive() ? ' · filtered' : '');
}

function renderEmpty(list) {
  const e = $('#empty');
  if (list.length) { e.hidden = true; return; }
  e.hidden = false;
  let h;
  if (filterActive()) {
    const q = S.filter.q.trim();
    const why = q ? (smartReady() ? `Nothing looks like “${esc(q)}” here.` : `No names or dates match “${esc(q)}”.`) : 'No photos or videos in this date and time range.';
    const offer = q && S.smart.state === 'off' ? '<p>Turn on smart search to find photos by what’s in them, like “beach” or “dog”. It downloads about 290 MB, once.</p>' : '';
    h = `<div class="e">${icon(q ? 'search' : 'filter')}<h2>Nothing matches</h2><p>${why}</p>${offer}<div class="row"><button class="btn" data-a="clear-filter">Clear filter</button>${offer ? '<button class="btn primary" data-a="smart-on">Turn On Smart Search</button>' : ''}</div></div>`;
  } else if (S.view === 'library') {
    const dev = S.devices[0];
    h = `<div class="e"><img src="icon.svg" alt=""><h2>Your library is empty</h2>
      <p>Bring in photos and videos from a folder, a camera card or your phone. Lightbox keeps one tidy copy of each, sorted by date.</p>
      <div class="row">${dev ? `<button class="btn primary" data-a="device">Import from ${esc(dev.name)}</button>` : ''}
      <button class="btn ${dev ? '' : 'primary'}" data-a="import-folder">Import from a folder…</button></div>
      <p style="margin-top:16px;font-size:12px">You can also drop files anywhere on this window.</p></div>`;
  } else {
    const msg = {
      favorites: ['heart', 'No favourites yet', 'Press . (full stop) or click the heart on a photo to add it here.'],
      recent: ['clock', 'Nothing added lately', 'Photos and videos you import in the last 30 days show up here.'],
      videos: ['video', 'No videos', 'Videos you import show up here.'],
      screenshots: ['screenshot', 'No screenshots', 'Screenshots you import show up here.'],
      deleted: ['trash', 'Nothing in Recently Deleted', 'Deleted items wait here for 30 days so you can get them back.'],
      hidden: ['lock', 'Nothing hidden', 'Right-click a photo and choose Hide, or press Ctrl+L. Or use Import to hide photos from a folder without adding them to the library. Hidden photos are encrypted and only open with your password.'],
    }[S.view] || ['album', 'This album is empty', 'Right-click photos and choose Add to Album.'];
    h = `<div class="e">${icon(msg[0])}<h2>${msg[1]}</h2><p>${msg[2]}</p></div>`;
  }
  e.innerHTML = h;
}

// ---------------------------------------------------------------- years & months

function keyPhoto(items) {
  return items.find(i => i.fav && i.kind === 'photo') || items.filter(i => i.kind === 'photo')[Math.floor(items.length / 2)] || items[Math.floor(items.length / 2)];
}

function renderCards(list, scale) {
  const c = $('#cards');
  c.className = scale;
  c.classList.toggle('with-filter', !$('#filterbar').hidden);
  const groups = new Map();
  for (const it of list) {
    const d = new Date(it.taken);
    const k = scale === 'years' ? String(d.getFullYear()) : `${d.getFullYear()}-${d.getMonth()}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  let h = '';
  for (const [k, items] of groups) {
    const key = keyPhoto(items);
    let imgs;
    if (scale === 'months' && items.length >= 3) {
      const others = items.filter(i => i !== key && i.kind === 'photo');
      const pick = [key, others[Math.floor(others.length / 3)] || items[0], others[Math.floor(others.length * 2 / 3)] || items[items.length - 1]];
      imgs = `<div class="mosaic m3">${pick.map(i => `<img loading="lazy" decoding="async" data-id="${i.id}" src="${urls.thumb(i)}">`).join('')}</div>`;
    } else imgs = `<div class="mosaic"><img loading="lazy" decoding="async" data-id="${key.id}" src="${urls.thumb(key)}"></div>`;
    const label = scale === 'years' ? k : fmt.month(items[0].taken);
    const first = fmt.short(items[0].taken), last = fmt.short(items[items.length - 1].taken);
    const sub = scale === 'years' ? fmt.count(items) : `${first === last ? first : first + ' – ' + last} · ${fmt.count(items)}`;
    h += `<div class="card" data-k="${k}" data-first="${items[0].id}" data-key="${key.id}">${imgs}<div class="label"><b>${esc(label)}</b><span>${esc(sub)}</span></div></div>`;
  }
  c.innerHTML = h;
  for (const img of $$('img', c)) img.onload = () => img.classList.add('ok');
}

$('#cards').addEventListener('click', e => {
  const card = e.target.closest('.card');
  if (!card) return;
  const img = card.querySelector('img');
  if (img) img.style.viewTransitionName = 'hero';
  if (S.scale === 'years') {
    const year = card.dataset.k;
    setView('library', { scale: 'months', scroll: 'keep', after: () => {
      const target = $(`.card[data-k^="${year}-"]`);
      if (target) scroller.scrollTop = target.offsetTop - 66;
    } });
  } else {
    const keyId = card.dataset.key, first = card.dataset.first;
    setView('library', { scale: 'all', scroll: 'keep', after: () => {
      grid.scrollToId(first, 'top');
      grid.select([keyId], keyId);
      const t = grid.elOf(keyId);
      if (t) { t.style.viewTransitionName = 'hero'; setTimeout(() => (t.style.viewTransitionName = ''), 600); }
    } });
  }
});

// ---------------------------------------------------------------- toolbar

function renderTools() {
  const t = $('#tools');
  const n = grid.sel.size;
  let h = '';
  const zoom = `<div class="zoom"><button class="icon-btn" data-a="zoom-out" title="Smaller (Ctrl −)">${icon('minus')}</button>
    <input id="zoom" type="range" min="0" max="${SIZES.length - 1}" step="1" value="${grid.sizeIdx}">
    <button class="icon-btn" data-a="zoom-in" title="Larger (Ctrl +)">${icon('plus')}</button></div>`;
  const filterBtn = `<button class="icon-btn" data-a="search" title="Search (Ctrl+F)">${icon('search')}</button><button class="icon-btn ${S.filter.on ? 'on' : ''}" data-a="filter" title="Filter by date and time">${icon('calendar')}${filterActive() ? '<span class="dot"></span>' : ''}</button>`;

  if (S.view.startsWith('import')) {
    const imp = S.imp;
    if (!imp || imp.loading) { t.innerHTML = ''; return; }
    const fresh = imp.files.filter(f => !f.known).length;
    const known = imp.files.length - fresh;
    if (imp.src.kind === 'folder') {
      h += `<button class="btn ${S.settings.moveImports ? 'primary' : ''}" style="${S.settings.moveImports ? 'background:transparent;color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)' : ''}" data-a="toggle-move" title="Move: files leave the folder, so there's only one copy. Copy: the folder keeps its files too.">${S.settings.moveImports ? 'Move (one copy)' : 'Copy'}</button>`;
    }
    if (known) h += `<button class="btn" data-a="toggle-known">${imp.hideKnown ? `Show imported (${known})` : 'Hide imported'}</button>`;
    if (imp.src.kind === 'drive') h += `<button class="icon-btn" data-a="eject" title="Eject">${icon('eject')}</button>`;
    h += `<span class="tb-sep"></span>`;
    h += `<button class="btn" data-a="import-sel" ${n ? '' : 'disabled'}>Import ${n ? n.toLocaleString() + ' ' : ''}Selected</button>`;
    h += `<button class="btn primary" data-a="import-new" ${fresh && !S.progress ? '' : 'disabled'}>Import All New (${fresh.toLocaleString()})</button>`;
    t.innerHTML = h;
    return;
  }
  if (S.view === 'hidden' && !S.vault.unlocked) { t.innerHTML = ''; return; }
  if (S.view === 'cleanup') {
    const n = cleanupGroups().reduce((k, g) => k + goesOf(g).length, 0);
    t.innerHTML = n ? `<button class="btn primary" data-a="cleanup-all">Clean Up All (${n.toLocaleString()})</button>` : '';
    return;
  }
  const cards = S.view === 'library' && S.scale !== 'all' && !searching();

  if (n && !cards) {
    h += `<span class="sel-count">${n.toLocaleString()} selected</span>`;
    if (S.view === 'deleted') {
      h += `<button class="btn" data-a="recover">Recover</button><button class="btn danger" data-a="purge">Delete</button>`;
    } else if (S.view === 'hidden') {
      h += `<button class="btn" data-a="unhide">Unhide</button><button class="icon-btn" data-a="fav" title="Favourite (.)">${icon('heart')}</button><button class="btn danger" data-a="vault-remove">Delete</button>`;
    } else {
      h += `<button class="icon-btn" data-a="fav" title="Favourite (.)">${icon('heart')}</button>
        <button class="icon-btn" data-a="add-album" title="Add to album">${icon('album')}</button>
        <button class="icon-btn" data-a="hide" title="Hide (Ctrl+L)">${icon('eyeOff')}</button>
        <button class="icon-btn" data-a="delete" title="Delete (Del)">${icon('trash')}</button>`;
    }
    h += `<span class="tb-sep"></span>`;
  }
  if (S.view === 'deleted' && !n && grid.list.length) h += `<button class="btn" data-a="recover-all">Recover All</button><button class="btn danger" data-a="purge-all">Delete All</button><span class="tb-sep"></span>`;
  if (S.view === 'hidden') h += `<button class="btn" data-a="hidden-import" title="Encrypt photos from this PC straight into Hidden" ${S.progress ? 'disabled' : ''}>Import</button><button class="icon-btn" data-a="lock" title="Lock Hidden">${icon('lock')}</button>`;
  h += filterBtn;
  if (!cards) {
    h += `<button class="icon-btn" data-a="square" title="${S.square ? 'Show whole photos' : 'Square tiles'}">${icon(S.square ? 'aspect' : 'square')}</button>`;
    h += zoom;
  }
  t.innerHTML = h;
  const z = $('#zoom');
  if (z) z.oninput = () => grid.setSize(+z.value, undefined, false);
}

$('#toolbar').addEventListener('click', e => {
  const b = e.target.closest('[data-a], [data-scale]');
  if (!b) return;
  if (b.dataset.scale) return setView('library', { scale: b.dataset.scale, scroll: b.dataset.scale === 'all' ? 'bottom' : 'bottom' });
  action(b.dataset.a, e);
});
$('#empty').addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b) action(b.dataset.a, e); });

// ---------------------------------------------------------------- date & time filter

function renderFilterBar() {
  const f = S.filter;
  const chips = [['all', 'Any time'], ['today', 'Today'], ['week', '7 days'], ['month', 'This month'], ['year', 'This year']];
  const kinds = [['all', 'All'], ['photo', 'Photos'], ['video', 'Videos']];
  const bar = $('#filterbar');
  const count = filterActive() ? `${currentList().length.toLocaleString()} of ${baseList().length.toLocaleString()}` : '';
  bar.innerHTML = `
    <input type="search" id="f-q" placeholder="${smartReady() ? 'Search: beach, dog, birthday cake…' : 'Search names and dates…'}" value="${esc(f.q)}">
    ${chips.map(([k, l]) => `<button class="chip ${f.preset === k ? 'on' : ''}" data-p="${k}">${l}</button>`).join('')}
    <label>From <input type="datetime-local" id="f-from" value="${f.from ? fmt.dtLocal(f.from) : ''}"></label>
    <label>To <input type="datetime-local" id="f-to" value="${f.to ? fmt.dtLocal(f.to) : ''}"></label>
    <span class="tb-sep"></span>
    ${kinds.map(([k, l]) => `<button class="chip ${f.kind === k ? 'on' : ''}" data-k="${k}">${l}</button>`).join('')}
    <span class="f-count">${count}</span>
    <button class="chip" data-clear>Clear</button>`;
  bar.onclick = (e) => {
    const p = e.target.closest('[data-p]'), k = e.target.closest('[data-k]');
    if (p) { f.preset = p.dataset.p; [f.from, f.to] = presetRange(f.preset); refilter(); }
    else if (k) { f.kind = k.dataset.k; refilter(); }
    else if (e.target.closest('[data-clear]')) { Object.assign(f, { preset: 'all', from: null, to: null, kind: 'all', q: '' }); S.sem = null; refilter(); }
  };
  $('#f-from').onchange = (e) => { f.from = e.target.value ? new Date(e.target.value).getTime() : null; f.preset = 'custom'; refilter(); };
  $('#f-to').onchange = (e) => { f.to = e.target.value ? new Date(e.target.value).getTime() + 59999 : null; f.preset = 'custom'; refilter(); };
  let qt;
  $('#f-q').oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { f.q = e.target.value; runSmart(f.q); refilter(true); }, 220); };
}

function refilter(keepFocus) {
  const focused = document.activeElement?.id;
  const pos = document.activeElement?.selectionStart;
  // Search results are best first, so start at the top. Everything else is newest at the bottom.
  render({ scroll: searching() ? 'top' : 'bottom' });
  if (keepFocus && focused) { const el = document.getElementById(focused); el?.focus(); try { el.setSelectionRange(pos, pos); } catch { } }
}

// ---------------------------------------------------------------- actions

function selected() { return [...grid.sel]; }
function itemsOf(ids) { return ids.map(id => S.items.get(id) || S.vault.items.get(id)).filter(Boolean); }

async function edit(ids, patch) {
  const vaultIds = ids.filter(id => S.vault.items.has(id));
  const libIds = ids.filter(id => S.items.has(id));
  if (libIds.length) await window.lb.update(libIds, patch);
  if (vaultIds.length) applyVault(await window.lb.vaultUpdate(vaultIds, patch));
}

function toggleFav(ids) {
  const items = itemsOf(ids);
  const on = items.some(i => !i.fav);
  edit(ids, { fav: on });
  if (ids.length > 1) toast(on ? `Added ${ids.length} to Favourites` : `Removed ${ids.length} from Favourites`);
}

async function rotate(ids, deg) {
  const r = await Promise.allSettled(itemsOf(ids).map(it => edit([it.id], { rot: (((it.rot || 0) + deg) % 360 + 360) % 360 || null })));
  if (r.some(x => x.status === 'rejected')) toast('Couldn’t rotate some of these. Try again.');
}

async function openDefault(id) {
  const err = await window.lb.openExternal(id).catch(e => errText(e));
  if (err) toast('Couldn’t open it: ' + err, null, null, 7000);
}

async function exportItems(ids) {
  const r = await window.lb.exportItems(ids).catch(e => ({ n: 0, failed: ids.length, error: errText(e) }));
  if (!r || (!r.n && !r.failed)) return;
  const parts = [];
  if (r.n) parts.push(`Exported ${r.n} original${r.n === 1 ? '' : 's'}`);
  if (r.failed) parts.push(`${r.failed} couldn’t be copied`);
  toast(parts.join(' · '), null, null, r.failed ? 8000 : 4500);
}

// A short, quiet "tik" when something is deleted. Made on the fly, so there is no sound file.
let audio = null;
function tick() {
  if (localStorage.sounds === '0') return;
  try {
    audio ||= new AudioContext();
    const t = audio.currentTime;
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(1900, t);
    o.frequency.exponentialRampToValueAtTime(900, t + 0.04);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
    o.connect(g).connect(audio.destination);
    o.start(t);
    o.stop(t + 0.07);
  } catch { /* no sound device: stay quiet */ }
}

async function removeItems(ids) {
  if (S.view === 'hidden') return vaultRemove(ids);
  if (S.view === 'deleted') return purge(ids);
  await window.lb.update(ids, { deleted: Date.now() });
  tick();
  toast(`Moved ${ids.length === 1 ? '1 item' : ids.length + ' items'} to Recently Deleted`, 'Undo', () => window.lb.update(ids, { deleted: null }));
}

async function purge(ids) {
  const ok = await confirmBox(`Delete ${ids.length === 1 ? 'this item' : ids.length + ' items'} for good?`,
    'They leave your library. The original files go to the Windows Recycle Bin.', 'Delete');
  if (!ok) return;
  const r = await window.lb.purge(ids);
  if ((r?.failed?.length || 0) < ids.length) tick();
  if (!r?.failed?.length) return;
  const n = r.failed.length;
  const again = await confirmBox(`Couldn’t move ${n === 1 ? 'this file' : n + ' files'} to the Recycle Bin`,
    'This happens with very big files, files on a network or USB drive, or when the Recycle Bin is turned off. You can delete them permanently instead. That can’t be undone.', 'Delete Permanently');
  if (!again) return;
  const r2 = await window.lb.purge(r.failed, true);
  if (r2?.failed?.length) toast(`Couldn’t delete ${r2.failed.length} file${r2.failed.length === 1 ? '' : 's'}. They may be open in another app.`, null, null, 8000);
}

async function vaultRemove(ids) {
  const ok = await confirmBox(`Delete ${ids.length === 1 ? 'this hidden item' : ids.length + ' hidden items'}?`,
    'Hidden items are encrypted, so they can’t go to the Recycle Bin. This can’t be undone.', 'Delete');
  if (ok) { applyVault(await window.lb.vaultRemove(ids)); tick(); }
}

async function hide(ids) {
  if (!ids.length) return;
  if (!(await ensureUnlocked('hide'))) return;
  const t = toast(`Hiding ${ids.length === 1 ? '1 item' : ids.length + ' items'}…`, null, null, 0);
  try {
    applyVault(await window.lb.vaultHide(ids));
    t.done(`Hid ${ids.length === 1 ? '1 item' : ids.length + ' items'}. Find ${ids.length === 1 ? 'it' : 'them'} in Hidden.`);
  } catch (e) { t.done('Couldn’t hide: ' + errText(e)); }
}

async function unhide(ids) {
  applyVault(await window.lb.vaultUnhide(ids));
  toast(`Moved ${ids.length === 1 ? '1 item' : ids.length + ' items'} back to the Library`);
}

async function adjustDate(ids) {
  const items = itemsOf(ids);
  if (!items.length) return;
  const first = items.reduce((a, b) => a.taken < b.taken ? a : b);
  const v = await formBox(ids.length === 1 ? 'Adjust date and time' : `Adjust date and time of ${ids.length} items`,
    ids.length === 1 ? 'Changes when this was taken. The original file isn’t touched.' : 'The earliest one moves to this time. The rest shift by the same amount, so their order stays.',
    `<input type="datetime-local" step="1" id="m-dt" value="${fmt.dtLocal(first.taken)}">`, 'Adjust', () => $('#m-dt').value);
  if (!v) return;
  const delta = new Date(v).getTime() - first.taken;
  for (const it of items) await edit([it.id], { taken: it.taken + delta });
  queueRender();
}

async function rename(ids) {
  const it = itemsOf(ids)[0];
  if (!it) return;
  const v = await formBox('Rename', 'Gives this a title in Lightbox. The file keeps its name.',
    `<input type="text" id="m-t" value="${esc(it.title || '')}" placeholder="${esc(it.name)}">`, 'Save', () => $('#m-t').value);
  if (v === null) return;
  edit(ids, { title: v.trim() || null });
}

async function action(a, e) {
  const sel = selected();
  switch (a) {
    case 'zoom-in': return grid.zoom(1);
    case 'zoom-out': return grid.zoom(-1);
    case 'square': {
      S.square = !S.square; localStorage.square = S.square ? '1' : '0';
      // Each photo grows from its square crop to the whole picture, or back, instead of jumping.
      const cv = $('#canvas');
      cv.classList.add('morph');
      clearTimeout(cv.morphT); cv.morphT = setTimeout(() => cv.classList.remove('morph'), 450);
      return render({ scroll: 'keep', keepSel: true });
    }
    case 'filter': S.filter.on = !S.filter.on; if (!S.filter.on) { Object.assign(S.filter, { preset: 'all', from: null, to: null, kind: 'all', q: '' }); S.sem = null; } render({ scroll: 'keep', keepSel: true }); if (S.filter.on) $('#f-q')?.focus(); return;
    case 'clear-filter': Object.assign(S.filter, { preset: 'all', from: null, to: null, kind: 'all', q: '' }); S.sem = null; return render({ scroll: 'bottom' });
    case 'search': if (!S.filter.on) return action('filter'); $('#f-q')?.focus(); $('#f-q')?.select(); return;
    case 'cleanup-all': return cleanupAll();
    case 'smart-on': S.smart = await window.lb.smartSet(true); return render();
    case 'fav': return toggleFav(sel);
    case 'delete': return removeItems(sel);
    case 'hide': return hide(sel);
    case 'unhide': return unhide(sel);
    case 'vault-remove': return vaultRemove(sel);
    case 'recover': return window.lb.update(sel, { deleted: null });
    case 'recover-all': return window.lb.update(grid.list.map(i => i.id), { deleted: null });
    case 'purge': return purge(sel);
    case 'purge-all': return purge(grid.list.map(i => i.id));
    case 'add-album': return albumMenu(e, sel);
    case 'lock': applyVault(await window.lb.vaultLock()); return render();
    case 'hidden-import': {
      const r = e.target.closest('[data-a]').getBoundingClientRect();
      return showMenu(e, [
        { icon: 'plus', label: 'Photos and videos…', run: () => hiddenImport('files') },
        { icon: 'folder', label: 'A folder…', run: () => hiddenImport('folder') },
      ], { x: r.left, y: r.bottom + 4 });
    }
    case 'import-folder': return importFolder();
    case 'device': return openDevice(S.devices[0]);
    case 'import-sel': return runImport(sel);
    case 'import-new': return runImport(S.imp.files.filter(f => !f.known).map(f => f.key));
    case 'toggle-known': S.imp.hideKnown = !S.imp.hideKnown; return renderImport('keep');
    case 'toggle-move':
      S.settings.moveImports = !S.settings.moveImports;
      window.lb.setSettings({ moveImports: S.settings.moveImports });
      toast(S.settings.moveImports ? 'Files will be moved into the library, so you keep one copy.' : 'Files will be copied. The folder keeps its own copy.');
      return renderTools();
    case 'eject': await window.lb.eject(S.imp.src.letter); toast(`Ejected ${S.imp.src.name}`); return setView('library');
  }
}

// ---------------------------------------------------------------- context menus

function itemMenu(e, ids, fromViewer = false) {
  if (S.view.startsWith('import')) {
    const f = S.imp.files.find(x => x.key === ids[0]);
    return showMenu(e, [
      { label: `Import ${ids.length === 1 ? 'This' : ids.length + ' Items'}`, icon: 'download', run: () => runImport(ids) },
      f?.path && !f.path.startsWith('::') && ids.length === 1 && { label: 'Show in File Explorer', icon: 'folderOpen', run: () => window.lb.revealSource(f.path) },
    ]);
  }
  const items = itemsOf(ids);
  const one = items.length === 1 ? items[0] : null;
  const allFav = items.every(i => i.fav);
  const n = ids.length;
  const plural = n === 1 ? '' : ` ${n} Items`;
  if (S.view === 'deleted') {
    return showMenu(e, [
      { label: 'Recover' + plural, icon: 'restore', run: () => window.lb.update(ids, { deleted: null }) },
      '-',
      { label: 'Delete' + plural + ' Now', icon: 'trash', danger: true, run: () => purge(ids) },
    ]);
  }
  const common = [
    !fromViewer && one && { label: 'Open', icon: 'eye', key: 'Space', run: () => openViewer(one.id) },
    { label: allFav ? 'Unfavourite' : 'Favourite', icon: allFav ? 'heartFill' : 'heart', key: '.', run: () => toggleFav(ids) },
    one && { label: 'Rename…', icon: 'edit', run: () => rename(ids) },
    { label: 'Adjust Date and Time…', icon: 'calendar', run: () => adjustDate(ids) },
    { label: 'Rotate Left', icon: 'rotate', key: 'R', run: () => rotate(ids, -90) },
    one && { label: 'Get Info', icon: 'info', key: 'I', run: () => { if (!viewer.isOpen) openViewer(one.id); viewer.togglePanel(true); } },
  ];
  if (S.view === 'hidden') {
    return showMenu(e, [...common, '-',
      { label: 'Unhide' + plural, icon: 'eye', run: () => unhide(ids) },
      '-',
      { label: 'Delete' + plural, icon: 'trash', danger: true, run: () => vaultRemove(ids) }]);
  }
  const album = S.view.startsWith('album:') ? S.albums.find(a => 'album:' + a.id === S.view) : null;
  showMenu(e, [...common, '-',
    { label: 'Add to Album', icon: 'album', sub: () => albumItems(ids) },
    album && { label: 'Remove from Album', icon: 'minus', run: () => window.lb.albumUpdate(album.id, { remove: ids }) },
    album && one && { label: 'Make Key Photo', icon: 'library', run: () => window.lb.albumUpdate(album.id, { cover: one.id }) },
    { label: 'Hide' + plural, icon: 'eyeOff', key: 'Ctrl+L', run: () => hide(ids) },
    '-',
    one && { label: 'Show in File Explorer', icon: 'folderOpen', run: () => window.lb.reveal(one.id) },
    one && { label: 'Open in Default App', icon: 'export', run: () => openDefault(one.id) },
    { label: 'Export' + plural + '…', icon: 'export', run: () => exportItems(ids) },
    '-',
    { label: 'Delete' + plural, icon: 'trash', key: 'Del', danger: true, run: () => removeItems(ids) },
  ]);
}

function albumItems(ids) {
  return [
    { label: 'New Album…', icon: 'plus', run: () => newAlbum(ids) },
    S.albums.length && '-',
    ...S.albums.map(a => ({ label: a.name, icon: 'album', run: () => { window.lb.albumUpdate(a.id, { add: ids }); toast(`Added to ${a.name}`); } })),
  ];
}
function albumMenu(e, ids) { showMenu(e, albumItems(ids)); }

function showMenu(e, entries, at) {
  const m = $('#menu');
  const build = (list) => list.filter(Boolean).map((x, i) => x === '-' ? '<hr>' :
    `<div class="mi ${x.danger ? 'danger' : ''} ${x.off ? 'off' : ''}" data-i="${i}">${icon(x.icon || 'x')}<span>${esc(x.label)}</span>${x.key ? `<span class="k">${x.key}</span>` : ''}${x.sub ? `<span class="arrow">${icon('chevR')}</span>` : ''}</div>`).join('');
  const clean = entries.filter(Boolean).filter((x, i, arr) => !(x === '-' && (i === 0 || arr[i - 1] === '-' || i === arr.length - 1)));
  m.innerHTML = build(clean);
  m.hidden = false;
  const r = m.getBoundingClientRect();
  const x = at?.x ?? e.clientX, y = at?.y ?? e.clientY;
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  m.onclick = (ev) => {
    const mi = ev.target.closest('.mi');
    if (!mi) return;
    const x = clean[+mi.dataset.i];
    if (x.sub) return;
    closeMenu();
    x.run?.();
  };
  m.onmouseover = (ev) => {
    const mi = ev.target.closest('.mi');
    if (!mi || mi.classList.contains('open')) return;
    $$('.mi.open', m).forEach(o => o.classList.remove('open'));
    m.querySelector('.submenu')?.remove();
    const x = clean[+mi.dataset.i];
    if (!x?.sub) return;
    mi.classList.add('open');
    const subList = x.sub().filter(Boolean);
    const sm = document.createElement('div');
    sm.className = 'submenu';
    sm.innerHTML = build(subList);
    m.appendChild(sm);
    const mr = mi.getBoundingClientRect(), sr = sm.getBoundingClientRect();
    sm.style.left = (mr.right + sr.width + 4 > innerWidth ? mr.left - sr.width - 4 : mr.right + 4) + 'px';
    sm.style.top = Math.min(mr.top - 5, innerHeight - sr.height - 8) + 'px';
    sm.onclick = (ev2) => {
      ev2.stopPropagation();
      const si = ev2.target.closest('.mi');
      if (!si) return;
      closeMenu();
      subList[+si.dataset.i].run?.();
    };
  };
}
function closeMenu() { $('#menu').hidden = true; $('#menu').innerHTML = ''; }
addEventListener('pointerdown', e => { if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu(); }, true);
addEventListener('blur', closeMenu);

// ---------------------------------------------------------------- modals & toasts

function modal(html, wide) {
  const m = $('#modal');
  m.innerHTML = `<div class="box ${wide ? 'wide' : ''}">${html}</div>`;
  m.hidden = false;
  return m;
}
function closeModal() { $('#modal').hidden = true; $('#modal').innerHTML = ''; }
$('#modal').addEventListener('pointerdown', e => { if (e.target.id === 'modal') $('#modal').dataset.cancel?.length && $('#modal [data-cancel]')?.click(); });

function formBox(title, text, body, okLabel, read) {
  return new Promise(res => {
    const m = modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><form>${body}<div class="err"></div><div class="row"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">${esc(okLabel)}</button></div></form>`);
    const f = $('form', m);
    $('input', m)?.focus();
    $('input', m)?.select?.();
    $('[data-cancel]', m).onclick = () => { closeModal(); res(null); };
    f.onsubmit = (e) => { e.preventDefault(); const v = read(); closeModal(); res(v); };
  });
}
function confirmBox(title, text, okLabel) {
  return new Promise(res => {
    const m = modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="row"><button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok style="background:var(--danger);color:#fff">${esc(okLabel)}</button></div>`);
    $('[data-cancel]', m).onclick = () => { closeModal(); res(false); };
    $('[data-ok]', m).onclick = () => { closeModal(); res(true); };
    $('[data-ok]', m).focus();
  });
}

function toast(text, actionLabel, run, ms = 4500, secondLabel, runSecond) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${esc(text)}</span>${actionLabel ? `<button class="btn">${esc(actionLabel)}</button>` : ''}${secondLabel ? `<button class="btn">${esc(secondLabel)}</button>` : ''}`;
  $('#toasts').appendChild(el);
  const bye = () => { el.classList.add('bye'); setTimeout(() => el.remove(), 220); };
  if (actionLabel) el.querySelector('button').onclick = () => { run(); bye(); };
  if (secondLabel) el.querySelectorAll('button')[1].onclick = () => { runSecond?.(); bye(); };
  let timer = ms ? setTimeout(bye, ms) : null;
  return { done(t) { el.querySelector('span').textContent = t; clearTimeout(timer); timer = setTimeout(bye, 4000); }, close: bye };
}

// ---------------------------------------------------------------- info panel

function infoPanel(it, el) {
  const d = new Date(it.taken);
  const albums = S.albums.filter(a => a.items.includes(it.id)).map(a => a.name);
  const c = it.camera || {};
  const exp = c.exp ? (c.exp >= 1 ? c.exp + ' s' : '1/' + Math.round(1 / c.exp) + ' s') : null;
  const exif = [c.iso && 'ISO ' + c.iso, c.focal && Math.round(c.focal) + ' mm', c.f && 'ƒ/' + (+c.f).toFixed(1), exp].filter(Boolean);
  el.innerHTML = `
    <input class="t-in" id="i-title" value="${esc(it.title || '')}" placeholder="${esc(it.name)}" spellcheck="false" title="Add a title">
    <div class="sub">${esc(it.name)}${isVault(it) ? ' · Hidden' : ''}</div>
    <div class="grp"><dl>
      <dt>Taken</dt><dd>${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}<br>${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}<br><a data-i="date">Adjust…</a></dd>
      <dt>Added</dt><dd>${it.added ? fmt.day(it.added) : '—'}</dd>
    </dl></div>
    <div class="grp"><dl>
      <dt>Kind</dt><dd>${it.kind === 'video' ? 'Video' : it.live ? 'Live Photo' : it.raw ? 'Photo · RAW + JPEG' : it.burst ? `Burst · ${it.burst.length + 1} photos` : 'Photo'} · ${esc((it.ext || (/\.[^.]+$/.exec(it.name || '') || [''])[0]).slice(1).toUpperCase())}</dd>
      ${it.w ? `<dt>Size</dt><dd>${it.w.toLocaleString()} × ${it.h.toLocaleString()} · ${(it.w * it.h / 1e6).toFixed(1)} MP</dd>` : ''}
      <dt>File</dt><dd>${fmt.size(it.size)}</dd>
      ${it.duration ? `<dt>Length</dt><dd>${fmt.dur(it.duration)}</dd>` : ''}
    </dl></div>
    ${c.make || c.model ? `<div class="grp"><dl><dt>Camera</dt><dd>${esc([c.make, c.model].filter(Boolean).join(' ').replace(/^(\w+) \1/i, '$1'))}${c.lens ? '<br><span style="color:#a4a4aa">' + esc(c.lens) + '</span>' : ''}</dd></dl>${exif.length ? `<div class="exif">${exif.map(esc).join('<span>·</span>')}</div>` : ''}</div>` : ''}
    ${it.gps ? `<div class="grp"><dl><dt>Place</dt><dd>${it.gps[0].toFixed(5)}, ${it.gps[1].toFixed(5)}<br><a data-i="map">Open in Maps</a></dd></dl></div>` : ''}
    ${albums.length ? `<div class="grp"><dl><dt>Albums</dt><dd>${albums.map(esc).join(', ')}</dd></dl></div>` : ''}
    <div class="grp"><div class="row">
      ${isVault(it) ? `<button class="btn" data-i="unhide">Unhide</button>` : `<button class="btn" data-i="reveal">Show in Explorer</button><button class="btn" data-i="export">Export</button>`}
    </div></div>`;
  const ti = $('#i-title', el);
  ti.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') ti.blur(); };
  ti.onchange = () => edit([it.id], { title: ti.value.trim() || null });
  el.onclick = (e) => {
    const a = e.target.closest('[data-i]')?.dataset.i;
    if (a === 'date') adjustDate([it.id]);
    if (a === 'map') window.open(`https://www.openstreetmap.org/?mlat=${it.gps[0]}&mlon=${it.gps[1]}#map=15/${it.gps[0]}/${it.gps[1]}`);
    if (a === 'reveal') window.lb.reveal(it.id);
    if (a === 'export') exportItems([it.id]);
    if (a === 'unhide') unhide([it.id]);
  };
}

// ---------------------------------------------------------------- sidebar

function renderAlbums() {
  $('#albums').innerHTML = S.albums.map(a => {
    const n = a.items.filter(id => { const i = S.items.get(id); return i && isShown(i); }).length;
    return `<a class="nav" data-view="album:${a.id}" data-album="${a.id}">${icon('album')}<span>${esc(a.name)}</span><em>${n || ''}</em></a>`;
  }).join('');
  for (const a of $$('#albums .nav')) a.classList.toggle('on', a.dataset.view === S.view);
  navFocusable();
}

// The sidebar rows are links without an href, so give them what a button has: Tab reaches them,
// and Enter or Space opens them.
function navFocusable() {
  for (const a of $$('#nav a.nav')) { a.tabIndex = 0; a.setAttribute('role', 'button'); }
}

function renderDevices() {
  $('#devices').innerHTML = S.devices.map(d => {
    const ic = d.kind === 'phone' ? 'phone' : d.dcim ? 'card' : 'drive';
    const busy = S.scanning === d.id;
    return `<a class="nav" data-device="${esc(d.id)}" data-view="import:${esc(d.id)}">${icon(ic)}<span>${esc(d.name)}${d.letter ? ` <span style="opacity:.5">(${esc(d.letter)})</span>` : ''}</span>
      ${busy ? '<div class="spin"></div>' : d.kind === 'drive' ? `<span class="eject" role="button" tabindex="0" data-eject="${esc(d.letter)}" title="Eject">${icon('eject')}</span>` : ''}</a>`;
  }).join('');
  for (const a of $$('#devices .nav')) a.classList.toggle('on', a.dataset.view === S.view);
  navFocusable();
}
$('#nav').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target.closest('[data-eject], a.nav');
  if (!t) return;
  e.preventDefault();
  e.stopPropagation();
  t.click();
});

$('#nav').addEventListener('click', e => {
  const ej = e.target.closest('[data-eject]');
  if (ej) { e.stopPropagation(); window.lb.eject(ej.dataset.eject).then(() => toast('Ejected')); return; }
  const a = e.target.closest('.nav');
  if (!a) return;
  if (a.dataset.action === 'import-folder') return importFolder();
  if (a.dataset.device) return openDevice(S.devices.find(d => d.id === a.dataset.device));
  if (a.dataset.view === 'hidden') {
    window.lb.vaultState().then(st => { applyVault(st); setView('hidden'); });
    return;
  }
  if (a.dataset.view === 'cleanup') { loadCleanup(); }
  if (a.dataset.view) {
    if (a.dataset.view === S.view && S.view === 'library' && S.scale !== 'all') return setView('library', { scale: 'all' });
    setView(a.dataset.view);
  }
});

$('#nav').addEventListener('contextmenu', e => {
  const a = e.target.closest('[data-album]');
  if (a) {
    e.preventDefault();
    const album = S.albums.find(x => x.id === a.dataset.album);
    return showMenu(e, [
      { label: 'Rename Album', icon: 'edit', run: () => renameAlbum(album) },
      { label: 'Delete Album', icon: 'trash', danger: true, run: async () => {
        if (await confirmBox(`Delete “${album.name}”?`, 'Only the album goes. Its photos stay in your library.', 'Delete Album')) {
          window.lb.albumDelete(album.id);
          if (S.view === 'album:' + album.id) setView('library');
        }
      } },
    ]);
  }
  if (e.target.closest('[data-view="hidden"]') && S.vault.unlocked) {
    e.preventDefault();
    showMenu(e, [{ label: 'Lock Hidden', icon: 'lock', run: () => action('lock') }]);
  }
});

$('#new-album').onclick = () => newAlbum(selected().filter(id => S.items.has(id)));

async function newAlbum(ids = []) {
  const name = await formBox('New album', ids.length ? `With ${ids.length} selected item${ids.length === 1 ? '' : 's'}.` : 'Add photos to it later from their right-click menu.',
    '<input type="text" id="m-t" placeholder="Album name">', 'Create', () => $('#m-t').value);
  if (name === null) return;
  const a = await window.lb.albumCreate(name.trim() || 'Untitled Album', ids);
  if (!ids.length) setView('album:' + a.id);
  else toast(`Made “${a.name}”`, 'Show', () => setView('album:' + a.id));
}
async function renameAlbum(album) {
  const name = await formBox('Rename album', '', `<input type="text" id="m-t" value="${esc(album.name)}">`, 'Save', () => $('#m-t').value);
  if (name?.trim()) window.lb.albumUpdate(album.id, { name: name.trim() });
}

// ---------------------------------------------------------------- Hidden (password vault)

function applyVault(state) {
  S.vault.exists = state.exists;
  S.vault.unlocked = state.unlocked;
  // Start the 5-minute timer the moment it unlocks, not on the next key press.
  bumpIdle();
  S.vault.items = new Map((state.items || []).map(i => [i.id, { ...i, vault: true }]));
  if (S.view === 'hidden') queueRender();
  else $('#hidden-state').innerHTML = S.vault.exists ? icon(S.vault.unlocked ? 'unlock' : 'lock') : '';
}

// Import from this PC straight into Hidden. The files are encrypted where they are, nothing is
// added to the library. Afterwards the person decides what happens to the originals.
async function hiddenImport(mode) {
  let r;
  try { r = await window.lb.vaultImport(mode); } catch (e) { return toast('Couldn’t import: ' + errText(e), null, null, 8000); }
  if (!r) return;
  if (!r.total) return toast('No photos or videos found there.');
  applyVault(r);
  const n = (k, one, many) => `${k.toLocaleString()} ${k === 1 ? one : many}`;
  const lines = [];
  if (r.added) lines.push(`${n(r.added, 'item is', 'items are')} now in Hidden.`);
  if (r.inHidden) lines.push(`${n(r.inHidden, 'was', 'were')} already in Hidden.`);
  if (r.inLibrary) lines.push(`${n(r.inLibrary, 'is', 'are')} already in your library. Hide ${r.inLibrary === 1 ? 'it' : 'them'} from there.`);
  if (r.failed) lines.push(`${r.failed.toLocaleString()} couldn’t be hidden.`);
  if (r.cancelled) lines.unshift('Stopped.');
  if (r.locked) return toast(`Hidden locked, so the import stopped. ${n(r.added, 'item made', 'items made')} it in. Your originals were left where they are.`, null, null, 9000);
  if (!r.removable) return toast(lines.join(' ') || 'Nothing to hide.', null, null, 8000);
  // Keep them is the default, and so is closing the sheet.
  const m = modal(`<h2>Remove the originals from ${esc(r.where)}?</h2><p>${esc(lines.join(' '))}</p><p>If you remove them, each file goes to the Recycle Bin only after its hidden copy is checked against it. Nothing is deleted for good.</p><div class="row"><button class="btn primary" data-keep data-cancel>Keep them</button><button class="btn" data-bin>Move to Recycle Bin</button></div>`);
  $('[data-keep]', m).focus();
  $('[data-keep]', m).onclick = () => { closeModal(); window.lb.vaultImportKeep(); };
  $('[data-bin]', m).onclick = async () => {
    closeModal();
    try {
      const o = await window.lb.vaultImportRemove();
      const parts = [`${n(o.binned, 'original', 'originals')} moved to the Recycle Bin`];
      if (o.mismatch) parts.push(`${n(o.mismatch, 'was', 'were')} kept: the hidden copy didn’t match`);
      if (o.refused) parts.push(`${n(o.refused, 'was', 'were')} kept: the Recycle Bin wouldn’t take ${o.refused === 1 ? 'it' : 'them'}`);
      toast(parts.join(' · '), null, null, 9000);
    } catch (e) { toast(errText(e), null, null, 8000); }
  };
}

// Hidden's list was damaged and came back from a saved copy. Stays up until closed.
function noteVaultRecovered(r) {
  const v = r.recovered;
  if (!v) return;
  const when = new Date(v.time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  const extra = [];
  if (v.unlisted) extra.push(`${v.unlisted.toLocaleString()} hidden after that can’t be listed, but ${v.unlisted === 1 ? 'is' : 'are'} still safe on disk`);
  if (v.noFile) extra.push(`${v.noFile.toLocaleString()} listed ${v.noFile === 1 ? 'has' : 'have'} no file`);
  toast(`Hidden’s list was damaged, so Lightbox restored it from ${when}. ${v.items.toLocaleString()} item${v.items === 1 ? '' : 's'}${extra.length ? '. ' + extra.join('. ') : ''}.`, 'OK', () => {}, 0);
}

function renderLock() {
  $('#cards').hidden = true;
  $('#canvas').hidden = true;
  grid.active = false;
  grid.setList([]);
  $('#title').textContent = 'Hidden';
  $('#subtitle').textContent = S.vault.exists ? 'Locked' : 'Not set up';
  renderTools();
  const e = $('#empty');
  e.hidden = false;
  if (!S.vault.exists) {
    e.innerHTML = `<form class="e" id="lockform">${icon('key')}<h2>Set a password for Hidden</h2>
      <p>Hidden photos and videos are encrypted on this PC and only open with this password.<br><b>There’s no way to get them back if you forget it.</b></p>
      <input type="password" id="pw1" placeholder="New password" autocomplete="new-password"><br><br>
      <input type="password" id="pw2" placeholder="Same password again" autocomplete="new-password">
      <div class="err" id="pw-err"></div><br><button class="btn primary">Set Password</button></form>`;
    $('#pw1').focus();
    $('#lockform').onsubmit = async (ev) => {
      ev.preventDefault();
      const a = $('#pw1').value, b = $('#pw2').value;
      if (a.length < 8) return lockErr('Use at least 8 characters.');
      if (a !== b) return lockErr('The two passwords don’t match.');
      try { applyVault(await window.lb.vaultSetup(a)); render(); } catch (err) { lockErr(err.message); }
    };
  } else {
    e.innerHTML = `<form class="e" id="lockform">${icon('lock')}<h2>Hidden is locked</h2><p>Enter your password to see hidden photos and videos.</p>
      <input type="password" id="pw1" placeholder="Password" autocomplete="current-password"><div class="err" id="pw-err"></div><br>
      <button class="btn primary">Unlock</button></form>`;
    $('#pw1').focus();
    $('#lockform').onsubmit = async (ev) => {
      ev.preventDefault();
      let r;
      try { r = await window.lb.vaultUnlock($('#pw1').value); } catch (err) { return lockErr(errText(err)); } // the list or settings are damaged: nothing was changed
      if (!r.ok) { $('#pw1').value = ''; return lockErr('Wrong password.'); }
      applyVault(r);
      noteVaultRecovered(r);
      setView('hidden', { scroll: 'bottom' });
    };
  }
}
function lockErr(msg) {
  $('#pw-err').textContent = msg;
  const f = $('#lockform');
  f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
}

// Makes sure the vault is open before hiding. Sets it up first if needed.
async function ensureUnlocked() {
  if (S.vault.unlocked) return true;
  if (!S.vault.exists) {
    const pw = await passwordBox('Set a password for Hidden', 'Hidden items are encrypted and only open with this password. There’s no way to get them back if you forget it.', true);
    if (!pw) return false;
    applyVault(await window.lb.vaultSetup(pw));
    return true;
  }
  const pw = await passwordBox('Unlock Hidden', 'Enter your Hidden password to move items there.', false);
  return !!pw;
}

function passwordBox(title, text, isNew) {
  return new Promise(res => {
    const m = modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><form>
      <input type="password" id="m-p1" placeholder="${isNew ? 'New password' : 'Password'}">
      ${isNew ? '<input type="password" id="m-p2" placeholder="Same password again">' : ''}
      <div class="err" id="m-err"></div>
      <div class="row"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">${isNew ? 'Set Password' : 'Unlock'}</button></div></form>`);
    $('#m-p1').focus();
    $('[data-cancel]', m).onclick = () => { closeModal(); res(null); };
    $('form', m).onsubmit = async (e) => {
      e.preventDefault();
      const a = $('#m-p1').value;
      if (isNew) {
        if (a.length < 8) return ($('#m-err').textContent = 'Use at least 8 characters.');
        if (a !== $('#m-p2').value) return ($('#m-err').textContent = 'The two passwords don’t match.');
        closeModal(); return res(a);
      }
      let r;
      try { r = await window.lb.vaultUnlock(a); } catch (err) { $('#m-err').textContent = errText(err); return; }
      if (!r.ok) { $('#m-err').textContent = 'Wrong password.'; $('#m-p1').value = ''; return; }
      applyVault(r);
      noteVaultRecovered(r);
      closeModal(); res(a);
    };
  });
}

// Lock again after 5 minutes without input, and whenever the window is minimised (main does that).
let idleT;
function bumpIdle() {
  clearTimeout(idleT);
  if (S.vault.unlocked) idleT = setTimeout(async () => { applyVault(await window.lb.vaultLock()); if (viewer.isOpen && viewer.item?.vault) viewer.close(); render(); }, HIDDEN_IDLE_MS);
}
for (const ev of ['pointerdown', 'keydown', 'wheel']) addEventListener(ev, bumpIdle, { passive: true, capture: true });
window.lb.onVaultLocked(() => {
  S.vault.unlocked = false;
  S.vault.items = new Map();
  if (viewer.isOpen && viewer.item?.vault) { viewer.isOpen = false; $('#viewer').hidden = true; $('#v-stage').innerHTML = ''; }
  render();
});

// ---------------------------------------------------------------- import

function sourceKey(src) { return 'import:' + (src.id || src.path); }

async function importFolder() {
  const dir = await window.lb.pickFolder();
  if (dir) openSource({ kind: 'folder', id: dir, path: dir, name: dir.split(/[\\/]/).filter(Boolean).pop() || dir });
}

function openDevice(d) {
  if (!d) return;
  if (d.kind === 'phone') openSource({ kind: 'phone', id: d.id, name: d.name, device: d });
  else openSource({ kind: 'drive', id: d.id, path: d.dcim ? d.path + 'DCIM' : d.path, name: d.name, letter: d.letter });
}

async function openSource(src) {
  const key = sourceKey(src);
  if (S.imp && S.view === key && !S.imp.loading) return;
  S.imp = { src, loading: true, files: [], hideKnown: true };
  S.scanning = src.id;
  renderDevices();
  setView(key, { instant: true });
  try {
    const r = await window.lb.scan(src.kind === 'phone' ? { kind: 'phone', device: src.device } : { kind: 'folder', path: src.path });
    if (S.imp?.src !== src) return;
    Object.assign(S.imp, { loading: false, token: r.token, files: r.files });
    if (!r.files.some(f => !f.known)) S.imp.hideKnown = false;
  } catch (e) {
    if (S.imp?.src === src) Object.assign(S.imp, { loading: false, error: errText(e) });
  } finally {
    S.scanning = null;
    renderDevices();
  }
  if (S.view === key) renderImport('top');
}

function renderImport(scroll) {
  const imp = S.imp;
  $('#cards').hidden = true;
  $('#canvas').hidden = false;
  grid.active = true;
  $('#title').textContent = imp?.src.name || 'Import';
  const e = $('#empty');
  if (!imp || imp.loading) {
    grid.setList([]);
    $('#subtitle').textContent = imp?.src.kind === 'phone' ? 'Reading the phone… keep it unlocked' : 'Looking for photos and videos…';
    e.hidden = false;
    e.innerHTML = `<div class="e"><div class="spin" style="width:34px;height:34px;border:3px solid var(--fg-3);border-top-color:var(--accent);border-radius:50%;margin:0 auto 16px;animation:spin .8s linear infinite"></div>
      <h2>Reading ${esc(imp?.src.name || '')}</h2><p>${imp?.src.kind === 'phone' ? 'If nothing shows up, unlock the phone and tap “Allow” or “Trust”. On Android, choose “File transfer” in the USB notification.' : 'This can take a moment on big cards.'}</p></div>`;
    renderTools();
    return;
  }
  if (imp.error) {
    grid.setList([]);
    e.hidden = false;
    e.innerHTML = `<div class="e">${icon('x')}<h2>Couldn’t read ${esc(imp.src.name)}</h2><p>${esc(imp.error)}</p><div class="row"><button class="btn" id="retry">Try again</button></div></div>`;
    $('#retry').onclick = () => { const s = imp.src; S.imp = null; openSource(s); };
    renderTools();
    return;
  }
  const fresh = imp.files.filter(f => !f.known);
  const list = (imp.hideKnown ? fresh : imp.files).map(f => ({ ...f, id: f.key }));
  grid.setList(list, { scroll, keepSel: true });
  const how = imp.src.kind === 'folder' ? (S.settings.moveImports ? 'Moved into your library' : 'Copied into your library') : 'Copied. The device keeps its files';
  $('#subtitle').textContent = `${fresh.length.toLocaleString()} new · ${(imp.files.length - fresh.length).toLocaleString()} already in library · ${how}`;
  e.hidden = !!list.length;
  if (!list.length) e.innerHTML = `<div class="e">${icon('check')}<h2>${imp.files.length ? 'All caught up' : 'No photos or videos here'}</h2><p>${imp.files.length ? 'Everything here is already in your library.' : 'Lightbox looked through every folder and found nothing to import.'}</p></div>`;
  renderTools();
}

async function runImport(keys) {
  const imp = S.imp;
  if (!imp?.token || !keys.length) return;
  try {
    const r = await window.lb.runImport(imp.token, keys, imp.src.name, S.settings.moveImports);
    if (r.cancelled) return toast('Import stopped');
    const set = new Set(keys);
    for (const f of imp.files) if (set.has(f.key)) f.known = true;
    grid.select([]);
    if (S.view.startsWith('import')) renderImport('keep');
    const parts = [`Imported ${r.added.toLocaleString()} item${r.added === 1 ? '' : 's'}`];
    if (r.skipped) parts.push(`${r.skipped} already there`);
    if (r.failed) parts.push(`${r.failed} failed`);
    toast(parts.join(' · '), r.added ? 'Show' : null, () => setView('recent'), 7000);
  } catch (e) { toast('Import failed: ' + errText(e)); }
}

window.lb.onProgress(p => {
  S.progress = p;
  if (p?.phase === 'hide') bumpIdle(); // a long import must not be cut short by the 5-minute lock
  const box = $('#progress');
  box.hidden = !p;
  if (p) {
    const verb = p.phase === 'copy' ? 'Copying from' : p.phase === 'hide' ? 'Hiding from' : 'Importing from';
    $('#p-text').textContent = `${verb} ${p.label || 'files'} · ${p.done.toLocaleString()} of ${p.total.toLocaleString()}`;
    $('#p-fill').style.width = (p.total ? p.done / p.total * 100 : 0) + '%';
  }
  // The toolbar only changes when an import starts or ends, so only rebuild it then.
  if ((S.view.startsWith('import') || S.view === 'hidden') && !!p !== wasImporting) renderTools();
  wasImporting = !!p;
});
let wasImporting = false;
$('#p-cancel').onclick = () => window.lb.cancelImport();

// "Add to Lightbox" from Explorer's right-click menu, or Send to. The files are imported by the
// main process, and the new items reach the grid through lib:added like any other import.
window.lb.onImportDone(r => {
  if (r.error) return toast('Import failed: ' + r.error, null, null, 8000);
  if (r.cancelled) return toast('Import stopped');
  if (!r.total) return toast('Nothing to add. No photos or videos found.');
  const parts = [`Added ${r.added.toLocaleString()} item${r.added === 1 ? '' : 's'}`];
  if (r.skipped) parts.push(`${r.skipped.toLocaleString()} already there`);
  if (r.failed) parts.push(`${r.failed.toLocaleString()} failed`);
  toast(parts.join(' · '), r.added ? 'Show' : null, () => setView('recent'), 7000);
});

// A screenshot taken with PrtScn, Win+Shift+S or Snipping Tool was moved into the library.
window.lb.onScreenshotsAdded(({ added }) => {
  const n = added.toLocaleString();
  toast(`${n} screenshot${added === 1 ? '' : 's'} saved to your library`, 'Show', () => setView('screenshots'), 6000);
});

// Drag files or folders in from Explorer.
let dragDepth = 0;
addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('#drop').hidden = false; } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
addEventListener('drop', async e => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop').hidden = true;
  const paths = [...e.dataTransfer.files].map(f => window.lb.pathOf(f)).filter(Boolean);
  if (!paths.length) return;
  try {
    const r = await window.lb.importPaths(paths, S.settings.moveImports);
    toast(`Imported ${r.added} item${r.added === 1 ? '' : 's'}${r.skipped ? ` · ${r.skipped} already there` : ''}`, r.added ? 'Show' : null, () => setView('recent'), 6000);
  } catch (err) { toast('Import failed: ' + errText(err)); }
});

// New photos found in watched folders. One toast at a time: a newer one replaces the open one.
let watchToast = null;
window.lb.onWatchFound(({ files, byDir }) => {
  const dirs = Object.keys(byDir);
  if (!files.length) return;
  watchToast?.close();
  const n = files.length;
  const where = dirs.length === 1 ? dirs[0].split(/[\\/]/).filter(Boolean).pop() || dirs[0] : `${dirs.length} folders`;
  const t = toast(`${n} new ${n === 1 ? 'photo' : 'photos'} in ${where}`, 'Add', async () => {
    try {
      const r = await window.lb.watchImport(files);
      toast(`Imported ${r.added} item${r.added === 1 ? '' : 's'}${r.skipped ? ` · ${r.skipped} already there` : ''}`, r.added ? 'Show' : null, () => setView('recent'), 6000);
    } catch (err) { toast('Import failed: ' + errText(err)); }
  }, 0, 'Not now', () => window.lb.watchDismiss(dirs));
  watchToast = t;
});

// ---------------------------------------------------------------- video thumbnails Windows can't make

const vtQueue = [];
let vtBusy = false;
function videoThumb(it) {
  if (it._vt) return;
  it._vt = true;
  vtQueue.push(it);
  pumpVideoThumbs();
}
async function pumpVideoThumbs() {
  if (vtBusy || !vtQueue.length) return;
  vtBusy = true;
  const it = vtQueue.shift();
  try {
    const url = urls.media(it);
    if (!url) throw 0;
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.src = url;
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = rej; setTimeout(rej, 15000); });
    v.currentTime = Math.min(1, (v.duration || 2) / 3);
    await new Promise((res, rej) => { v.onseeked = res; setTimeout(rej, 15000); });
    const scale = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const b64 = c.toDataURL('image/jpeg', .82).split(',')[1];
    await window.lb.putThumb(it.id, b64, +(v.videoWidth / v.videoHeight).toFixed(4));
    v.removeAttribute('src'); v.load();
    grid.reloadThumb(it.id);
  } catch {
    const el = grid.elOf(it.id);
    if (el && !el.querySelector('.ph')) el.insertAdjacentHTML('beforeend', `<div class="ph">${esc(it.name)}</div>`);
  }
  vtBusy = false;
  pumpVideoThumbs();
}

// ---------------------------------------------------------------- Clean Up (copies and similar shots)

async function loadCleanup() {
  if (!smartReady()) { S.cleanup = null; updateCleanupCount(); if (S.view === 'cleanup') queueRender(); return; }
  try {
    const groups = await window.lb.smartGroups();
    S.cleanup = { groups, choice: S.cleanup?.choice || new Map() };
  } catch { S.cleanup = { groups: [], choice: new Map() }; }
  updateCleanupCount();
  if (S.view === 'cleanup') queueRender();
}

// Groups that still have two or more photos in the library.
function cleanupGroups() {
  if (!S.cleanup) return [];
  return S.cleanup.groups
    .map(g => ({ ...g, ids: g.ids.filter(id => { const it = S.items.get(id); return it && !it.deleted; }) }))
    .filter(g => g.ids.length > 1);
}
const choiceOf = (g, id) => S.cleanup.choice.get(id) || (g.keep.includes(id) ? 'keep' : 'go');
const goesOf = (g) => g.ids.filter(id => choiceOf(g, id) === 'go');

function updateCleanupCount() {
  const n = cleanupGroups().length;
  $('#cleanup-count').textContent = n || '';
}

function renderCleanup() {
  grid.active = false;
  grid.setList([]);
  $('#canvas').hidden = true;
  const c = $('#cards');
  c.hidden = false;
  c.className = 'cleanup';
  $('#title').textContent = 'Clean Up';
  const e = $('#empty');
  e.hidden = true;
  const st = S.smart;
  if (!smartReady()) {
    c.innerHTML = '';
    $('#subtitle').textContent = '';
    e.hidden = false;
    const busy = st.state === 'loading' || st.state === 'downloading';
    e.innerHTML = `<div class="e">${icon('sparkle')}<h2>${busy ? 'Getting ready…' : 'Find copies and similar shots'}</h2>
      <p>${busy ? 'Lightbox is setting up smart search. Clean Up starts as soon as it’s ready.' : 'Clean Up uses smart search to spot copies of the same photo and bursts of near-identical shots, then suggests the best one to keep. It runs on this PC. Turning it on downloads about 290 MB, once.'}</p>
      ${busy ? '' : `<div class="row"><button class="btn primary" data-a="smart-on">Turn On Smart Search</button></div>`}</div>`;
    renderTools();
    return;
  }
  if (!S.cleanup) { c.innerHTML = ''; $('#subtitle').textContent = 'Looking…'; renderTools(); return; }
  const groups = cleanupGroups();
  const goes = groups.flatMap(goesOf);
  const bytes = goes.reduce((s, id) => s + (S.items.get(id)?.size || 0), 0);
  $('#subtitle').textContent = groups.length ? `${groups.length.toLocaleString()} group${groups.length === 1 ? '' : 's'} · ${fmt.size(bytes)} to free` : '';
  const still = st.state === 'indexing' && st.done < st.total;
  let h = `<div class="cl-note">The highlighted photo in each group is the one to keep: the sharpest shot, or the biggest copy. Favourites are always kept. Click a photo to switch it. Deleted photos go to Recently Deleted for 30 days.${still ? ` <b>Still looking at your photos (${st.done.toLocaleString()} of ${st.total.toLocaleString()}), so more may show up.</b>` : ''}</div>`;
  if (!groups.length) {
    c.innerHTML = '';
    e.hidden = false;
    e.innerHTML = `<div class="e">${icon('check')}<h2>Nothing to clean up</h2><p>${still ? 'Nothing yet. Lightbox is still looking at your photos.' : 'No copies or near-identical shots in your library.'}</p></div>`;
    renderTools();
    return;
  }
  for (const g of groups) {
    const items = g.ids.map(id => S.items.get(id));
    const go = goesOf(g);
    const free = go.reduce((s, id) => s + (S.items.get(id)?.size || 0), 0);
    const when = fmt.day(items[0].taken);
    h += `<div class="cl-group" data-key="${g.key}">
      <div class="cl-head"><div class="t"><b>${g.type === 'duplicate' ? 'Copies of the same photo' : 'Similar shots'}</b>
        <span>${items.length} photos · ${esc(when)}${go.length ? ` · ${fmt.size(free)} to free` : ''}</span></div>
        <button class="btn" data-g="keepall">Keep All</button>
        <button class="btn primary" data-g="clean" ${go.length ? '' : 'disabled'}>Delete ${go.length || ''}</button></div>
      <div class="cl-row">${items.map(it => {
        const keep = choiceOf(g, it.id) === 'keep';
        const meta = [it.w ? `${it.w}×${it.h}` : '', fmt.size(it.size)].filter(Boolean).join(' · ');
        return `<div class="cl-tile ${keep ? 'keep' : 'go'}" data-id="${it.id}" title="${esc(it.title || it.name)}">
          <img loading="lazy" decoding="async" src="${urls.thumb(it)}" alt=""><div class="tag">${keep ? 'Keep' : 'Delete'}</div><div class="meta">${esc(meta)}</div></div>`;
      }).join('')}</div></div>`;
  }
  c.innerHTML = h;
  renderTools();
}

$('#cards').addEventListener('click', async e => {
  if (S.view !== 'cleanup') return;
  const gEl = e.target.closest('.cl-group');
  if (!gEl) return;
  const g = cleanupGroups().find(x => x.key === gEl.dataset.key);
  if (!g) return;
  const tile = e.target.closest('.cl-tile');
  if (tile) {
    const id = tile.dataset.id;
    S.cleanup.choice.set(id, choiceOf(g, id) === 'keep' ? 'go' : 'keep');
    return renderCleanup();
  }
  const b = e.target.closest('[data-g]')?.dataset.g;
  if (b === 'keepall') {
    await window.lb.cleanupKeep(g.key);
    S.cleanup.groups = S.cleanup.groups.filter(x => x.key !== g.key);
    updateCleanupCount();
    renderCleanup();
  }
  if (b === 'clean') {
    const ids = goesOf(g);
    if (!ids.length) return;
    if (ids.length === g.ids.length && !(await confirmBox('Delete every photo in this group?', 'None of them is marked to keep.', 'Delete All'))) return;
    await window.lb.update(ids, { deleted: Date.now() });
    tick();
    toast(`Moved ${ids.length} to Recently Deleted`, 'Undo', () => window.lb.update(ids, { deleted: null }));
  }
});

$('#cards').addEventListener('dblclick', e => {
  if (S.view !== 'cleanup') return;
  const tile = e.target.closest('.cl-tile');
  const gEl = e.target.closest('.cl-group');
  if (!tile || !gEl) return;
  const g = cleanupGroups().find(x => x.key === gEl.dataset.key);
  const list = g.ids.map(id => S.items.get(id));
  const el = $(`.cl-tile[data-id="${tile.dataset.id}"]`);
  viewer.open(list, g.ids.indexOf(tile.dataset.id), el.getBoundingClientRect());
});

async function cleanupAll() {
  const groups = cleanupGroups();
  const ids = groups.flatMap(goesOf);
  if (!ids.length) return;
  const bytes = ids.reduce((s, id) => s + (S.items.get(id)?.size || 0), 0);
  const ok = await confirmBox(`Clean up ${ids.length.toLocaleString()} photo${ids.length === 1 ? '' : 's'}?`,
    `They move to Recently Deleted for 30 days, then to the Windows Recycle Bin. Emptying the bin frees ${fmt.size(bytes)}. The highlighted photo in each group stays.`, 'Clean Up');
  if (!ok) return;
  await window.lb.update(ids, { deleted: Date.now() });
  toast(`Moved ${ids.length.toLocaleString()} to Recently Deleted`, 'Undo', () => window.lb.update(ids, { deleted: null }), 8000);
}

// ---------------------------------------------------------------- status in the sidebar footer

function smartLine(st = S.smart) {
  switch (st.state) {
    case 'loading': return 'Starting…';
    case 'downloading': {
      const d = st.download;
      return d?.total ? `Downloading the search model (one time only) · ${Math.floor(d.loaded / d.total * 100)}% of ${fmt.size(d.total)}` : 'Downloading the search model (one time only)…';
    }
    case 'indexing': return st.done < st.total ? `Looked at ${st.done.toLocaleString()} of ${st.total.toLocaleString()} · ${st.device === 'gpu' ? 'using the graphics card' : 'using the processor'}` : 'Ready';
    case 'ready': return `Ready · ${st.total.toLocaleString()} photos and videos`;
    case 'error': return st.error === 'offline' ? 'Couldn’t download the search model. Check the internet, then turn this off and on again.' : 'Something went wrong: ' + st.error;
    default: return 'Off';
  }
}

let lastCleanupLoad = 0;
function applySmart(st) {
  const was = S.smart.state;
  S.smart = st;
  const box = $('#sprogress');
  const show = st.state === 'downloading' || (st.state === 'indexing' && st.total - st.done > 0);
  box.hidden = !show;
  if (show) {
    if (st.state === 'downloading') {
      const d = st.download;
      const pct = d?.total ? d.loaded / d.total * 100 : 0;
      $('#s-text').textContent = `Setting up smart search · ${Math.floor(pct)}%`;
      $('#s-fill').style.width = pct + '%';
    } else {
      $('#s-text').textContent = `Looking at photos · ${st.done.toLocaleString()} of ${st.total.toLocaleString()}`;
      $('#s-fill').style.width = (st.total ? st.done / st.total * 100 : 0) + '%';
    }
  }
  const line = $('#smart-line');
  if (line) line.textContent = smartLine(st);
  const ready = smartReady();
  if (ready && !['indexing', 'ready'].includes(was)) {
    if (S.filter.q.trim()) runSmart(S.filter.q);
    if (!$('#filterbar').hidden) { const q = $('#f-q'); if (q) q.placeholder = 'Search: beach, dog, birthday cake…'; }
  }
  // Refresh Clean Up when looking finishes, and now and then while it runs.
  // While it's still looking at photos, refresh Clean Up every 8 seconds at most.
  const due = st.state === 'indexing' && Date.now() - lastCleanupLoad > 8000;
  if ((st.state === 'ready' && was !== 'ready') || (ready && !S.cleanup) || due) { lastCleanupLoad = Date.now(); loadCleanup(); }
  if (S.view === 'cleanup' && !S.cleanup) queueRender();
}
window.lb.onSmart(applySmart);

window.lb.onBackupList(list => { S.backups = list; renderBackupList(); showBackupBar(); });
window.lb.onBackupProgress(p => {
  S.backupRun = p;
  showBackupBar();
  const b = S.backups.find(x => x.id === p.id);
  if (b) { b.running = { done: p.done, total: p.total }; renderBackupList(); }
});
window.lb.onBackupDone(r => {
  if (r.error) toast('Backup stopped: ' + r.error, null, null, 9000);
  else if (r.added || r.failed) toast(`Backed up ${r.added.toLocaleString()} item${r.added === 1 ? '' : 's'}${r.failed ? ` · ${r.failed} couldn’t be copied` : ''}`);
});
$('#b-cancel').onclick = () => window.lb.backupCancel();

function showBackupBar() {
  const running = S.backups.find(b => b.running);
  const box = $('#bprogress');
  box.hidden = !running || !S.backupRun || S.backupRun.total === 0;
  if (box.hidden) return;
  const p = S.backupRun;
  $('#b-text').textContent = `Backing up · ${p.done.toLocaleString()} of ${p.total.toLocaleString()}`;
  $('#b-fill').style.width = (p.total ? p.done / p.total * 100 : 0) + '%';
}

// ---------------------------------------------------------------- settings

const ST_ICONS = {
  appearance: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/>',
  help: '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.4a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.7"/><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none"/>',
  keyboard: '<rect x="3" y="6.5" width="18" height="11" rx="2"/><path d="M7 10h.01M10 10h.01M13 10h.01M16 10h.01M8 14h8"/>',
};
const stIcon = n => ST_ICONS[n] ? `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ST_ICONS[n]}</svg>` : icon(n);

const SECTIONS = [
  ['general', 'General', 'gear'],
  ['appearance', 'Appearance', 'appearance'],
  ['smart', 'Smart search', 'search'],
  ['backups', 'Backups', 'backup'],
  ['watch', 'Watched folders', 'folder'],
  ['screenshots', 'Screenshots', 'screenshot'],
  ['hidden', 'Hidden', 'lock'],
  ['updates', 'Updates', 'download'],
  ['shortcuts', 'Shortcuts', 'keyboard'],
  ['help', 'Help', 'help'],
];

const row = (title, text, control = '') => `<div class="set"><div><b>${title}</b>${text ? `<small class="p">${text}</small>` : ''}</div>${control}</div>`;
const card = (...rows) => `<div class="st-card">${rows.join('')}</div>`;

// Settings › Updates: where the update stands, and Check Now.
function updatesCard(st = S.settings) {
  const u = S.update || { status: st.update ? 'ready' : 'idle', version: st.update };
  const v = esc(u.version || '');
  let text = 'You’re up to date. Updates download by themselves, and a download icon shows in the sidebar when one is ready.';
  let btn = '<button class="btn" data-s="upd-check">Check Now</button>';
  if (u.status === 'idle' && S.updChecked) text = 'You’re up to date. Checked just now.';
  if (u.status === 'checking') { text = 'Checking…'; btn = '<button class="btn" disabled>Check Now</button>'; }
  if (u.status === 'available' || u.status === 'downloading') { text = `Version ${v} is downloading · ${u.percent || 0}%`; btn = '<button class="btn" disabled>Check Now</button>'; }
  if (u.status === 'ready') { text = `Version ${v} is ready. Restart to install it.`; btn = '<button class="btn primary" data-s="update">Restart to Update</button>'; }
  if (u.status === 'error') text = 'Couldn’t check just now. Lightbox tries again by itself.';
  return card(row(`Lightbox ${esc(st.version || '')}`, text, btn));
}

function settingsPane(id, st, theme) {
  const all = [...S.items.values()];
  const total = all.reduce((s, i) => s + (i.size || 0), 0);
  if (id === 'general') return card(
    row('Library', `<span class="path">${esc(st.libraryPath)}</span>${fmt.count(all.filter(i => !isPart(i)))} · ${fmt.size(total)}`, '<button class="btn" data-s="switch">Switch…</button>'),
  ) + card(
    row('Keep one copy', 'Imports from folders on this PC move the files into the library. Copies already in the library go to the Recycle Bin. Cards and phones are always copied.', `<button class="switch ${S.settings.moveImports ? 'on' : ''}" data-s="move" title="Keep one copy"></button>`),
    row('Pick from Lightbox', 'When another app asks you to choose a photo, like WhatsApp or a browser, Lightbox shows on the left of the Open window with every photo in your library, ready to pick. It uses links, so it takes no extra disk space.', `<button class="switch ${S.settings.pickFromLightbox ? 'on' : ''}" data-s="pick" title="Pick from Lightbox"></button>`),
  );
  if (id === 'appearance') {
    if (!theme) return card(row('Appearance', 'Lightbox follows your Windows light or dark mode.'));
    const opt = (v, label) => `<button data-theme="${v}" class="${theme.theme === v ? 'on' : ''}">${label}</button>`;
    return card(
      row('Theme', 'Pick light or dark, or match Windows.', `<div class="seg st-seg">${opt('system', 'System')}${opt('light', 'Light')}${opt('dark', 'Dark')}</div>`),
    ) + card(
      row('Window style', 'Glass lets your desktop show softly through the window. Solid keeps it plain.'),
      `<div class="st-styles">${[[false, 'Solid'], [true, 'Glass']].map(([g, label]) =>
        `<button class="st-style ${theme.glass === g ? 'on' : ''}" data-glass="${g ? 1 : 0}"><span class="pv ${g ? 'glass' : 'solid'}"><i></i><i></i></span><b>${label}</b></button>`).join('')}</div>`,
    );
  }
  if (id === 'smart') return card(
    row('Smart search', 'Finds photos by what’s in them, like “beach”, “dog” or “birthday cake”, and spots copies for Clean Up. Runs on this PC. Nothing is uploaded. Turning it on downloads about 290 MB, once.', `<button class="switch ${S.smart.state !== 'off' ? 'on' : ''}" data-s="smart" title="Smart search"></button>`),
    `<div class="set"><small class="p" id="smart-line">${esc(smartLine())}</small></div>`,
  );
  if (id === 'backups') return card(
    row('Backups', 'A second copy on another drive. It updates by itself whenever the drive is plugged in.', '<button class="btn primary" data-s="bk-add">Add Backup…</button>'),
  ) + '<div id="bk-list"></div>';
  if (id === 'watch') return card(
    row('Watched folders', 'Lightbox keeps an eye on these folders and offers to add new photos and videos. It never adds anything without asking.', '<button class="btn primary" data-s="watch-add">Add Folder…</button>'),
  ) + '<div id="watch-list"></div>';
  if (id === 'screenshots') return card(
    row('Save screenshots to Lightbox', `When you take a screenshot with PrtScn, Win+Shift+S or Snipping Tool, Lightbox moves it straight into your library, under Screenshots in the sidebar.${st.screenshotsDir ? ` It watches <span class="path">${esc(st.screenshotsDir)}</span>` : ''}`, `<button class="switch ${S.settings.autoScreenshots ? 'on' : ''}" data-s="shots" title="Save screenshots to Lightbox"></button>`),
  ) + '<p class="st-note">Screenshots move out of the Screenshots folder, so you keep one copy. Screenshots you already had stay where they are.</p>';
  if (id === 'hidden') return card(
    row('Hidden', S.vault.exists ? (S.vault.unlocked ? 'Unlocked. Locks after 5 minutes idle or when minimised.' : 'Locked.') : 'No password yet. You’ll set one the first time you hide something.',
      `<div class="st-btns">${S.vault.exists ? '<button class="btn" data-s="pw">Change Password…</button>' : ''}${S.vault.unlocked ? '<button class="btn" data-s="lock">Lock</button>' : ''}</div>`),
  ) + '<p class="st-note">Hidden items are encrypted. If you lose the password there’s no way to get them back.</p>';
  if (id === 'updates') return `<div id="upd-card">${updatesCard(st)}</div>`;
  if (id === 'shortcuts') return `<div class="st-card st-keys">${shortcutTable()}</div>`;
  if (id === 'help') return card(
    row('How Lightbox works', 'A short guide to every part of the app, in plain words.', '<button class="btn primary" data-s="help">Open Help</button>'),
  ) + `<div class="st-links">${TOPICS.filter(t => t[0] !== 'keys').map(([tid, t]) => `<button data-help="${tid}">${t}<span>›</span></button>`).join('')}</div>`;
  return '';
}

async function openSettings(section) {
  const [st, theme] = await Promise.all([window.lb.settings(), window.lb.theme ? window.lb.theme().catch(() => null) : null]);
  let cur = SECTIONS.some(s => s[0] === section) ? section : (S.settingsTab || 'general');
  const m = modal(`<div class="st-side">
      <div class="st-head">Settings</div>
      <nav class="st-nav">${SECTIONS.map(([sid, t, ic]) => `<button class="nav" data-sec="${sid}">${stIcon(ic)}<span>${t}</span></button>`).join('')}</nav>
    </div>
    <div class="st-main">
      <button class="st-close" data-cancel title="Close (Esc)">${icon('x')}</button>
      <h2 id="st-title"></h2>
      <div id="st-pane"></div>
    </div>`, true);
  const box = $('.box', m);
  box.classList.add('settings');
  const show = (sid) => {
    cur = S.settingsTab = sid;
    for (const b of $$('[data-sec]', box)) b.classList.toggle('on', b.dataset.sec === sid);
    $('#st-title').textContent = SECTIONS.find(s => s[0] === sid)[1];
    $('#st-pane').innerHTML = settingsPane(sid, st, theme);
    $('.st-main', box).scrollTop = 0;
    if (sid === 'backups') renderBackupList();
    if (sid === 'watch') renderWatchList();
  };
  show(cur);
  $('[data-cancel]', box).onclick = closeModal;
  box.onclick = async (e) => {
    const sec = e.target.closest('[data-sec]')?.dataset.sec;
    if (sec) return show(sec);
    const th = e.target.closest('[data-theme]');
    if (th && theme) {
      theme.theme = th.dataset.theme;
      for (const b of $$('[data-theme]', box)) b.classList.toggle('on', b === th);
      return window.lb.setTheme({ theme: theme.theme });
    }
    const h = e.target.closest('[data-help]')?.dataset.help;
    if (h) return help(h, () => openSettings('help'));
    const s = e.target.closest('[data-s]')?.dataset.s;
    if (s === 'move') { S.settings.moveImports = !S.settings.moveImports; await window.lb.setSettings({ moveImports: S.settings.moveImports }); e.target.classList.toggle('on', S.settings.moveImports); }
    if (s === 'shots' || s === 'pick') {
      const key = s === 'shots' ? 'autoScreenshots' : 'pickFromLightbox';
      const on = !e.target.classList.contains('on');
      try {
        await window.lb.setSettings({ [key]: on });
        S.settings[key] = on;
        e.target.classList.toggle('on', on);
        if (s === 'shots') toast(on ? 'New screenshots will go straight into your library.' : 'New screenshots will stay in your Screenshots folder.');
        else toast(on ? 'Lightbox will show when you pick photos in other apps.' : 'Lightbox won’t show when you pick photos in other apps.');
      } catch (err) { toast(errText(err)); }
    }
    const gl = e.target.closest('[data-glass]');
    if (gl && theme) {
      theme.glass = gl.dataset.glass === '1';
      for (const b of $$('[data-glass]', box)) b.classList.toggle('on', b === gl);
      return window.lb.setTheme({ glass: theme.glass });
    }
    if (s === 'lock') { applyVault(await window.lb.vaultLock()); closeModal(); render(); }
    if (s === 'switch') {
      try {
        const snap = await window.lb.chooseLibrary();
        if (snap) { closeModal(); load(snap); toast('Switched library'); }
      } catch (err) { toast(errText(err), null, null, 8000); } // the current library stays open
    }
    if (s === 'pw') changePassword();
    if (s === 'update') updateSheet(() => openSettings('updates'));
    if (s === 'upd-check') {
      S.updChecked = Date.now();
      S.update = { ...S.update, status: 'checking' };
      $('#upd-card').innerHTML = updatesCard();
      await window.lb.updateCheck();
      if ($('#upd-card')) $('#upd-card').innerHTML = updatesCard();
    }
    if (s === 'help') help(null, () => openSettings('help'));
    if (s === 'smart') {
      const on = !e.target.classList.contains('on');
      e.target.classList.toggle('on', on);
      S.smart = await window.lb.smartSet(on);
      $('#smart-line').textContent = smartLine();
      if (!on) { S.sem = null; S.cleanup = null; updateCleanupCount(); render({ scroll: 'keep', keepSel: true }); }
    }
    if (s === 'bk-add') addBackup();
    if (s === 'watch-add') {
      const dir = await window.lb.pickFolder();
      if (dir) await addWatch(dir);
    }
    const wt = e.target.closest('[data-wt]');
    if (wt) {
      if (wt.dataset.wt === 'downloads') await addWatch(wt.dataset.dir);
      if (wt.dataset.wt === 'remove') { await window.lb.watchRemove(wt.closest('.bk').dataset.dir); renderWatchList(); }
    }
    const bk = e.target.closest('[data-bk]');
    if (bk) {
      const id = bk.closest('.bk').dataset.id;
      const b = S.backups.find(x => x.id === id);
      if (bk.dataset.bk === 'run') window.lb.backupRun(id);
      if (bk.dataset.bk === 'show') window.lb.backupReveal(id);
      if (bk.dataset.bk === 'remove') {
        const ok = await confirmBox('Stop backing up here?', 'The files already backed up stay on the drive. Delete them yourself if you don’t need them.', 'Remove');
        if (ok) await window.lb.backupRemove(id);
        openSettings('backups');
      }
      if (bk.dataset.bk === 'auto') window.lb.backupSet(id, { auto: !b.auto });
    }
  };
  S.backups = await window.lb.backupList();
  renderBackupList();
}

function help(topic, back) { openHelp({ modal, close: closeModal, back, topic }); }

const KIND = {
  full: ['Full copy', 'drive'],
  small: ['Compressed · Small', 'backup'],
  tiny: ['Compressed · Tiny', 'backup'],
};

// D:\…\Backups\Lightbox Photos (Small): the drive and the end are the parts that matter.
function shortPath(p) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length <= 3 ? p : [parts[0], '…', ...parts.slice(-2)].join('\\');
}

async function addWatch(dir) {
  try { await window.lb.watchAdd(dir); } catch (err) { toast(errText(err)); }
  renderWatchList();
}

async function renderWatchList() {
  const { folders, downloads } = await window.lb.watchList();
  const el = $('#watch-list');
  if (!el) return;
  const rows = folders.map(w => `<div class="bk" data-dir="${esc(w.dir)}">${icon('folder')}
      <div class="t"><b>${esc(w.dir.split(/[\\/]/).filter(Boolean).pop() || w.dir)}</b><small title="${esc(w.dir)}">${esc(shortPath(w.dir))}</small>${w.ok ? '' : '<small>Can’t find this folder right now. It’s picked up again when it’s back.</small>'}</div>
      <button class="icon-btn" data-wt="remove" title="Stop watching this folder">${icon('x')}</button></div>`).join('');
  const hasDownloads = folders.some(w => w.dir.toLowerCase() === downloads.toLowerCase());
  const suggest = hasDownloads ? '' : `<div class="bk" data-dir="">${icon('download')}
      <div class="t"><b>Downloads</b><small title="${esc(downloads)}">${esc(shortPath(downloads))}</small></div>
      <button class="btn" data-wt="downloads" data-dir="${esc(downloads)}">Add Downloads</button></div>`;
  el.innerHTML = rows + suggest || '';
}

function renderBackupList() {
  const el = $('#bk-list');
  if (!el) return;
  el.innerHTML = S.backups.map(b => {
    let status;
    if (b.running) status = `Backing up · ${b.running.done.toLocaleString()} of ${b.running.total.toLocaleString()}`;
    else if (b.queued) status = 'Waiting to start…';
    else if (!b.reachable) status = 'Drive not connected. Plug it in and it backs up by itself.';
    else if (b.error) status = `<span class="err-t">${esc(b.error)}</span>`;
    else if (b.last) status = `Backed up ${fmt.ago(b.last)} · ${(b.count || 0).toLocaleString()} items · ${fmt.size(b.size || 0)}`;
    else status = 'Not backed up yet';
    return `<div class="bk" data-id="${b.id}">${icon(KIND[b.kind][1])}
      <div class="t"><b>${KIND[b.kind][0]}</b><small title="${esc(b.dir)}">${esc(shortPath(b.dir))}</small><small${b.error && !b.running ? ' class="err-t"' : ''}>${b.error && !b.running ? esc(b.error) : status}</small></div>
      ${b.reachable && !b.running && !b.queued ? '<button class="btn" data-bk="run">Back Up Now</button>' : ''}
      ${b.reachable ? '<button class="btn" data-bk="show">Show</button>' : ''}
      <button class="icon-btn" data-bk="remove" title="Remove this backup">${icon('x')}</button></div>`;
  }).join('') || '<small class="p" style="margin-top:8px;display:block;color:var(--fg-3)">No backups yet.</small>';
}

async function addBackup() {
  const est = await window.lb.backupEstimate();
  let pick = null, kind = 'full';
  const m = modal(`<h2>Add a backup</h2><p>Pick where to keep it, like an external drive or a pendrive.</p>
    <div class="pick-row"><span id="bk-dir">No folder chosen</span><button class="btn" id="bk-pick">Choose…</button></div>
    <div class="warn" id="bk-warn"></div>
    <div class="kinds">
      <button class="kind on" data-k="full"><span class="dot"></span><span><b>Full copy</b><small>Every original exactly as it is, plus albums, edits and Hidden (still locked). Open it in Lightbox to get everything back. <em>About ${fmt.size(est.full)}</em></small></span></button>
      <button class="kind" data-k="small"><span class="dot"></span><span><b>Compressed · Small</b><small>Sharp JPEG photos and 1080p MP4 videos, in year and month folders. Opens on any phone, TV or computer. <em>About ${fmt.size(est.small)}</em></small></span></button>
      <button class="kind" data-k="tiny"><span class="dot"></span><span><b>Compressed · Tiny</b><small>Much smaller: 1600 px photos and 720p videos. Good for fitting everything on a pendrive or sending to family. <em>About ${fmt.size(est.tiny)}</em></small></span></button>
    </div>
    <p style="font-size:12px;margin:0">Compressed copies skip Hidden and Recently Deleted. Nothing is ever deleted from a backup.</p>
    <div class="err" id="bk-err"></div>
    <div class="row"><button class="btn" data-cancel>Cancel</button><button class="btn primary" id="bk-go" disabled>Start Backup</button></div>`, true);
  const warn = () => {
    const w = [];
    if (pick?.sameDrive) w.push('This is the same drive as your library. If the drive fails you lose both, so another drive is safer.');
    if (pick?.free != null && pick.free < est[kind]) w.push(`Only ${fmt.size(pick.free)} free here, and this needs about ${fmt.size(est[kind])}.`);
    $('#bk-warn').textContent = w.join(' ');
  };
  $('#bk-pick').onclick = async () => {
    const r = await window.lb.backupPick();
    if (!r) return;
    pick = r;
    $('#bk-dir').textContent = r.dir + (r.free != null ? ` · ${fmt.size(r.free)} free` : '');
    $('#bk-go').disabled = false;
    warn();
  };
  for (const k of $$('.kind', m)) k.onclick = () => { kind = k.dataset.k; for (const x of $$('.kind', m)) x.classList.toggle('on', x === k); warn(); };
  $('[data-cancel]', m).onclick = () => openSettings('backups');
  $('#bk-go').onclick = async () => {
    try {
      await window.lb.backupAdd(pick.dir, kind);
      toast('Backup started. You can keep using Lightbox.');
      openSettings('backups');
    } catch (err) { $('#bk-err').textContent = errText(err); }
  };
}

function changePassword() {
  const m = modal(`<h2>Change Hidden password</h2><p>Everything in Hidden is re-encrypted with the new one.</p><form>
    <input type="password" id="c-old" placeholder="Current password">
    <input type="password" id="c-1" placeholder="New password"><input type="password" id="c-2" placeholder="New password again">
    <div class="err" id="c-err"></div><div class="row"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">Change</button></div></form>`);
  $('#c-old').focus();
  $('[data-cancel]', m).onclick = () => openSettings('hidden');
  $('form', m).onsubmit = async (e) => {
    e.preventDefault();
    const o = $('#c-old').value, a = $('#c-1').value;
    if (a.length < 8) return ($('#c-err').textContent = 'Use at least 8 characters.');
    if (a !== $('#c-2').value) return ($('#c-err').textContent = 'The new passwords don’t match.');
    const btns = $$('.row button', m);
    // Every hidden file is encrypted again, which takes a while for a big Hidden. Show how far it is.
    const stop = window.lb.onVaultProgress(p => { $('#c-err').style.color = 'var(--fg-2)'; $('#c-err').textContent = `Re-encrypting · ${p.done.toLocaleString()} of ${p.total.toLocaleString()}`; });
    try {
      if (!S.vault.unlocked) { const r = await window.lb.vaultUnlock(o); if (!r.ok) return ($('#c-err').textContent = 'The current password is wrong.'); applyVault(r); }
      for (const b of btns) b.disabled = true;
      await window.lb.vaultPassword(o, a);
      openSettings('hidden');
      toast('Password changed');
    } catch (err) {
      $('#c-err').style.color = '';
      $('#c-err').textContent = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    } finally { stop(); for (const b of btns) b.disabled = false; }
  };
}
$('#settings-btn').onclick = () => openSettings();
// Tips opens Help at What's new. The dot shows after an update until Tips is opened once.
$('#tips-btn').onclick = () => { $('.tips-dot').hidden = true; if (S.settings.version) localStorage.setItem('tipsSeen', S.settings.version); help('new'); };

// The sidebar row for updates: hidden unless one is downloading or ready.
function renderUpdate(s) {
  S.update = s;
  const btn = $('#update-btn');
  const live = ['available', 'downloading', 'ready'].includes(s.status);
  const ready = s.status === 'ready';
  btn.hidden = !live;
  btn.classList.toggle('ready', ready);
  $('#u-text').textContent = ready ? 'Update ready' : 'Downloading update';
  $('#u-bar').hidden = ready || !live;
  $('#u-fill').style.width = (s.percent || 0) + '%';
  $('.upd-dot').hidden = !ready;
  const card = $('#upd-card');
  if (card) card.innerHTML = updatesCard();
  btn.title = ready ? `Lightbox ${s.version} is ready. Click to restart.` : `Downloading Lightbox ${s.version || ''} · ${s.percent || 0}%`;
}
window.lb.updateState().then(renderUpdate);
window.lb.onUpdateState(renderUpdate);
$('#update-btn').onclick = () => {
  if (S.update?.status !== 'ready') return toast(`Still downloading · ${S.update?.percent || 0}%`);
  updateSheet();
};

// The sheet: what's new, and a restart that saves and checks the library first.
function updateSheet(back) {
  const u = S.update;
  const m = modal(`<h2>Lightbox ${esc(u.version || '')} is ready</h2>
    <div class="upd-notes">${esc(u.notes || 'No notes for this one.')}</div>
    <p>Your library is saved and checked before the update, and checked again after.</p>
    <div class="upd-err" ${u.error ? '' : 'hidden'}>${esc(u.error || '')}</div>
    <div class="row"><button class="btn" data-cancel>Later</button><button class="btn primary" data-ok>Restart Now</button></div>
    <div class="upd-wait" ${u.waiting ? '' : 'hidden'}>${esc(u.waiting || '')}</div>`);
  const later = $('[data-cancel]', m), go = $('[data-ok]', m), err = $('.upd-err', m), wait = $('.upd-wait', m);
  // Why it's holding on (an import or backup still running), live while the sheet is open.
  const off = window.lb.onUpdateState(s => {
    if (!go.isConnected) return off();
    wait.textContent = s.waiting || '';
    wait.hidden = !s.waiting;
  });
  const leave = () => { off(); closeModal(); back?.(); };
  later.onclick = leave;
  go.onclick = async () => {
    go.disabled = later.disabled = true;
    go.textContent = 'Saving your library…';
    err.hidden = true;
    let msg = null;
    try { msg = await window.lb.updateInstall(); } catch (e) { msg = errText(e); }
    later.disabled = false;
    if (msg) { go.disabled = false; go.textContent = 'Try Again'; err.textContent = msg; err.hidden = false; }
    else go.textContent = 'Restarting…';
  };
  go.focus();
}

// ---------------------------------------------------------------- keyboard & mouse

addEventListener('keydown', e => {
  if (e.key === 'F1') { e.preventDefault(); if (!$('#modal .box.help')) help(); return; }
  if (!$('#modal').hidden) { if (e.key === 'Escape') $('#modal [data-cancel]')?.click() ?? closeModal(); return; }
  if (!$('#menu').hidden) { if (e.key === 'Escape') closeMenu(); return; }
  const typing = e.target.closest?.('input, textarea');
  if (viewer.isOpen) { if (!typing && viewer.key(e)) return; return; }
  if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); if (!S.filter.on) action('filter'); else $('#f-q')?.focus(); return; }
  if (typing) { if (e.key === 'Escape') e.target.blur(); return; }
  const sel = selected();
  const k = e.key;
  if (e.ctrlKey && ['1', '2', '3'].includes(k)) { e.preventDefault(); return setView('library', { scale: ['years', 'months', 'all'][+k - 1] }); }
  if (e.ctrlKey && (k === '=' || k === '+')) { e.preventDefault(); return grid.zoom(1); }
  if (e.ctrlKey && k === '-') { e.preventDefault(); return grid.zoom(-1); }
  if (e.ctrlKey && k.toLowerCase() === 'a') { e.preventDefault(); return grid.selectAll(); }
  if (e.ctrlKey && k.toLowerCase() === 'i') { e.preventDefault(); return importFolder(); }
  if (e.ctrlKey && k.toLowerCase() === 'n') { e.preventDefault(); return newAlbum(sel.filter(id => S.items.has(id))); }
  if (!grid.active) return;
  if (k === 'Escape') { if (sel.length) grid.select([]); else if (S.filter.on) action('filter'); return; }
  if (k === 'ArrowRight') { e.preventDefault(); return grid.move(1, 0, e.shiftKey); }
  if (k === 'ArrowLeft') { e.preventDefault(); return grid.move(-1, 0, e.shiftKey); }
  if (k === 'ArrowDown') { e.preventDefault(); return grid.move(0, 1, e.shiftKey); }
  if (k === 'ArrowUp') { e.preventDefault(); return grid.move(0, -1, e.shiftKey); }
  if (S.view.startsWith('import')) { if (k === 'Enter' && sel.length) runImport(sel); return; }
  if (!sel.length) return;
  if (k === ' ' || k === 'Enter') { e.preventDefault(); return openViewer(grid.lead && grid.sel.has(grid.lead) ? grid.lead : sel[0]); }
  if (k === '.') return toggleFav(sel);
  if (k === 'Delete' || k === 'Backspace') return removeItems(sel);
  if (e.ctrlKey && k.toLowerCase() === 'l') { e.preventDefault(); return S.view === 'hidden' ? unhide(sel) : hide(sel); }
  if (k.toLowerCase() === 'r' && !e.ctrlKey) return rotate(sel, e.shiftKey ? 90 : -90);
  if (k.toLowerCase() === 'i') { openViewer(sel[0]); viewer.togglePanel(true); }
});

let wheelAcc = 0;
scroller.addEventListener('wheel', e => {
  if (!e.ctrlKey || !grid.active) return;
  e.preventDefault();
  wheelAcc += e.deltaY;
  if (Math.abs(wheelAcc) > 40) { grid.zoom(wheelAcc < 0 ? 1 : -1, e.clientY); wheelAcc = 0; }
}, { passive: false });

// ---------------------------------------------------------------- live updates from the main process

window.lb.onAdded(items => { for (const i of items) S.items.set(i.id, i); refreshAfterChange(items.map(i => i.id)); });
window.lb.onChanged(items => {
  for (const i of items) { const old = S.items.get(i.id); S.items.set(i.id, i); if (old?._vt) i._vt = true; if (old?.noThumb && !i.noThumb) grid.reloadThumb(i.id); }
  refreshAfterChange(items.map(i => i.id));
  if (viewer.isOpen && items.some(i => i.id === viewer.item?.id)) {
    const cur = S.items.get(viewer.item.id);
    const old = viewer.item;
    viewer.list[viewer.i] = cur;
    if (cur.rot !== old.rot) viewer.redraw(); else viewer.update();
  }
});
window.lb.onRemoved(ids => { for (const id of ids) S.items.delete(id); refreshAfterChange(ids); });
window.lb.onAlbums(albums => { S.albums = albums; renderAlbums(); if (S.view.startsWith('album:')) queueRender(); });
window.lb.onDevices(list => {
  const before = new Set(S.devices.map(d => d.id));
  S.devices = list;
  renderDevices();
  const fresh = list.find(d => !before.has(d.id));
  if (fresh && loaded) toast(`${fresh.name} connected`, 'Import', () => openDevice(fresh), 8000);
  if (S.imp && S.view.startsWith('import') && S.imp.src.kind !== 'folder' && !list.some(d => d.id === S.imp.src.id)) { toast(`${S.imp.src.name} was disconnected`); setView('library'); }
});

function refreshAfterChange(ids) {
  if (S.view.startsWith('import') || (S.view === 'hidden' && !S.vault.unlocked)) return;
  if (S.view === 'cleanup') { updateCleanupCount(); return queueRender(); }
  grid.refresh(ids);
  queueRender();
  renderAlbums();
}


// ---------------------------------------------------------------- start

let loaded = false;
function load(snap) {
  S.items = new Map(snap.items.map(i => [i.id, i]));
  S.albums = snap.albums;
  S.root = snap.root;
  if (snap.devices) S.devices = snap.devices;
  renderAlbums();
  renderDevices();
  if (S.view.startsWith('album:') && !S.albums.some(a => 'album:' + a.id === S.view)) S.view = 'library';
  render({ scroll: 'bottom' });
}

// After an update: the library was checked. Once, when the window opens or when the check ends.
let checkedShown = false;
function showChecked(r) {
  if (!r || r.quiet || checkedShown) return;
  checkedShown = true;
  const n = (x) => x.toLocaleString();
  const head = `Updated to Lightbox ${r.to}.`;
  const lost = r.missing ? `${n(r.missing)} couldn’t be found on disk` : '';
  const text = r.restored
    ? `${head} The library list came up short after the update, so Lightbox restored it from just before. ${n(r.items)} photos${lost ? `, ${lost}` : ', all there'}.`
    : lost ? `${head} Your library is checked: ${n(r.items)} photos, but ${lost}.`
      : `${head} Your library is checked: ${n(r.items)} photos, all there.`;
  const found = r.adopted ? ` ${n(r.adopted)} photo${r.adopted === 1 ? ' that was' : 's that were'} missing from the list ${r.adopted === 1 ? 'was' : 'were'} found and added back.` : '';
  // A list of the missing files is in update-check.log. It stays up until closed when something is missing.
  if (r.missing) toast(text + found, 'Show List', () => window.lb.revealSource(r.log), 0);
  else toast(text + found, 'OK', () => {}, 12000);
}
window.lb.onLibraryChecked(showChecked);
// Photos an interrupted import left behind were found and added. One quiet line.
window.lb.onAdopted(r => toast(`Found ${r.added.toLocaleString()} photo${r.added === 1 ? '' : 's'} from an import that didn’t finish.`, 'OK', () => {}, 8000));

// What to tell the person when the library index had to be recovered. Stays up until they close it.
function indexNote(snap) {
  const n = (x) => x.toLocaleString();
  const unreadable = snap.skipped ? ` ${n(snap.skipped)} file${snap.skipped === 1 ? '' : 's'} couldn’t be read.` : '';
  if (snap.restored) {
    const r = snap.restored;
    const when = new Date(r.time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
    const found = r.reconciled ? ` ${n(r.reconciled)} newer photo${r.reconciled === 1 ? ' was' : 's were'} found in your library and added.` : '';
    const state = r.missing ? `${n(r.items - r.missing)} photos are there. ${n(r.missing)} couldn’t be found on disk.` : `All ${n(r.items)} photos are there.`;
    return `Your library index was damaged, so Lightbox restored it from ${when}. ${state}${found}${unreadable}`;
  }
  if (snap.rebuilt) return `Your library index was damaged, so Lightbox rebuilt it from your photos. All ${n(snap.rebuilt)} are there. Albums need setting up again.${unreadable}`;
  if (snap.damaged) return 'Your library index couldn’t be read, and there were no photos to rebuild it from, so Lightbox started a fresh one. The old one was kept next to it as a copy.';
  return null;
}

// Shown instead of the library when it can't be opened: a drive that isn't plugged in, or a
// settings file that couldn't be read. The window always opens, so there's always a way out.
function showLibraryError(err) {
  S.libError = err;
  $('#app').classList.add('lib-error');
  const e = $('#empty');
  e.hidden = false;
  const where = err.path ? `<p class="path">${esc(err.path)}</p>` : '';
  const copy = err.copy ? `<p class="small">Your old settings file was kept as <span class="path">${esc(err.copy)}</span></p>` : '';
  // A library inside a folder that gets wiped (Lightbox's own folder is replaced on every update).
  // It hasn't been opened or touched. The person moves it, then points Lightbox at the new place.
  const risky = { install: 'inside Lightbox’s own folder. Every update replaces that folder, so your photos could be removed', settings: 'inside Lightbox’s settings folder, which is cleared when Lightbox is uninstalled', temp: 'in the Windows temp folder, which Windows clears out' }[err.reason];
  const kind = err.kind === 'location'
    ? { icon: 'folder', title: 'Your library isn’t in a safe place', text: `Your library is ${risky}. Lightbox hasn’t touched it. Move the library folder somewhere safe, like Pictures or another drive, then choose Find My Library and pick it.` }
    : err.kind === 'config'
      ? { icon: 'gear', title: 'Lightbox lost track of your library', text: err.message }
      : { icon: 'drive', title: 'Can’t find your library', text: err.message };
  e.innerHTML = `<div class="e lib-err">${icon(kind.icon)}
    <h2>${kind.title}</h2>
    <p>${esc(kind.text)}</p>${where}${copy}
    <div class="row">${err.kind === 'missing' ? '<button class="btn primary" data-le="retry">Try Again</button>' : ''}
    ${err.kind === 'location' ? '<button class="btn" data-le="show">Show Folder</button>' : ''}
    <button class="btn ${err.kind === 'missing' ? '' : 'primary'}" data-le="choose">Find My Library…</button></div>
    <div class="err" id="le-err"></div></div>`;
  e.onclick = async (ev) => {
    const a = ev.target.closest('[data-le]')?.dataset.le;
    if (!a) return;
    if (a === 'show') return window.lb.revealSource(err.path);
    try {
      const snap = a === 'retry' ? await window.lb.retryLibrary() : await window.lb.chooseLibrary();
      if (!snap) return;
      e.onclick = null;
      S.libError = null;
      $('#app').classList.remove('lib-error');
      start(snap);
    } catch (err2) {
      $('#le-err').textContent = a === 'retry' ? 'Still can’t reach it. Is the drive plugged in?' : errText(err2);
    }
  };
}

hydrateIcons();
async function start(first) {
  const snap0 = first || await window.lb.get();
  if (snap0.error) return showLibraryError(snap0.error);
  const [snap, vs, st, sm, bk] = await Promise.all([first ? snap0 : Promise.resolve(snap0), window.lb.vaultState(), window.lb.settings(), window.lb.smartStatus(), window.lb.backupList()]);
  S.settings.moveImports = st.moveImports;
  S.settings.autoScreenshots = !!st.autoScreenshots;
  S.settings.pickFromLightbox = st.pickFromLightbox !== false;
  S.settings.version = st.version;
  $('.tips-dot').hidden = !st.version || localStorage.getItem('tipsSeen') === st.version;
  S.backups = bk;
  applyVault(vs);
  load(snap);
  if (snap.importing) $('#progress').hidden = false;
  loaded = true;
  applySmart(sm);
  scroller.focus();
  const note = indexNote(snap);
  if (note) toast(note, 'OK', () => {}, 0);
  showChecked(snap.check);
}
start();

// Glass and theme live in the main process; the page only needs to know whether glass is on.
const applyTheme = (t) => document.documentElement.classList.toggle('glass', !!t?.glass);
window.lb.theme().then(applyTheme);
window.lb.onTheme(applyTheme);

// ---------------------------------------------------------------- sidebar hover

// One soft highlight that glides from row to row as the mouse moves, instead of each row
// lighting up on its own.
function hoverGlide(box) {
  const pill = document.createElement('div');
  pill.className = 'hover-pill';
  box.prepend(pill);
  let shown = false;
  box.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.nav');
    if (!row || !box.contains(row) || row.hidden) return;
    if (!shown) pill.classList.add('jump'); // appear in place, don't slide in from the last spot
    // Measured against the box, so rows inside album or device lists line up too.
    const r = row.getBoundingClientRect(), b = box.getBoundingClientRect();
    pill.style.transform = `translateY(${r.top - b.top + box.scrollTop}px)`;
    pill.style.height = r.height + 'px';
    pill.style.left = (r.left - b.left) + 'px';
    pill.style.width = r.width + 'px';
    pill.classList.add('on');
    if (!shown) { pill.offsetWidth; pill.classList.remove('jump'); shown = true; }
  });
  box.addEventListener('mouseleave', () => { pill.classList.remove('on'); shown = false; });
}
hoverGlide($('#nav'));
hoverGlide($('#side-foot'));
