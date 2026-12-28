#!/usr/bin/env node
// Reports raw and gzip sizes of a built dist folder against performance budgets.
// Usage: node scripts/size-report.mjs [dist-dir]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const KB = 1024;
const BUDGET_INITIAL_JS = 330 * KB;
const BUDGET_GLB = 250 * KB;
const BUDGET_FIRST_VIEW = Math.round(1.2 * 1024 * KB);

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] || path.join(here, '..', 'dist'));

if (!fs.existsSync(dist) || !fs.statSync(dist).isDirectory()) {
  console.error(`FAIL dist folder not found: ${dist}`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(dist).sort();
const entries = new Map();
for (const file of files) {
  const rel = path.relative(dist, file).split(path.sep).join('/');
  const raw = fs.readFileSync(file);
  const gzip = zlib.gzipSync(raw, { level: 9 }).length;
  entries.set(rel, { rel, raw: raw.length, gzip, data: raw });
}

function resolveAsset(fromRel, href) {
  const clean = href.split(/[?#]/)[0];
  if (!clean) return null;
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  const base = path.posix.dirname(fromRel);
  return path.posix.normalize(path.posix.join(base === '.' ? '' : base, clean));
}

// Entry script and explicit modulepreload links in index.html are eager.
const html = entries.get('index.html')?.data.toString('utf8') || '';
const entryScripts = [...html.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/gi)]
  .map((m) => resolveAsset('index.html', m[1]))
  .filter((rel) => rel && entries.has(rel));
const preloadHrefs = [];
for (const m of html.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["']/gi)) {
  const rel = resolveAsset('index.html', m[1]);
  if (rel && entries.has(rel)) preloadHrefs.push(rel);
}
for (const m of html.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']modulepreload["']/gi)) {
  const rel = resolveAsset('index.html', m[1]);
  if (rel && entries.has(rel) && !preloadHrefs.includes(rel)) preloadHrefs.push(rel);
}
const eager = new Set(entryScripts);

// Follow static ES module imports/exports from eager entry chunks; ignore import("...").
const staticImportPatterns = [
  /\bimport\s*\{[^}]*\}\s*from\s*["']([^"']+\.js)["']/g,
  /\bimport\s+\*\s+as\s+[\w$]+\s+from\s*["']([^"']+\.js)["']/g,
  /\bimport\s+[\w$]+\s+from\s*["']([^"']+\.js)["']/g,
  /\bimport\s+["']([^"']+\.js)["']/g,
  /\bexport\s*\{[^}]*\}\s*from\s*["']([^"']+\.js)["']/g,
  /\bexport\s*\*[^;]*?from\s*["']([^"']+\.js)["']/g,
];
function followStatic(start) {
  const queue = [...start];
  while (queue.length) {
    const rel = queue.shift();
    const entry = entries.get(rel);
    if (!entry || !rel.endsWith('.js')) continue;
    const text = entry.data.toString('utf8');
    for (const pattern of staticImportPatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const next = resolveAsset(rel, match[1]);
        if (next && entries.has(next) && !eager.has(next)) {
          eager.add(next);
          queue.push(next);
        }
      }
    }
  }
}
followStatic(eager);
const staticEager = new Set(eager);
for (const rel of preloadHrefs) {
  if (!eager.has(rel)) eager.add(rel);
}
followStatic(eager);

const eagerPreloadOfLazy = preloadHrefs.filter((rel) => !staticEager.has(rel));

const lazyJS = [...entries.keys()].filter((rel) => rel.endsWith('.js') && !eager.has(rel));
const glbs = [...entries.keys()].filter((rel) => rel.endsWith('.glb'));
const firstView = [...entries.keys()].filter((rel) => {
  if (rel.endsWith('.js') && !eager.has(rel)) return false;
  if (rel.endsWith('/lod1.glb') || rel === 'lod1.glb') return false;
  if (rel.endsWith('.pmtiles')) return false;
  if (rel.startsWith('data/dem/')) return false;
  // El tráfico va por zonas: la vista inicial pide el índice y la zona del centro (tests/traffic.test.ts).
  if (rel.startsWith('data/vida/') && !/\/(zonas|0_0)\.json$/.test(rel)) return false;
  // El navegador solo baja los subconjuntos de fuente con unicode-range en uso (español = latin).
  if (/-(cyrillic|greek|vietnamese|latin-ext)(-ext)?-.*\.woff2$/.test(rel)) return false;
  return true;
});

const gz = (list) => list.reduce((sum, rel) => sum + entries.get(rel).gzip, 0);
const raw = (list) => list.reduce((sum, rel) => sum + entries.get(rel).raw, 0);
const fmt = (n) => `${n} B (${(n / KB).toFixed(1)} KiB)`;
const pct = (n, budget) => `${(n / budget * 100).toFixed(1)}%`;

const rows = [...entries.values()];
console.log(`dist: ${dist}`);
console.log('asset\traw\tgzip\trole');
for (const row of rows) {
  const role = row.rel.endsWith('.glb')
    ? (row.rel.endsWith('lod1.glb') ? 'lazy GLB' : 'first-view GLB')
    : row.rel.endsWith('.js')
      ? (eager.has(row.rel) ? 'eager JS' : 'lazy JS')
      : firstView.includes(row.rel) ? 'first-view' : 'other';
  console.log(`${row.rel}\t${row.raw}\t${row.gzip}\t${role}`);
}

const checks = [];
function check(name, actual, budget) {
  const ok = actual <= budget;
  checks.push({ name, ok });
  console.log(`${ok ? 'OK' : 'FAIL'} ${name}: ${fmt(actual)} / ${fmt(budget)} (${pct(actual, budget)})`);
}

console.log('');
console.log(`eager JS chunks (${eager.size}): ${[...eager].join(', ')}`);
console.log(`lazy JS chunks (${lazyJS.length}): ${lazyJS.join(', ') || '(none)'}`);
console.log(`explicit modulepreload links: ${preloadHrefs.join(', ') || '(none)'}`);
if (eagerPreloadOfLazy.length) {
  console.log(`FAIL eager modulepreload targets lazy chunks: ${eagerPreloadOfLazy.join(', ')}`);
  checks.push({ name: 'eager preloads of lazy chunks', ok: false });
} else {
  console.log('OK no eager modulepreload for lazy chunks');
  checks.push({ name: 'eager preloads of lazy chunks', ok: true });
}
check('initial JS gzip', gz([...eager]), BUDGET_INITIAL_JS);
if (!glbs.length) {
  console.log('FAIL no GLB assets found');
  checks.push({ name: 'GLB assets present', ok: false });
} else {
  for (const rel of glbs) {
    check(`GLB ${rel}`, entries.get(rel).raw, BUDGET_GLB);
  }
}
check(`first-view data gzip (${firstView.length} assets; excludes lod1 GLBs, lazy JS, city.pmtiles, optional DEM tiles, other traffic zones)`,
  gz(firstView), BUDGET_FIRST_VIEW);
console.log(`info first-view raw=${raw(firstView)} gzip=${gz(firstView)} assets=${firstView.length}`);
console.log(`info eager-preload-of-lazy=${eagerPreloadOfLazy.length}`);

const failed = checks.filter((c) => !c.ok);
if (failed.length) {
  console.log(`\nSIZE REPORT FAIL (${failed.length} budget${failed.length === 1 ? '' : 's'})`);
  process.exit(1);
}
console.log('\nSIZE REPORT PASS');
