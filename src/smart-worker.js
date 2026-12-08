// Runs in a worker thread so the app never stutters while photos are being looked at.
//
// For each photo it works out three things from the grid thumbnail:
//   - a CLIP "meaning" vector, so text like "dog on a beach" can find it
//   - a 64-bit difference hash, which matches copies that were resized or re-saved
//   - a sharpness score, so the clearest shot in a burst can be kept
// Everything runs on this PC. The model is downloaded once from Hugging Face.
const { parentPort } = require('worker_threads');
const sharp = require('sharp');

sharp.cache(false);
sharp.concurrency(2);

const MODEL = 'Xenova/clip-vit-base-patch16';
let T, processor, vision, tokenizer, text, device;

// parts: 'all' to look at photos and search, 'text' to search only (much smaller).
async function init(cacheDir, parts) {
  T = await import('@huggingface/transformers');
  T.env.cacheDir = cacheDir;
  T.env.allowLocalModels = false;
  const sizes = new Map();
  const progress_callback = (p) => {
    if (p.status !== 'progress' || !/\.onnx$/.test(p.file || '')) return;
    sizes.set(p.file, [p.loaded || 0, p.total || 0]);
    let loaded = 0, total = 0;
    for (const [l, t] of sizes.values()) { loaded += l; total += t; }
    parentPort.postMessage({ type: 'download', loaded, total });
  };
  const load = async (dev) => {
    const opts = { device: dev, dtype: 'fp16', progress_callback };
    // Both at once, so the download progress knows the full size from the start.
    [vision, text] = await Promise.all([
      parts === 'text' ? null : T.CLIPVisionModelWithProjection.from_pretrained(MODEL, opts),
      T.CLIPTextModelWithProjection.from_pretrained(MODEL, opts),
    ]);
  };
  if (parts !== 'text') processor = await T.AutoProcessor.from_pretrained(MODEL, { progress_callback });
  tokenizer = await T.AutoTokenizer.from_pretrained(MODEL, { progress_callback });
  // DirectML runs on any DirectX 12 graphics card. Fall back to the CPU if there isn't one.
  // A search alone is a few words, quick on the processor and far lighter than starting the GPU.
  if (parts === 'text') { await load('cpu'); device = 'cpu'; return { device }; }
  try { await load('dml'); device = 'gpu'; } catch { await load('cpu'); device = 'cpu'; }
  return { device };
}

async function dhash(file) {
  const px = await sharp(file, { failOn: 'none' }).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let hi = 0, lo = 0;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const bit = px[y * 9 + x] > px[y * 9 + x + 1] ? 1 : 0;
      const n = y * 8 + x;
      if (n < 32) hi = (hi | (bit << n)) >>> 0; else lo = (lo | (bit << (n - 32))) >>> 0;
    }
  }
  return [hi, lo];
}

// Variance of the Laplacian: high when edges are crisp, low when blurry.
async function sharpness(file) {
  const px = await sharp(file, { failOn: 'none' }).greyscale().resize(512, 512, { fit: 'inside' })
    .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], offset: 128 }).raw().toBuffer();
  let sum = 0, sq = 0;
  for (let i = 0; i < px.length; i++) { sum += px[i]; sq += px[i] * px[i]; }
  const mean = sum / px.length;
  return sq / px.length - mean * mean;
}

async function rgb(file) {
  const { data, info } = await sharp(file, { failOn: 'none' }).removeAlpha().resize(256, 256, { fit: 'inside' })
    .raw().toBuffer({ resolveWithObject: true });
  return new T.RawImage(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), info.width, info.height, 3);
}

async function images(jobs) {
  const out = [];
  const ready = [];
  for (const j of jobs) {
    try {
      const [img, dh, sh] = await Promise.all([rgb(j.file), dhash(j.file), sharpness(j.file)]);
      ready.push({ id: j.id, img, dh, sh });
    } catch {
      out.push({ id: j.id, failed: true });
    }
  }
  if (ready.length) {
    const inputs = await processor(ready.map(r => r.img));
    const { image_embeds } = await vision(inputs);
    const v = image_embeds.normalize(2, -1);
    const dim = v.dims[1];
    for (let i = 0; i < ready.length; i++) {
      const r = ready[i];
      out.push({ id: r.id, vec: Float32Array.from(v.data.subarray(i * dim, (i + 1) * dim)), dh: r.dh, sh: r.sh });
    }
  }
  return out;
}

async function texts(list) {
  const t = tokenizer(list, { padding: true, truncation: true });
  const { text_embeds } = await text(t);
  const v = text_embeds.normalize(2, -1);
  const dim = v.dims[1];
  return list.map((_, i) => Float32Array.from(v.data.subarray(i * dim, (i + 1) * dim)));
}

parentPort.on('message', async (m) => {
  try {
    let result;
    if (m.cmd === 'init') result = await init(m.cacheDir, m.parts);
    else if (m.cmd === 'images') result = await images(m.jobs);
    else if (m.cmd === 'texts') result = await texts(m.list);
    parentPort.postMessage({ type: 'reply', n: m.n, result });
  } catch (e) {
    parentPort.postMessage({ type: 'reply', n: m.n, error: String(e?.message || e) });
  }
});
