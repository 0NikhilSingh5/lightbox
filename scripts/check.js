// Quick checks that run on every pull request, before anything reaches main:
//   1. every file in src/ parses (the main process as CommonJS, the window as ES modules)
//   2. every call the window makes through preload.js has a handler in main.js
// Run it with `npm run check`. It prints what failed and exits 1, or prints OK.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const src = path.join(root, 'src');
const fails = [];

function parses(file, esm) {
  const args = esm ? ['--input-type=module', '--check'] : ['--check', file];
  try {
    execFileSync(process.execPath, args, { input: esm ? fs.readFileSync(file) : undefined, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) {
    fails.push(`${path.relative(root, file)} doesn't parse:\n${String(e.stderr || e.message).trim()}`);
  }
}

for (const f of fs.readdirSync(src)) if (f.endsWith('.js')) parses(path.join(src, f), false);
for (const f of fs.readdirSync(path.join(src, 'renderer'))) if (f.endsWith('.js')) parses(path.join(src, 'renderer', f), true);

// Channels the window can call, and the ones main.js answers.
const preload = fs.readFileSync(path.join(src, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(src, 'main.js'), 'utf8');
const called = new Set([...preload.matchAll(/invoke\(\s*'([^']+)'/g)].map(m => m[1]));
const handled = new Set([...main.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map(m => m[1]));
for (const c of called) if (!handled.has(c)) fails.push(`preload.js calls '${c}', but main.js has no ipcMain.handle('${c}')`);

if (fails.length) {
  for (const f of fails) console.error('FAIL ' + f);
  process.exit(1);
}
console.log(`OK: ${fs.readdirSync(src).filter(f => f.endsWith('.js')).length + fs.readdirSync(path.join(src, 'renderer')).filter(f => f.endsWith('.js')).length} files parse, ${called.size} window calls all have a handler`);
