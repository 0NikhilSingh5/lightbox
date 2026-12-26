// Full-window viewer. Opens by growing the clicked thumbnail into place, and closes by
// shrinking back into the grid, so you never lose your spot.
import { icon } from './icons.js';

const EASE = 'cubic-bezier(.2,.8,.2,1)';
const $ = (s) => document.querySelector(s);

export class Viewer {
  constructor(opts) {
    this.o = opts;
    this.el = $('#viewer');
    this.stage = $('#v-stage');
    this.back = this.el.querySelector('.v-back');
    this.panel = $('#v-panel');
    this.box = null;
    this.list = [];
    this.i = 0;
    this.z = { s: 1, x: 0, y: 0 };
    this.isOpen = false;

    $('#v-close').onclick = () => this.close();
    $('#v-prev').onclick = () => this.go(-1);
    $('#v-next').onclick = () => this.go(1);
    $('#v-back5').onclick = () => this.skipVideo(-5);
    $('#v-fwd5').onclick = () => this.skipVideo(5);
    $('#v-fav').onclick = () => this.o.fav(this.item);
    $('#v-del').onclick = () => this.o.del(this.item);
    $('#v-info').onclick = () => this.togglePanel();
    $('#v-more').onclick = (e) => this.o.more(e, this.item);
    const live = $('#v-live');
    live.onmouseenter = () => this.playLive(true);
    live.onmouseleave = () => this.playLive(false);
    live.onclick = () => this.playLive(true);
    $('#v-raw').onclick = () => { this.showRaw = !this.showRaw; this.redraw(); };
    $('#v-cover').onclick = () => { if (this.sub) this.o.makeCover(this.sub); };
    $('#v-burst').onclick = (e) => {
      const b = e.target.closest('[data-id]');
      if (!b) return;
      this.sub = b.dataset.id === this.item?.id ? null : b.dataset.id;
      this.redraw();
    };

    this.stage.addEventListener('wheel', e => this.wheel(e), { passive: false });
    this.stage.addEventListener('dblclick', e => this.dbl(e));
    this.stage.addEventListener('pointerdown', e => this.down(e));
    this.stage.addEventListener('click', e => { if (e.target === this.stage && this.z.s === 1 && !this.dragged) this.close(); });
    this.el.addEventListener('mousemove', () => this.wake());
    this.el.addEventListener('contextmenu', e => { e.preventDefault(); if (this.item) this.o.more(e, this.item); });
    addEventListener('resize', () => { if (this.isOpen) this.fit(false); });
  }

  get item() { return this.list[this.i]; }

  // ---- geometry

  area() {
    const panel = this.el.classList.contains('panel-open') ? 300 : 0;
    // A burst keeps its strip of photos along the bottom.
    return { x: 0, y: 52, w: innerWidth - panel, h: innerHeight - 52 - 8 - (this.item?.burst ? 84 : 0) };
  }
  aspect(it) {
    const ar = it.ar || 1.5;
    return it.rot === 90 || it.rot === 270 ? 1 / ar : ar;
  }
  fitRect(it) {
    const a = this.area();
    const ar = this.aspect(it);
    const nat = it.w && it.h ? (it.rot === 90 || it.rot === 270 ? { w: it.h, h: it.w } : { w: it.w, h: it.h }) : null;
    let w = a.w - 16, h = w / ar;
    if (h > a.h) { h = a.h; w = h * ar; }
    // Don't blow small images up past their real size.
    if (nat && nat.w < w) { w = nat.w; h = w / ar; }
    return { left: a.x + (a.w - w) / 2, top: a.y + (a.h - h) / 2, width: w, height: h };
  }

  // ---- open / close

