// Renders src/renderer/icon.svg to PNGs and a multi-size .ico. Run: npx electron scripts/icons.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'src/renderer/icon.svg'), 'utf8');

function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(({ size, buf }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size; head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(buf.length, e + 8); head.writeUInt32LE(off, e + 12);
    off += buf.length;
  });
  return Buffer.concat([head, ...pngs.map(p => p.buf)]);
}

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL('data:text/html,<html><body></body></html>');
  const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
  const out = await w.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}';
    await img.decode();
    const res = {};
    for (const s of ${JSON.stringify(sizes)}) {
      const c = document.createElement('canvas'); c.width = c.height = s;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, s, s);
      res[s] = c.toDataURL('image/png').split(',')[1];
    }
    return res;
  })()`);
  const pngs = sizes.map(size => ({ size, buf: Buffer.from(out[size], 'base64') }));
  const png = s => pngs.find(p => p.size === s).buf;
  fs.writeFileSync(path.join(root, 'src/renderer/icon.png'), png(256));
  fs.writeFileSync(path.join(root, 'build/icon.png'), png(512));
  const i = ico(pngs.filter(p => p.size <= 256));
  fs.writeFileSync(path.join(root, 'src/renderer/icon.ico'), i);
  fs.writeFileSync(path.join(root, 'build/icon.ico'), i);
  console.log('icons written');
  app.quit();
});
