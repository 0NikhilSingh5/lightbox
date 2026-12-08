// Reads creation time and duration from an MP4 / MOV file's "mvhd" box.
// Only touches the box headers, so it is fast even on multi-GB videos.
const fs = require('fs');

const EPOCH_1904 = Date.UTC(1904, 0, 1);

function readBoxes(fd, start, end, size) {
  const out = [];
  const head = Buffer.alloc(16);
  let pos = start;
  while (pos + 8 <= end) {
    if (fs.readSync(fd, head, 0, 16, pos) < 8) break;
    let len = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let hdr = 8;
    if (len === 1) { len = Number(head.readBigUInt64BE(8)); hdr = 16; }
    else if (len === 0) len = end - pos;
    if (len < hdr) break;
    out.push({ type, start: pos + hdr, end: Math.min(pos + len, end) });
    pos += len;
  }
  return out;
}

function videoMeta(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const moov = readBoxes(fd, 0, size).find(b => b.type === 'moov');
    if (!moov) return {};
    const mvhd = readBoxes(fd, moov.start, moov.end).find(b => b.type === 'mvhd');
    if (!mvhd) return {};
    const buf = Buffer.alloc(32);
    fs.readSync(fd, buf, 0, 32, mvhd.start);
    let created, scale, dur;
    if (buf[0] === 1) {
      created = Number(buf.readBigUInt64BE(4));
      scale = buf.readUInt32BE(20);
      dur = Number(buf.readBigUInt64BE(24));
    } else {
      created = buf.readUInt32BE(4);
      scale = buf.readUInt32BE(12);
      dur = buf.readUInt32BE(16);
    }
    const res = {};
    // Cameras that never set a clock write 0, and some write the unix epoch by mistake.
    const ms = EPOCH_1904 + created * 1000;
    if (created > 0 && ms > Date.UTC(1995, 0, 1) && ms < Date.now() + 86400000) res.taken = ms;
    if (scale > 0) res.duration = dur / scale;
    return res;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { videoMeta };