  open(list, i, fromRect) {
    this.list = list;
    this.i = i;
    this.showRaw = false;
    this.sub = null;
    this.isOpen = true;
    this.el.hidden = false;
    this.el.classList.remove('idle');
    this.z = { s: 1, x: 0, y: 0 };
    const it = this.item;
    const box = this.makeBox(it);
    const to = this.fitRect(it);
    this.setRect(box, to);
    this.stage.appendChild(box);
    this.box = box;
    this.update();
    if (fromRect) {
      const from = { left: fromRect.left, top: fromRect.top, width: fromRect.width, height: fromRect.height };
      box.animate([this.rectFrames(from), this.rectFrames(to)], { duration: 380, easing: EASE });
      this.back.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: 'ease-out' });
      for (const b of this.el.querySelectorAll('.v-bar, .v-nav, #v-skip')) b.animate([{ opacity: 0 }, { opacity: getComputedStyle(b).opacity }], { duration: 300 });
    } else {
      this.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
    }
    setTimeout(() => this.loadFull(box, it), fromRect ? 200 : 0);
    this.preload();
    this.wake();
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.playLive(false);
    const it = this.item;
    const box = this.box;
    box.querySelector('video')?.pause();
    const to = this.o.revealTile(it.id);
    const done = () => {
      this.el.hidden = true;
      this.stage.innerHTML = '';
      this.box = null;
      this.el.classList.remove('panel-open');
      this.o.closed?.(it.id);
    };
    if (to && this.z.s === 1) {
      const from = box.getBoundingClientRect();
      box.style.transform = '';
      box.querySelector('.inner').style.objectFit = 'cover';
      const a = box.animate([this.rectFrames(from), this.rectFrames(to)], { duration: 320, easing: EASE, fill: 'forwards' });
      this.back.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'forwards' });
      for (const b of this.el.querySelectorAll('.v-bar, .v-nav, #v-panel, #v-skip')) b.animate([{ opacity: getComputedStyle(b).opacity }, { opacity: 0 }], { duration: 180, fill: 'forwards' });
      a.onfinish = () => { done(); this.el.getAnimations({ subtree: true }).forEach(x => x.cancel()); };
    } else {
      this.el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180 }).onfinish = done;
    }
  }

  rectFrames(r) { return { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }; }
  setRect(box, r) { Object.assign(box.style, this.rectFrames(r)); }

  // ---- media

  makeBox(it) {
    const box = document.createElement('div');
    box.className = 'v-media';
    box.style.overflow = 'hidden';
    box.style.containerType = 'size';
    const rot = it.rot || 0;
    const inner = document.createElement('div');
    inner.className = 'inner';
    const turned = rot === 90 || rot === 270;
    Object.assign(inner.style, {
      position: 'absolute', left: '50%', top: '50%',
      width: turned ? '100cqh' : '100cqw', height: turned ? '100cqw' : '100cqh',
      transform: `translate(-50%, -50%) rotate(${rot}deg)`,
    });
    const thumb = new Image();
    thumb.src = this.o.thumbUrl(it);
    thumb.draggable = false;
    inner.appendChild(thumb);
    box.appendChild(inner);
    return box;
  }

  loadFull(box, it) {
    if (box !== this.box) return;
    const inner = box.querySelector('.inner');
    if (it.kind === 'video') {
      const url = this.o.mediaUrl(it);
      if (!url) return this.cantShow(box, it, 'This video format can’t play here.');
      const v = document.createElement('video');
      v.className = 'full ok';
      v.src = url;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      v.poster = this.o.thumbUrl(it);
      v.onerror = () => this.cantShow(box, it, 'This video can’t play here.');
      // Finished: stay paused on the last frame. The arrow keys then move to the next or previous item.
      v.addEventListener('ended', () => { v.pause(); this.wake(); });
      inner.appendChild(v);
      return;
    }
    const raw = this.showRaw && it.raw;
    const url = raw ? this.o.rawUrl(it) : this.o.fullUrl(this.shown(it));
    const img = new Image();
    img.className = 'full';
    img.draggable = false;
    img.decoding = 'async';
    img.src = url;
    img.decode().then(() => {
      if (box !== this.box && !box.isConnected) return;
      inner.appendChild(img);
      requestAnimationFrame(() => img.classList.add('ok'));
      if (!it.w && img.naturalWidth) this.o.learnSize?.(it, img.naturalWidth, img.naturalHeight);
    }).catch(() => { if (raw) this.rawFailed(box); });
    if (it.live) {
      const v = document.createElement('video');
      v.className = 'v-live';
      v.src = this.o.liveUrl(it);
      v.muted = false;
      v.playsInline = true;
      v.preload = 'auto';
      v.onended = () => v.classList.remove('on');
      inner.appendChild(v);
    }
  }

  // The burst photo being looked at: the cover, or the one picked in the strip.
  shown(it) {
    return this.sub ? (this.o.burstItems(it).find(x => x.id === this.sub) || it) : it;
  }

  // The strip of a burst's photos, and Make cover.
  burstStrip(it) {
    const el = $('#v-burst');
    const all = it.burst ? [it, ...this.o.burstItems(it)].sort((a, b) => a.taken - b.taken || (a.name < b.name ? -1 : 1)) : [];
    el.hidden = !all.length;
    const cur = this.sub || it.id;
    el.innerHTML = all.map(x => `<button class="${x.id === cur ? 'on' : ''}" data-id="${x.id}" title="${x.id === it.id ? 'Cover' : ''}"><img src="${this.o.thumbUrl(x)}" draggable="false">${x.id === it.id ? '<i>Cover</i>' : ''}</button>`).join('');
    $('#v-cover').hidden = !(this.sub && this.sub !== it.id);
  }

  // Windows had no preview for the RAW half. Say so, and the pill goes back to the JPEG.
  rawFailed(box) {
    if (box !== this.box) return;
    this.showRaw = false;
    this.update();
    const m = document.createElement('div');
    m.className = 'v-msg';
    m.innerHTML = '<div>Windows can’t show a preview of this RAW.<br><button class="btn">Back to the JPEG</button></div>';
    m.querySelector('button').onclick = () => this.redraw();
    box.appendChild(m);
  }

  cantShow(box, it, msg) {
    if (box.querySelector('.v-msg')) return;
    $('#v-skip').hidden = true;
    const m = document.createElement('div');
    m.className = 'v-msg';
    m.innerHTML = `<div>${msg}<br><button class="btn">Open in default app</button></div>`;
    m.querySelector('button').onclick = () => this.o.openExternal(it);
    box.appendChild(m);
  }

  playLive(on) {
    const v = this.box?.querySelector('.v-live');
    if (!v) return;
    if (on) { v.currentTime = 0; v.classList.add('on'); v.play().catch(() => {}); }
    else { v.pause(); v.classList.remove('on'); }
  }

  // ---- video: skipping 5 seconds, and the end of a video

  video() { return this.box?.querySelector('video.full') || null; }

  // True once the video has reached the end: it is paused there, and a fresh arrow press moves to
  // the next or previous item instead of seeking.
  finished(v) {
    return !!v && (v.ended || (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.05));
  }

  // Moves the video by `delta` seconds. Never before 0:00 and never past the end; landing on the
  // end pauses it there, finished. A finished video stays at the end if moved forward.
  skip(v, delta) {
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    const t = Math.max(0, Math.min(v.duration, v.currentTime + delta));
    v.currentTime = t;
    if (t >= v.duration && !v.paused) v.pause();
  }

  skipVideo(delta) {
    const v = this.video();
    if (!v) return;
    this.skip(v, delta);
    this.wake();
  }

  // Puts the 5-second buttons over the bottom of the video, just above the play bar.
  placeSkip() {
    const el = $('#v-skip');
    const it = this.item;
    if (!it || it.kind !== 'video' || !this.box || this.box.querySelector('.v-msg')) { el.hidden = true; return; }
    el.hidden = false;
    const r = this.fitRect(it);
    el.style.left = (r.left + r.width / 2) + 'px';
    el.style.top = (r.height < 190 ? r.top + r.height / 2 : r.top + r.height - 86) + 'px';
  }

  preload() {
    for (const d of [1, -1, 2]) {
      const it = this.list[this.i + d];
      if (it && it.kind === 'photo') { const im = new Image(); im.src = this.o.fullUrl(it); }
    }
  }

  // ---- navigation

  go(dir) {
    const n = this.i + dir;
    if (n < 0 || n >= this.list.length) {
      this.box?.animate([{ translate: '0' }, { translate: `${-dir * 18}px` }, { translate: '0' }], { duration: 240, easing: EASE });
      return;
    }
    this.show(n, dir);
  }

  show(n, dir = 1) {
    const old = this.box;
    old?.querySelector('video')?.pause();
    this.i = n;
    this.showRaw = false; // a RAW + JPEG pair always opens on the JPEG
    this.sub = null;      // and a burst on its cover
    this.z = { s: 1, x: 0, y: 0 };
    const it = this.item;
    const box = this.makeBox(it);
    this.setRect(box, this.fitRect(it));
    this.stage.appendChild(box);
    this.box = box;
    box.animate([{ opacity: 0, translate: `${dir * 50}px` }, { opacity: 1, translate: '0' }], { duration: 260, easing: EASE });
    if (old) old.animate([{ opacity: 1, translate: '0' }, { opacity: 0, translate: `${-dir * 50}px` }], { duration: 220, easing: EASE }).onfinish = () => old.remove();
    this.loadFull(box, it);
    this.update();
    this.preload();
    this.o.moved?.(it.id);
  }

  // Called when the list changes underneath (delete, unhide, edits).
  replaceList(list, preferId) {
    if (!this.isOpen) return;
    const cur = this.item?.id;
    const idx = list.findIndex(x => x.id === (preferId || cur));
    this.list = list;
    if (!list.length) { this.isOpen = false; this.el.hidden = true; this.stage.innerHTML = ''; this.box = null; this.o.closed?.(null); return; }
    if (idx >= 0 && list[idx].id === cur) { this.i = idx; this.update(); return; }
    this.show(Math.min(Math.max(0, idx >= 0 ? idx : this.i), list.length - 1), 1);
  }

  // Redraws the current item in place (after rotate or a date change).
  redraw() {
    if (!this.isOpen) return;
    const old = this.box;
    const box = this.makeBox(this.item);
    this.z = { s: 1, x: 0, y: 0 };
    this.setRect(box, this.fitRect(this.item));
    this.stage.appendChild(box);
    this.box = box;
    old?.remove();
    this.loadFull(box, this.item);
    this.update();
  }

  update() {
    const it = this.item;
    if (!it) return;
    const d = new Date(it.taken);
    $('#v-date').textContent = it.title || d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    $('#v-time').textContent = (it.title ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' · ' : '') +
      d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + `  ·  ${this.i + 1} of ${this.list.length}`;
    const fav = $('#v-fav');
    fav.innerHTML = icon(it.fav ? 'heartFill' : 'heart');
    fav.classList.toggle('on', !!it.fav);
    fav.hidden = !!it.deleted;
    $('#v-live').hidden = !it.live;
    this.burstStrip(it);
    const rp = $('#v-raw');
    rp.hidden = !it.raw;
    rp.classList.toggle('on', !!this.showRaw);
    rp.title = this.showRaw ? 'Showing the RAW. Click for the JPEG' : 'Showing the JPEG. Click for the RAW';
    $('#v-prev').disabled = this.i === 0;
    $('#v-next').disabled = this.i === this.list.length - 1;
    this.placeSkip();
    const del = $('#v-del');
    del.hidden = !!it.deleted;
    this.zoomLabel();
    if (this.el.classList.contains('panel-open')) this.o.panel(it, this.panel);
  }

  togglePanel(force) {
    const on = force ?? !this.el.classList.contains('panel-open');
    this.el.classList.toggle('panel-open', on);
    $('#v-info').classList.toggle('on', on);
    if (on) this.o.panel(this.item, this.panel);
    if (this.box) {
      const to = this.fitRect(this.item);
      this.z = { s: 1, x: 0, y: 0 };
      this.box.style.transform = '';
      const from = this.box.getBoundingClientRect();
      this.setRect(this.box, to);
      this.box.animate([this.rectFrames(from), this.rectFrames(to)], { duration: 300, easing: EASE });
      this.zoomLabel();
      this.placeSkip();
    }
  }

  fit(animate) {
    if (!this.box) return;
    this.z = { s: 1, x: 0, y: 0 };
    this.applyZoom(animate);
    this.setRect(this.box, this.fitRect(this.item));
    this.placeSkip();
  }

  // ---- zoom & pan (photos only)

  applyZoom(animate) {
    const { s, x, y } = this.z;
    const t = s === 1 ? '' : `translate(${x}px, ${y}px) scale(${s})`;
    if (animate) {
      const from = this.box.style.transform || 'none';
      this.box.animate([{ transform: from }, { transform: t || 'none' }], { duration: 220, easing: EASE });
    }
    this.box.style.transform = t;
    this.box.classList.toggle('zoomed', s > 1);
    this.zoomLabel();
  }

  zoomLabel() {
    const it = this.item;
    const lab = $('#v-zoom');
    if (!it || !this.box || this.z.s === 1 || !it.w) { lab.textContent = ''; return; }
    const shown = parseFloat(this.box.style.width) * this.z.s;
    const natural = it.rot === 90 || it.rot === 270 ? it.h : it.w;
    lab.textContent = Math.round(shown / natural * 100) + '%';
  }

  zoomAt(factor, cx, cy, animate) {
    if (!this.box || this.item.kind === 'video') return;
    const r = this.fitRect(this.item);
    const it = this.item;
    const natural = (it.rot === 90 || it.rot === 270 ? it.h : it.w) || r.width * 4;
    const max = Math.max(4, natural / r.width * 2);
    const s0 = this.z.s;
    const s1 = Math.max(1, Math.min(max, s0 * factor));
    if (s1 === s0) return;
    // Keep the point under the cursor still.
    const px = cx - r.left, py = cy - r.top;
    this.z.x = px - (px - this.z.x) * (s1 / s0);
    this.z.y = py - (py - this.z.y) * (s1 / s0);
    this.z.s = s1;
    if (s1 === 1) this.z.x = this.z.y = 0;
    this.clampPan();
    this.applyZoom(animate);
  }

  clampPan() {
    const r = this.fitRect(this.item);
    const a = this.area();
    const w = r.width * this.z.s, h = r.height * this.z.s;
    const clamp = (v, size, boxStart, areaStart, areaSize) => {
      const min = areaStart + areaSize - size - boxStart, max = areaStart - boxStart;
      if (size <= areaSize) return areaStart + (areaSize - size) / 2 - boxStart;
      return Math.max(min, Math.min(max, v));
    };
    if (this.z.s > 1) {
      this.z.x = clamp(this.z.x, w, r.left, a.x, a.w);
      this.z.y = clamp(this.z.y, h, r.top, a.y, a.h + 8);
    }
  }

  wheel(e) {
    e.preventDefault();
    if (this.item?.kind === 'video') return;
    if (!e.ctrlKey && this.z.s === 1 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5 && Math.abs(e.deltaX) > 30) {
      if (!this.swiped) { this.swiped = true; this.go(e.deltaX > 0 ? 1 : -1); setTimeout(() => (this.swiped = false), 450); }
      return;
    }
    const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0022));
    this.zoomAt(f, e.clientX, e.clientY, false);
  }

  dbl(e) {
    if (this.item?.kind === 'video') return;
    if (this.z.s > 1) { this.z = { s: 1, x: 0, y: 0 }; this.applyZoom(true); }
    else this.zoomAt(2.5, e.clientX, e.clientY, true);
  }

  down(e) {
    this.dragged = false;
    if (e.button !== 0 || this.z.s === 1 || !this.box || !this.box.contains(e.target)) return;
    const sx = e.clientX, sy = e.clientY, ox = this.z.x, oy = this.z.y;
    this.box.classList.add('panning');
    this.stage.setPointerCapture(e.pointerId);
    const move = (m) => {
      this.dragged = true;
      this.z.x = ox + m.clientX - sx;
      this.z.y = oy + m.clientY - sy;
      this.clampPan();
      this.box.style.transform = `translate(${this.z.x}px, ${this.z.y}px) scale(${this.z.s})`;
    };
    const up = () => {
      this.box?.classList.remove('panning');
      this.stage.removeEventListener('pointermove', move);
      this.stage.removeEventListener('pointerup', up);
    };
    this.stage.addEventListener('pointermove', move);
    this.stage.addEventListener('pointerup', up);
  }

  wake() {
    this.el.classList.remove('idle');
    clearTimeout(this.idleT);
    this.idleT = setTimeout(() => {
      if (this.isOpen && !this.el.classList.contains('panel-open') && !this.el.querySelector('.v-bar:hover, .v-nav:hover, #v-skip:hover')) this.el.classList.add('idle');
    }, 2600);
  }

  key(e) {
    if (!this.isOpen) return false;
    const vid = this.box?.querySelector('video.full');
    switch (e.key) {
      case 'Escape': this.z.s > 1 ? this.fit(true) : this.close(); break;
      case 'ArrowLeft': case 'ArrowRight': {
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        if (vid && !this.finished(vid)) this.skip(vid, dir * 5);
        else if (!vid || !e.repeat) this.go(dir); // once a video ends, only a fresh press moves on
        break;
      }
      case 'Home': this.show(0, -1); break;
      case 'End': this.show(this.list.length - 1, 1); break;
      case ' ':
        if (vid) vid.paused ? vid.play() : vid.pause(); else this.close();
        break;
      case '+': case '=': this.zoomAt(1.5, innerWidth / 2, innerHeight / 2, true); break;
      case '-': this.zoomAt(1 / 1.5, innerWidth / 2, innerHeight / 2, true); break;
      case '0': this.fit(true); break;
      case 'i': case 'I': this.togglePanel(); break;
      case '.': this.o.fav(this.item); break;
      case 'Delete': case 'Backspace': this.o.del(this.item); break;
      case 'r': case 'R': if (!e.ctrlKey) this.o.rotate?.(this.item, e.shiftKey ? 90 : -90); else return false; break;
      default: return false;
    }
    e.preventDefault();
    this.wake();
    return true;
  }
}
