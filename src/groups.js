// One item can stand for several files: a Live Photo (still + clip), a RAW + JPEG pair, a burst.
// The item that is shown lists its hidden parts (`live`, `raw`, and `burst`: a list of ids), and
// each part points back (`liveOf`, `rawOf`, `burstOf`). Everything that acts on an item acts on
// its parts too, so a new kind of group is added here and nowhere else.
const PARTS = ['live', 'raw', 'burst'];
const PART_OF = ['liveOf', 'rawOf', 'burstOf'];

// Ids of everything hidden behind `it`. A burst's `burst` is a list, the others are one id.
const partsOf = (it) => PARTS.flatMap(k => it?.[k] ?? []);
const isPart = (it) => PART_OF.some(k => it?.[k]);

// Makes burst member `id` the cover (the one shown). `get(id)` finds a record. Returns the records
// that changed, or [] if `id` is not a member. The old cover becomes a member, and the likes and
// title move to the new cover so they stay on what is shown. Albums are the caller's job.
function makeCover(get, id) {
  const m = get(id);
  const old = m?.burstOf ? get(m.burstOf) : null;
  if (!m || !old || !Array.isArray(old.burst) || !old.burst.includes(id)) return [];
  const rest = [old.id, ...old.burst.filter(x => x !== id)];
  for (const k of ['fav', 'title']) if (old[k] !== undefined) { m[k] = old[k]; delete old[k]; }
  delete old.burst;
  delete m.burstOf;
  m.burst = rest;
  const changed = [m];
  for (const rid of rest) {
    const r = get(rid);
    if (!r) continue;
    r.burstOf = id;
    delete r.burst;
    changed.push(r);
  }
  return changed;
}

module.exports = { PARTS, PART_OF, partsOf, isPart, makeCover };
