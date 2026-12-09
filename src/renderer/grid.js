// A virtual grid: only the tiles on screen exist in the DOM, so 50,000 photos scroll like 50.
// Zooming animates every visible tile from its old spot to its new one (FLIP), anchored on
// the tile under the cursor, so the photo you're looking at stays put.
export const SIZES = [64, 84, 108, 140, 180, 230, 300, 390, 500];
const GAP = 2;
const PAD = { left: 2, right: 2, bottom: 40 };
const BUFFER_ROWS = 3;

export class Grid {
  constructor(scroller, canvas, opts) {
    this.sc = scroller;
    this.cv = canvas;
    this.o = opts;
    this.list = [];
    this.index = new Map();
    this.nodes = new Map();
    this.sel = new Set();
    this.lead = null;      // last clicked id, for shift-click ranges and arrow keys
    this.sizeIdx = 5;
    this.top = 52;
    this.active = true;
    this.raf = 0;
    scroller.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => { if (this.active) { const a = this.anchor(); this.layout(); this.restore(a); } }).observe(scroller);
    canvas.addEventListener('click', e => this.click(e));
    canvas.addEventListener('dblclick', e => { const id = this.idAt(e); if (id) this.o.open(id); });
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const id = this.idAt(e);
      if (!id) return;
      if (!this.sel.has(id)) this.select([id], id);
      this.o.context(e, [...this.sel]);
    });
    canvas.addEventListener('dragstart', e => e.preventDefault());
  }

  get size() { return SIZES[this.sizeIdx]; }

  setList(list, { scroll = 'keep', keepSel = false } = {}) {
    const anchor = scroll === 'keep' ? this.anchor() : null;
    this.list = list;
    this.index = new Map(list.map((e, i) => [e.id, i]));
    if (!keepSel) this.sel.clear();
    else for (const id of [...this.sel]) if (!this.index.has(id)) this.sel.delete(id);
    for (const [id, el] of this.nodes) if (!this.index.has(id)) { el.remove(); this.nodes.delete(id); }
    this.layout();
    if (scroll === 'bottom') this.sc.scrollTop = this.sc.scrollHeight;
    else if (scroll === 'top') this.sc.scrollTop = 0;
    else if (anchor) this.restore(anchor);
    this.render();
    this.o.selection?.();
  }

  // Refreshes tiles for changed entries without moving anything.
  refresh(ids) {
    for (const id of ids) {
      const el = this.nodes.get(id);
      const i = this.index.get(id);
      if (el && i !== undefined) { el.remove(); this.nodes.delete(id); }
    }
    this.render();
  }

  reloadThumb(id) {
    const el = this.nodes.get(id);
    if (!el) return;
    const img = el.querySelector('img');
    if (img) { el.classList.remove('ok'); img.src = this.o.thumb(this.list[this.index.get(id)]) + (img.src.includes('?') ? '&' : '?') + 'r=' + Date.now(); }
  }

  layout() {
    const W = this.sc.clientWidth - PAD.left - PAD.right;
    this.cols = Math.max(1, Math.round((W + GAP) / (this.size + GAP)));
    this.tile = (W - (this.cols - 1) * GAP) / this.cols;
    this.pitch = this.tile + GAP;
    this.rows = Math.ceil(this.list.length / this.cols);
    this.height = this.top + this.rows * this.pitch + PAD.bottom;
    this.cv.style.height = this.height + 'px';
    this.cv.classList.toggle('small', this.tile < 90);
    for (const [id, el] of this.nodes) this.place(el, this.index.get(id));
  }

  pos(i) {
    const r = Math.floor(i / this.cols), c = i % this.cols;
    return { x: PAD.left + c * this.pitch, y: this.top + r * this.pitch };
  }

  place(el, i) {
    const { x, y } = this.pos(i);
    el.style.translate = `${x}px ${y}px`;
    el.style.width = el.style.height = this.tile + 'px';
    el.classList.toggle('small', this.tile < 90);
  }

  schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  visibleRange() {
    const t = this.sc.scrollTop - this.top;
    const h = this.sc.clientHeight;
    const r0 = Math.max(0, Math.floor(t / this.pitch) - BUFFER_ROWS);
    const r1 = Math.min(this.rows - 1, Math.ceil((t + h) / this.pitch) + BUFFER_ROWS);
    return [r0 * this.cols, Math.min(this.list.length, (r1 + 1) * this.cols)];
  }

  render() {
    if (!this.active) return;
    const [a, b] = this.visibleRange();
    const keep = new Set();
    const frag = document.createDocumentFragment();
    for (let i = a; i < b; i++) {
      const e = this.list[i];
      keep.add(e.id);
      let el = this.nodes.get(e.id);
      if (!el) {
        el = this.make(e);
        this.nodes.set(e.id, el);
        frag.appendChild(el);
      }
      this.place(el, i);
      el.classList.toggle('sel', this.sel.has(e.id));
    }
    if (frag.childNodes.length) this.cv.appendChild(frag);
    for (const [id, el] of this.nodes) if (!keep.has(id)) { el.remove(); this.nodes.delete(id); }
    this.o.scrolled?.(this.firstVisible(), this.lastVisible());
  }

  make(e) {
    const el = document.createElement('div');
    el.className = 'tile ' + (this.o.classes?.(e) || '');
    el.dataset.id = e.id;
    el.innerHTML = this.o.decorate?.(e) || '';
    const url = this.o.thumb(e);
    if (url) {
      const img = new Image();
      img.decoding = 'async';
      img.draggable = false;
      img.onload = () => {
        // The photo's shape, so whole-photo tiles can place the picture, its badges and the
        // selection on the photo itself, and morph between square and whole.
        const ar = img.naturalWidth / img.naturalHeight;
        if (ar > 0 && Number.isFinite(ar)) { el.style.setProperty('--ar', ar); el.classList.add(ar >= 1 ? 'land' : 'port'); }
        el.classList.add('ok');
      };
      img.onerror = () => this.o.thumbError?.(e, el);
      img.src = url;
      el.prepend(img);
    }
    return el;
  }

  firstVisible() {
    const i = Math.max(0, Math.floor((this.sc.scrollTop) / this.pitch) * this.cols);
    return this.list[Math.min(i, this.list.length - 1)];
  }
  lastVisible() {
    const i = Math.floor((this.sc.scrollTop + this.sc.clientHeight - this.top) / this.pitch) * this.cols + this.cols - 1;
    return this.list[Math.max(0, Math.min(i, this.list.length - 1))];
  }

  idAt(e) { return e.target.closest?.('.tile')?.dataset.id || null; }

  // Which entry sits at a point, and where it is on screen, so a zoom can keep it there.
  anchor(clientY) {
    if (!this.list.length || !this.pitch) return null;
    const rect = this.sc.getBoundingClientRect();
    const y = clientY === undefined ? this.sc.clientHeight / 2 : clientY - rect.top;
    const row = Math.max(0, Math.min(this.rows - 1, Math.floor((this.sc.scrollTop + y - this.top) / this.pitch)));
    const i = Math.min(this.list.length - 1, row * this.cols);
    return { id: this.list[i].id, offset: this.top + row * this.pitch - this.sc.scrollTop };
  }
  restore(a) {
    if (!a) return;
    const i = this.index.get(a.id);
    if (i === undefined) return;
    this.sc.scrollTop = this.pos(i).y - a.offset;
  }

  zoom(dir, clientY, animate = true) {
    const next = Math.max(0, Math.min(SIZES.length - 1, this.sizeIdx + dir));
    if (next === this.sizeIdx) return;
    this.setSize(next, clientY, animate);
  }

  setSize(idx, clientY, animate = true) {
    const before = new Map();
    if (animate) for (const [id, el] of this.nodes) before.set(id, el.getBoundingClientRect());
    const a = this.anchor(clientY);
    this.sizeIdx = idx;
    this.layout();
    this.restore(a);
    this.render();
    this.o.zoomed?.(idx);
    if (!animate) return;
    for (const [id, el] of this.nodes) {
      const b = before.get(id);
      const n = el.getBoundingClientRect();
      if (b && Math.abs(b.top - n.top) < innerHeight * 1.5) {
        el.animate([{ transform: `translate(${b.left - n.left}px, ${b.top - n.top}px) scale(${b.width / n.width})` }, { transform: 'none' }],
          { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' });
      } else {
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
      }
    }
  }

  scrollToId(id, where = 'center') {
    const i = this.index.get(id);
    if (i === undefined) return;
    const { y } = this.pos(i);
    const h = this.sc.clientHeight;
    const top = this.sc.scrollTop;
    if (where === 'ifneeded' && y >= top + this.top && y + this.tile <= top + h) return;
    this.sc.scrollTop = where === 'top' ? y - this.top : y - (h - this.tile) / 2;
    this.render();
  }

  rectOf(id) {
    const el = this.nodes.get(id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = this.sc.getBoundingClientRect();
    if (r.bottom < s.top + this.top || r.top > s.bottom) return null;
    return r;
  }
  elOf(id) { return this.nodes.get(id); }

  click(e) {
    const id = this.idAt(e);
    if (!id) { if (!e.ctrlKey && !e.shiftKey) this.select([]); return; }
    if (e.shiftKey && this.lead && this.index.has(this.lead)) {
      const a = this.index.get(this.lead), b = this.index.get(id);
      const range = this.list.slice(Math.min(a, b), Math.max(a, b) + 1).map(x => x.id);
      this.select(e.ctrlKey ? [...this.sel, ...range] : range, this.lead);
    } else if (e.ctrlKey) {
      const s = new Set(this.sel);
      s.has(id) ? s.delete(id) : s.add(id);
      this.select([...s], id);
    } else {
      this.select([id], id);
    }
  }

  select(ids, lead) {
    this.sel = new Set(ids);
    if (lead !== undefined) this.lead = lead;
    for (const [id, el] of this.nodes) el.classList.toggle('sel', this.sel.has(id));
    this.o.selection?.();
  }

  selectAll() { this.select(this.list.map(e => e.id)); }

  // Arrow keys move the selection like a file browser.
  move(dx, dy, extend) {
    if (!this.list.length) return;
    let i = this.lead && this.index.has(this.lead) ? this.index.get(this.lead) : -1;
    if (i < 0) i = this.index.get(this.firstVisible()?.id) ?? 0;
    else i = Math.max(0, Math.min(this.list.length - 1, i + dx + dy * this.cols));
    const id = this.list[i].id;
    if (extend) { this.sel.add(id); this.select([...this.sel], id); } else this.select([id], id);
    this.scrollToId(id, 'ifneeded');
  }
}
