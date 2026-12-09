// One item can stand for several files: a Live Photo (still + clip), a RAW + JPEG pair.
// The item that is shown lists its hidden parts (`live`, `raw`), and each part points back
// (`liveOf`, `rawOf`). Everything that acts on an item acts on its parts too, so a new kind of
// group is added here and nowhere else.
const PARTS = ['live', 'raw'];
const PART_OF = ['liveOf', 'rawOf'];

const partsOf = (it) => PARTS.map(k => it?.[k]).filter(Boolean);
const isPart = (it) => PART_OF.some(k => it?.[k]);

module.exports = { PARTS, PART_OF, partsOf, isPart };
