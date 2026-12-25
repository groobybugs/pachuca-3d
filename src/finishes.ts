/**
 * Original procedural PBR material library for Centro Hidalgo facades and roofs.
 * Everything is drawn locally onto seeded CanvasTextures; no external assets.
 */

export interface WallStyleSpec {
  name: string;
  seed: number;
  base: string;
  trim: string;
  accent: string;
  style:
    | 'cantera'
    | 'ochre'
    | 'faded'
    | 'teal'
    | 'cream'
    | 'blush'
    | 'blue'
    | 'brick'
    | 'stone'
    | 'sage'
    | 'school'
    | 'health'
    | 'retail'
    | 'worship'
    | 'civic';
}

export interface RoofStyleSpec {
  name: string;
  seed: number;
  base: string;
  trim: string;
  accent: string;
  style: 'concrete' | 'clay' | 'zinc' | 'membrane' | 'gravel';
}

export const WALL_STYLES: readonly WallStyleSpec[] = [
  { name: 'cantera-ivory-arches', seed: 1103, base: '#ebe5d6', trim: '#d0c3aa', accent: '#425e6c', style: 'cantera' },
  { name: 'ochre-wrought-balconies', seed: 2207, base: '#e0cba6', trim: '#f1e7d2', accent: '#3c3833', style: 'ochre' },
  { name: 'faded-terracotta', seed: 3319, base: '#d39f83', trim: '#f0e6d6', accent: '#607a6d', style: 'faded' },
  { name: 'muted-teal-trim', seed: 4421, base: '#b4d2d0', trim: '#f4ecdb', accent: '#c07e65', style: 'teal' },
  { name: 'cream-arcade-shop', seed: 5531, base: '#ecd896', trim: '#cdb897', accent: '#b86e56', style: 'cream' },
  { name: 'blush-residential', seed: 6637, base: '#ebcac4', trim: '#faf1e5', accent: '#5c7871', style: 'blush' },
  { name: 'blue-stucco-store', seed: 7741, base: '#bdd4e2', trim: '#f5eee1', accent: '#c99162', style: 'blue' },
  { name: 'brick-varied-bond', seed: 8839, base: '#c8957c', trim: '#e6dcc9', accent: '#6d5247', style: 'brick' },
  { name: 'limestone-masonry', seed: 9941, base: '#bdbbb2', trim: '#b3a68f', accent: '#58798a', style: 'stone' },
  { name: 'sage-cafe-awning', seed: 10103, base: '#bfd1b4', trim: '#f4ecd8', accent: '#b06d58', style: 'sage' },
  { name: 'school-white-green-band', seed: 11213, base: '#f3f2ec', trim: '#e3e6dd', accent: '#4c8a5f', style: 'school' },
  { name: 'health-white-blue-band', seed: 12227, base: '#f4f7f8', trim: '#e1edf2', accent: '#8cc6e0', style: 'health' },
  { name: 'retail-grey-panels-glass', seed: 13219, base: '#d6d7d4', trim: '#c4c6c3', accent: '#b48a52', style: 'retail' },
  { name: 'worship-pale-cantera-arches', seed: 14221, base: '#e6ddcb', trim: '#d4c6ab', accent: '#7a684f', style: 'worship' },
  { name: 'civic-cantera-columns', seed: 15227, base: '#ded2ba', trim: '#cdbfa2', accent: '#5d564b', style: 'civic' },
] as const;

export const ROOF_STYLES: readonly RoofStyleSpec[] = [
  { name: 'warm-weathered-concrete', seed: 20101, base: '#cfc7b8', trim: '#b8ae9e', accent: '#9c9181', style: 'concrete' },
  { name: 'red-clay-tiles', seed: 21211, base: '#b98263', trim: '#c79d82', accent: '#966c57', style: 'clay' },
  { name: 'corrugated-zinc', seed: 22307, base: '#b3babb', trim: '#cdd3d0', accent: '#a07c64', style: 'zinc' },
  { name: 'waterproof-red', seed: 23417, base: '#b0705c', trim: '#9e6858', accent: '#c79582', style: 'membrane' },
  { name: 'washed-gravel-roof', seed: 24523, base: '#c1b9aa', trim: '#a79c8b', accent: '#d3c9b7', style: 'gravel' },
] as const;

/** Design-space coordinate system used by all vector drawing helpers (512 units). */
const SIZE = 512;
/** Actual canvas resolution; vector art is scaled to this size for fast generation. */
const TEX = 256;
/** Low-resolution periodic noise lattice, bilinearly upscaled for cheap broad mottling. */
const NOISE_FIELD = 48;

export function hashSeed(input: string | number): number {
  const text = String(input);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashInt(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Periodic bilinear value noise in [0,1]; tileable over normalized x,y in [0,1]. */
export function tileableNoise(x: number, y: number, period: number, seed: number): number {
  const px = ((x % 1) + 1) % 1 * period;
  const py = ((y % 1) + 1) % 1 * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = ((ix % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y0 = ((iy % period) + period) % period;
  const y1 = (y0 + 1) % period;
  const a = hashInt(x0, y0, seed);
  const b = hashInt(x1, y0, seed);
  const c = hashInt(x0, y1, seed);
  const d = hashInt(x1, y1, seed);
  const top = a + (b - a) * sx;
  const bot = c + (d - c) * sx;
  return top + (bot - top) * sy;
}

/** Seamless tileable fbm, useful for stucco, concrete and weathering. */
export function tileableFbm(x: number, y: number, seed: number, period = 4, octaves = 3): number {
  let sum = 0;
  let amp = 0.55;
  let norm = 0;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    sum += tileableNoise(x, y, p, seed + o * 977) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

export interface WallPalette {
  base: [number, number, number];
  trim: string;
  accent: string;
}

export function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function wallPalette(spec: WallStyleSpec): WallPalette {
  return { base: parseHex(spec.base), trim: spec.trim, accent: spec.accent };
}

export function textureRecipeStats(spec: WallStyleSpec | RoofStyleSpec): { seed: number; tone: number } {
  const rng = mulberry32(spec.seed);
  const a = rng();
  const b = rng();
  const c = rng();
  return { seed: spec.seed, tone: Number(((a + b + c) / 3).toFixed(6)) };
}

type Ctx = CanvasRenderingContext2D;

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function paintBase(ctx: Ctx, base: [number, number, number], seed: number, contrast = 11): void {
  const img = ctx.createImageData(TEX, TEX);
  const data = img.data;

  // Bake broad periodic mottling once on a tiny lattice, then bilinear-upscale.
  const field = new Float32Array(NOISE_FIELD * NOISE_FIELD);
  for (let fy = 0; fy < NOISE_FIELD; fy++) {
    for (let fx = 0; fx < NOISE_FIELD; fx++) {
      field[fy * NOISE_FIELD + fx] = tileableFbm(fx / NOISE_FIELD, fy / NOISE_FIELD, seed, 3, 2);
    }
  }
  const x0s = new Int32Array(TEX);
  const x1s = new Int32Array(TEX);
  const wxs = new Float32Array(TEX);
  for (let x = 0; x < TEX; x++) {
    const ux = (x / TEX) * NOISE_FIELD;
    const ix = Math.floor(ux);
    x0s[x] = ix % NOISE_FIELD;
    x1s[x] = (ix + 1) % NOISE_FIELD;
    wxs[x] = ux - ix;
  }

  // Inexpensive seeded speckle + grain replaces per-pixel fBm cost.
  const grain = mulberry32(seed ^ 0x9e3779b9);
  for (let y = 0; y < TEX; y++) {
    const uy = (y / TEX) * NOISE_FIELD;
    const iy = Math.floor(uy);
    const y0 = iy % NOISE_FIELD;
    const y1 = (iy + 1) % NOISE_FIELD;
    const wy = uy - iy;
    const row0 = y0 * NOISE_FIELD;
    const row1 = y1 * NOISE_FIELD;
    for (let x = 0; x < TEX; x++) {
      const xa = x0s[x];
      const xb = x1s[x];
      const wx = wxs[x];
      const top = field[row0 + xa] + (field[row0 + xb] - field[row0 + xa]) * wx;
      const bot = field[row1 + xa] + (field[row1 + xb] - field[row1 + xa]) * wx;
      const broad = top + (bot - top) * wy - 0.5;
      const fine = grain() - 0.5;
      const jitter = (grain() - 0.5) * 5;
      const delta = broad * contrast * 2.1 + fine * contrast * 0.55 + jitter;
      const warm = broad * 3.2;
      const i = (y * TEX + x) * 4;
      data[i] = clamp255(base[0] + delta + warm);
      data[i + 1] = clamp255(base[1] + delta * 0.95 - Math.abs(warm) * 0.2);
      data[i + 2] = clamp255(base[2] + delta * 0.85 - warm * 0.5);
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function pathArcWindow(ctx: Ctx, x: number, y: number, w: number, h: number, arched: boolean): void {
  ctx.beginPath();
  if (arched) {
    const r = w / 2;
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + r);
    ctx.arc(x + r, y + r, r, Math.PI, 0, false);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
  } else {
    ctx.rect(x, y, w, h);
  }
}

function roundedRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function wallWash(ctx: Ctx, rng: () => number, opts: { cool?: boolean; streaks?: number; patches?: number } = {}): void {
  // Broad soft daylight wash (top lighter, lower weathered).
  const grad = ctx.createLinearGradient(0, 0, 0, SIZE);
  grad.addColorStop(0, 'rgba(255,248,232,0.12)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0)');
  grad.addColorStop(1, opts.cool ? 'rgba(40,58,66,0.08)' : 'rgba(60,48,36,0.075)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, SIZE, SIZE);

  const patches = opts.patches ?? 10;
  for (let i = 0; i < patches; i++) {
    const x = rng() * SIZE;
    const y = rng() * SIZE;
    const r = 40 + rng() * 120;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const dark = rng() > 0.45;
    g.addColorStop(0, dark ? 'rgba(52,40,28,0.09)' : 'rgba(255,247,228,0.09)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  const streaks = opts.streaks ?? 26;
  for (let i = 0; i < streaks; i++) {
    const x = rng() * SIZE;
    const y = rng() * SIZE * 0.45;
    const len = 30 + rng() * 140;
    ctx.strokeStyle = rng() > 0.5 ? 'rgba(45,35,24,0.045)' : 'rgba(255,248,230,0.05)';
    ctx.lineWidth = 0.7 + rng() * 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + (rng() - 0.5) * 8, y + len / 2, x + (rng() - 0.5) * 12, y + len);
    ctx.stroke();
  }
  for (let i = 0; i < 520; i++) {
    const light = rng() > 0.5;
    ctx.fillStyle = light ? 'rgba(255,250,236,0.055)' : 'rgba(45,35,24,0.055)';
    const s = 0.7 + rng() * 1.9;
    ctx.fillRect(rng() * SIZE, rng() * SIZE, s, s * (0.6 + rng()));
  }
}

function hairlineCracks(ctx: Ctx, rng: () => number, count = 4): void {
  ctx.save();
  ctx.lineCap = 'round';
  for (let c = 0; c < count; c++) {
    let x = 10 + rng() * (SIZE - 20);
    let y = rng() * SIZE * 0.5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    const steps = 5 + Math.floor(rng() * 5);
    ctx.strokeStyle = 'rgba(55,43,31,0.18)';
    ctx.lineWidth = 0.8;
    for (let s = 0; s < steps; s++) {
      x += (rng() - 0.5) * 18;
      y += 6 + rng() * 15;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function shadowCast(ctx: Ctx, x: number, y: number, w: number, h: number, offset = 7): void {
  const g = ctx.createLinearGradient(x, y, x + offset * 1.6, y + offset * 1.6);
  g.addColorStop(0, 'rgba(24,20,17,0.34)');
  g.addColorStop(1, 'rgba(24,20,17,0)');
  ctx.fillStyle = g;
  ctx.fillRect(x + w + 1, y + offset, offset * 2, h);
  ctx.fillRect(x + offset, y + h + 1, w * 0.94, offset * 1.7);
}

function drawGlass(ctx: Ctx, x: number, y: number, w: number, h: number, arched: boolean, seed: number): void {
  ctx.save();
  pathArcWindow(ctx, x, y, w, h, arched);
  ctx.clip();
  const g = ctx.createLinearGradient(x, y, x + w, y + h);
  g.addColorStop(0, '#b6ced5');
  g.addColorStop(0.28, '#96b7c2');
  g.addColorStop(0.58, '#7d9fad');
  g.addColorStop(0.82, '#6a8c9b');
  g.addColorStop(1, '#5c7d8c');
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);

  // Soft sky reflection streak.
  ctx.fillStyle = 'rgba(238,249,251,0.34)';
  ctx.beginPath();
  ctx.moveTo(x - w * 0.1, y + h * 0.12);
  ctx.lineTo(x + w * 0.55, y);
  ctx.lineTo(x + w * 0.2, y + h * 0.72);
  ctx.lineTo(x - w * 0.2, y + h * 0.6);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = 'rgba(246,252,252,0.20)';
  ctx.beginPath();
  ctx.moveTo(x + w * 0.58, y);
  ctx.lineTo(x + w * 0.74, y);
  ctx.lineTo(x + w * 0.45, y + h * 0.62);
  ctx.lineTo(x + w * 0.34, y + h * 0.62);
  ctx.closePath();
  ctx.fill();

  // Reflected warm facade opposite, low in glass.
  const rng = mulberry32(seed ^ 0x51ed);
  ctx.fillStyle = 'rgba(223,190,150,0.16)';
  ctx.fillRect(x, y + h * 0.66 + rng() * 6, w, h * 0.2);
  ctx.fillStyle = 'rgba(32,54,66,0.18)';
  ctx.fillRect(x, y, w, h * 0.08);

  // Soft interior curtain shapes.
  ctx.fillStyle = 'rgba(236,224,198,0.16)';
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w * 0.28, y);
  ctx.quadraticCurveTo(x + w * 0.16, y + h * 0.4, x + w * 0.08, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawWindow(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: { arched?: boolean; trim?: string; trimWidth?: number; frame?: string; muntins?: boolean; sill?: boolean; seed: number; shutters?: string | null; iron?: boolean },
): void {
  const pad = opts.trimWidth ?? 13;
  const trim = opts.trim ?? '#e9dcc5';
  const frame = opts.frame ?? '#2b2b28';
  const arched = Boolean(opts.arched);

  shadowCast(ctx, x - pad, y - pad, w + pad * 2, h + pad * 2, 8);

  // Raised surround/arch trim.
  if (arched && pad > 0) {
    // Voussoir wedge stones.
    const cx = x + w / 2;
    const cy = y + w / 2;
    const ro = w / 2 + pad;
    const ri = w / 2;
    const wedges = 9;
    ctx.save();
    ctx.strokeStyle = 'rgba(46,36,26,0.30)';
    ctx.lineWidth = 1.2;
    for (let i = 0; i < wedges; i++) {
      const a0 = Math.PI + (i / wedges) * Math.PI;
      const a1 = Math.PI + ((i + 1) / wedges) * Math.PI;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a0) * ri, cy + Math.sin(a0) * ri);
      ctx.lineTo(cx + Math.cos(a0) * ro, cy + Math.sin(a0) * ro);
      ctx.lineTo(cx + Math.cos(a1) * ro, cy + Math.sin(a1) * ro);
      ctx.lineTo(cx + Math.cos(a1) * ri, cy + Math.sin(a1) * ri);
      ctx.closePath();
      ctx.fillStyle = i % 2 === 0 ? trim : shade(trim, -10);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    // Keystone.
    ctx.fillStyle = shade(trim, 8);
    ctx.fillRect(cx - pad * 0.55, y - pad * 1.5, pad * 1.1, pad * 1.5);
    ctx.strokeStyle = 'rgba(40,32,24,0.38)';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - pad * 0.55, y - pad * 1.5, pad * 1.1, pad * 1.5);
  }
  if (pad > 0) {
    pathArcWindow(ctx, x - pad, y - pad, w + pad * 2, h + pad * 2, arched);
    ctx.fillStyle = trim;
    ctx.fill();
    ctx.strokeStyle = 'rgba(46,36,26,0.36)';
    ctx.lineWidth = 1.6;
    ctx.stroke();
    // Top-left highlight lip.
    ctx.strokeStyle = 'rgba(255,252,240,0.45)';
    ctx.lineWidth = 1.1;
    pathArcWindow(ctx, x - pad + 2, y - pad + 2, w + pad * 2 - 4, h + pad * 2 - 4, arched);
    ctx.stroke();
  }

  // Recess dark reveal.
  pathArcWindow(ctx, x, y, w, h, arched);
  ctx.fillStyle = '#1f2b30';
  ctx.fill();

  // Glass inset with inner shadow.
  const gi = Math.max(3, pad * 0.36);
  drawGlass(ctx, x + gi, y + gi, w - gi * 2, h - gi * 2, arched, opts.seed);
  const inset = ctx.createLinearGradient(x, y, x + 18, y + 22);
  inset.addColorStop(0, 'rgba(18,32,40,0.24)');
  inset.addColorStop(1, 'rgba(18,32,40,0)');
  ctx.fillStyle = inset;
  pathArcWindow(ctx, x + gi, y + gi, w - gi * 2, h - gi * 2, arched);
  ctx.fill();

  // Frame & muntins.
  const drawBar = (bx: number, by: number, bw: number, bh: number) => {
    ctx.fillStyle = frame;
    ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = 'rgba(232,225,205,0.30)';
    ctx.fillRect(bx, by, bw, Math.min(1.5, bh));
  };
  if (opts.muntins !== false) {
    drawBar(x + w / 2 - 2.5, y + (arched ? w * 0.35 : 0), 5, h - (arched ? w * 0.35 : 0));
    drawBar(x, y + h * 0.34, w, 4.5);
    if (h > 180) drawBar(x, y + h * 0.68, w, 3.5);
  }
  // Outer frame lip over glass edge.
  ctx.strokeStyle = frame;
  ctx.lineWidth = Math.max(3.5, pad * 0.34);
  pathArcWindow(ctx, x + gi * 0.5, y + gi * 0.5, w - gi, h - gi, arched);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,246,225,0.22)';
  ctx.lineWidth = 1;
  pathArcWindow(ctx, x + gi * 0.5 + 1, y + gi * 0.5 + 1, w - gi, h - gi, arched);
  ctx.stroke();

  // Sill.
  if (opts.sill !== false) {
    const sy = y + h + pad * 0.55;
    const sw = w + pad * 2 + 22;
    const sx = x - pad - 11;
    ctx.fillStyle = 'rgba(24,20,16,0.25)';
    ctx.fillRect(sx + 5, sy + 14, sw, 8);
    const sg = ctx.createLinearGradient(0, sy, 0, sy + 16);
    sg.addColorStop(0, shade(trim, 12));
    sg.addColorStop(0.5, shade(trim, -2));
    sg.addColorStop(1, shade(trim, -22));
    ctx.fillStyle = sg;
    ctx.fillRect(sx, sy, sw, 16);
    ctx.fillStyle = 'rgba(255,252,238,0.5)';
    ctx.fillRect(sx + 2, sy + 1, sw - 4, 2);
    ctx.strokeStyle = 'rgba(42,33,24,0.42)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(sx, sy, sw, 16);
  }

  // Shutters.
  if (opts.shutters) {
    const sw = Math.max(24, w * 0.34);
    for (const side of [-1, 1]) {
      const sx = side < 0 ? x - pad - sw - 3 : x + w + pad + 3;
      const sy = y + (arched ? 8 : 0);
      const sh = h - (arched ? 8 : 0);
      const sg = ctx.createLinearGradient(sx, 0, sx + sw, 0);
      sg.addColorStop(0, shade(opts.shutters, -14));
      sg.addColorStop(0.5, opts.shutters);
      sg.addColorStop(1, shade(opts.shutters, -18));
      ctx.fillStyle = sg;
      ctx.fillRect(sx, sy, sw, sh);
      ctx.strokeStyle = 'rgba(20,16,12,0.45)';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(sx, sy, sw, sh);
      ctx.strokeStyle = 'rgba(16,14,11,0.28)';
      ctx.lineWidth = 1;
      for (let ly = sy + 7; ly < sy + sh - 6; ly += 8) {
        ctx.beginPath();
        ctx.moveTo(sx + 3, ly);
        ctx.lineTo(sx + sw - 3, ly);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(255,244,220,0.10)';
      ctx.fillRect(sx + 2, sy + 2, 3, sh - 4);
    }
  }

  // Wrought-iron grille or Juliet balcony.
  if (opts.iron) drawBalcony(ctx, x - pad - 14, x + w + pad + 14, y + h - 80, y + h + 16, false);
}

function drawBalcony(ctx: Ctx, x0: number, x1: number, yTop: number, yBottom: number, archedTop = false): void {
  ctx.save();
  // Bracket shadows on wall.
  ctx.fillStyle = 'rgba(20,17,14,0.18)';
  ctx.fillRect(x0 + 5, yTop + 6, x1 - x0, yBottom - yTop - 4);

  ctx.strokeStyle = '#23282a';
  ctx.fillStyle = '#23282a';
  ctx.lineCap = 'round';
  const mid = yTop + (yBottom - yTop) * 0.18;
  if (archedTop) {
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x0, mid);
    ctx.quadraticCurveTo((x0 + x1) / 2, yTop - 10, x1, mid);
    ctx.stroke();
  }
  // Horizontal rails.
  for (const [yy, lw] of [[mid, 4], [yBottom - 4, 4.5], [yBottom - 22, 2.5], [yTop + (yBottom - yTop) * 0.52, 2.2]] as const) {
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x0, yy);
    ctx.lineTo(x1, yy);
    ctx.stroke();
  }
  // Vertical bars.
  const span = x1 - x0;
  const bars = Math.max(7, Math.round(span / 15));
  for (let i = 0; i <= bars; i++) {
    const bx = x0 + (i / bars) * span;
    ctx.lineWidth = i % 4 === 0 ? 3.2 : 2.1;
    ctx.beginPath();
    ctx.moveTo(bx, mid);
    ctx.lineTo(bx, yBottom);
    ctx.stroke();
    if (i % 3 === 1) {
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.arc(bx, yTop + (yBottom - yTop) * 0.36, 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  // Support corbels.
  ctx.lineWidth = 4;
  for (const bx of [x0, x1]) {
    ctx.beginPath();
    ctx.moveTo(bx, yBottom - 16);
    ctx.lineTo(bx, yBottom);
    ctx.stroke();
  }
  // Specular iron highlight.
  ctx.strokeStyle = 'rgba(150,163,168,0.28)';
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.moveTo(x0 + 2, mid - 1);
  ctx.lineTo(x1 - 2, mid - 1);
  ctx.stroke();
  ctx.restore();
}

function drawCornice(ctx: Ctx, trim: string, height = 42, ornate = true): void {
  // Shadow under cornice.
  const sh = ctx.createLinearGradient(0, height, 0, height + 30);
  sh.addColorStop(0, 'rgba(22,18,14,0.34)');
  sh.addColorStop(1, 'rgba(22,18,14,0)');
  ctx.fillStyle = sh;
  ctx.fillRect(0, height, SIZE, 30);

  const g = ctx.createLinearGradient(0, 0, 0, height);
  g.addColorStop(0, shade(trim, 20));
  g.addColorStop(0.42, trim);
  g.addColorStop(0.78, shade(trim, -8));
  g.addColorStop(1, shade(trim, -18));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, SIZE, height);
  // Plain light top strip for safe parapet sampling.
  ctx.fillStyle = shade(trim, 34);
  ctx.fillRect(0, 0, SIZE, 10);
  ctx.fillStyle = 'rgba(255,251,237,0.4)';
  ctx.fillRect(0, 2, SIZE, 2.5);
  ctx.fillStyle = 'rgba(35,27,20,0.24)';
  ctx.fillRect(0, height - 5, SIZE, 4);
  if (ornate) {
    ctx.fillStyle = 'rgba(46,36,26,0.14)';
    for (let x = 0; x < SIZE; x += 22) ctx.fillRect(x + 7, 15, 8, 9);
    ctx.fillStyle = 'rgba(255,250,234,0.20)';
    for (let x = 0; x < SIZE; x += 22) ctx.fillRect(x + 6, 14, 3, 9);
  }
}

function drawPlinth(ctx: Ctx, color: string, height = 46): void {
  const g = ctx.createLinearGradient(0, SIZE - height, 0, SIZE);
  g.addColorStop(0, shade(color, 10));
  g.addColorStop(0.3, color);
  g.addColorStop(1, shade(color, -12));
  ctx.fillStyle = g;
  ctx.fillRect(0, SIZE - height, SIZE, height);
  ctx.fillStyle = 'rgba(255,248,230,0.28)';
  ctx.fillRect(0, SIZE - height + 1, SIZE, 2);
  ctx.fillStyle = 'rgba(40,32,24,0.16)';
  ctx.fillRect(0, SIZE - height, SIZE, 2);
  // Subtle damp/base grime without a dark repeating band.
  for (let i = 0; i < 40; i++) {
    ctx.fillStyle = 'rgba(58,48,38,0.045)';
    ctx.fillRect((i * 71) % SIZE, SIZE - height + 4 + (i * 13) % (height - 6), 12 + (i % 5) * 7, 2 + (i % 3));
  }
}

function drawAwning(ctx: Ctx, x0: number, x1: number, y: number, drop: number, c1: string, c2: string, seed: number): void {
  const w = x1 - x0;
  const topInset = w * 0.06;
  const xa0 = x0 + topInset;
  const xa1 = x1 - topInset;
  // Cast shadow on facade below awning.
  const sh = ctx.createLinearGradient(0, y + drop - 6, 0, y + drop + 64);
  sh.addColorStop(0, 'rgba(20,17,14,0.32)');
  sh.addColorStop(1, 'rgba(20,17,14,0)');
  ctx.fillStyle = sh;
  ctx.fillRect(xa0 + 6, y + drop - 4, w - topInset * 2 + 8, 68);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(xa0, y);
  ctx.lineTo(xa1, y);
  ctx.lineTo(x1, y + drop * 0.72);
  ctx.lineTo(x1, y + drop);
  // Scalloped valance bottom (sinusoidal).
  const teeth = Math.max(5, Math.round(w / 34));
  for (let i = teeth; i >= 0; i--) {
    const px = x0 + (i / teeth) * w;
    const py = y + drop + ((i % 2 === 0 ? 1 : 0) * 7 - 2);
    ctx.lineTo(px, py);
  }
  ctx.lineTo(x0, y + drop * 0.72);
  ctx.closePath();
  ctx.clip();

  const base = ctx.createLinearGradient(0, y, 0, y + drop + 8);
  base.addColorStop(0, shade(c1, 16));
  base.addColorStop(0.55, c1);
  base.addColorStop(1, shade(c1, -22));
  ctx.fillStyle = base;
  ctx.fillRect(x0 - 2, y - 2, w + 4, drop + 16);

  // Awning stripes following the slope.
  ctx.fillStyle = c2;
  const stripe = Math.max(16, w / 10);
  for (let sx = x0; sx < x1; sx += stripe * 2) {
    ctx.beginPath();
    ctx.moveTo(sx + topInset, y);
    ctx.lineTo(sx + topInset + stripe, y);
    ctx.lineTo(sx + stripe + stripe * 0.35, y + drop + 12);
    ctx.lineTo(sx + stripe * 0.35, y + drop + 12);
    ctx.closePath();
    ctx.fill();
  }

  // Fabric folds / ribs and weathering.
  for (let i = 0; i <= 8; i++) {
    const fx = x0 + (i / 8) * w;
    ctx.strokeStyle = i % 2 === 0 ? 'rgba(20,17,14,0.20)' : 'rgba(255,250,235,0.14)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xa0 + (i / 8) * (xa1 - xa0), y);
    ctx.lineTo(fx, y + drop);
    ctx.stroke();
  }
  const rng = mulberry32(seed ^ 0xa2b1);
  for (let i = 0; i < 35; i++) {
    ctx.fillStyle = 'rgba(40,32,24,0.08)';
    ctx.fillRect(x0 + rng() * w, y + rng() * (drop + 8), 2 + rng() * 7, 1.5 + rng() * 2);
  }
  ctx.restore();

  // Edge binding shadow & top rod.
  ctx.strokeStyle = 'rgba(24,20,16,0.42)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(xa0, y);
  ctx.lineTo(xa1, y);
  ctx.stroke();
  ctx.fillStyle = 'rgba(255,250,236,0.34)';
  ctx.fillRect(xa0 + 2, y - 2, xa1 - xa0 - 4, 3);
  // Support arms.
  ctx.strokeStyle = '#3a3631';
  ctx.lineWidth = 2.4;
  for (const ax of [x0 + 8, x1 - 8]) {
    ctx.beginPath();
    ctx.moveTo(ax, y + 12);
    ctx.lineTo(ax + (ax < SIZE / 2 ? 8 : -8), y + drop + 8);
    ctx.stroke();
  }
}

function shade(hex: string, amt: number): string {
  const [r, g, b] = parseHex(hex);
  const to = (v: number) => Math.max(0, Math.min(255, Math.round(v + amt))).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

function drawStuccoSpecks(ctx: Ctx, rng: () => number, count = 90): void {
  for (let i = 0; i < count; i++) {
    const dark = rng() > 0.5;
    ctx.fillStyle = dark ? 'rgba(48,38,28,0.16)' : 'rgba(255,248,232,0.14)';
    const r = 0.8 + rng() * 2.2;
    ctx.beginPath();
    ctx.arc(rng() * SIZE, rng() * SIZE, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawAshlar(ctx: Ctx, rng: () => number, rows = 7, courses = 4): void {
  const rowH = SIZE / rows;
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const offset = (r % 2) * (SIZE / courses / 2);
    for (let c = -1; c <= courses; c++) {
      const x = offset + c * (SIZE / courses);
      const w = SIZE / courses;
      const tint = (rng() - 0.5) * 18;
      ctx.fillStyle = tint > 0 ? `rgba(255,246,226,${tint / 120})` : `rgba(60,48,36,${-tint / 130})`;
      ctx.fillRect(x + 1, y + 1, w - 2, rowH - 2);
      // Chiseled edge highlight.
      ctx.fillStyle = 'rgba(255,250,236,0.22)';
      ctx.fillRect(x + 2, y + 2, w - 4, 1.5);
      ctx.fillStyle = 'rgba(46,36,26,0.25)';
      ctx.fillRect(x + 2, y + rowH - 4, w - 4, 2);
    }
    // Horizontal mortar joints.
    ctx.fillStyle = 'rgba(70,57,43,0.34)';
    ctx.fillRect(0, y, SIZE, 2.4);
    ctx.fillStyle = 'rgba(255,250,236,0.18)';
    ctx.fillRect(0, y + 2.4, SIZE, 1);
  }
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const offset = (r % 2) * (SIZE / courses / 2);
    for (let c = -1; c <= courses; c++) {
      const x = offset + c * (SIZE / courses);
      ctx.fillStyle = 'rgba(70,57,43,0.30)';
      ctx.fillRect(x, y, 2, rowH);
    }
  }
}

function drawBrick(ctx: Ctx, rng: () => number): void {
  const rows = 16;
  const rowH = SIZE / rows;
  const cols = 8;
  const brickW = SIZE / cols;
  ctx.fillStyle = 'rgba(216,200,180,0.82)';
  ctx.fillRect(0, 0, SIZE, SIZE);
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const offset = r % 2 === 0 ? 0 : brickW / 2;
    for (let c = -1; c <= cols; c++) {
      const x = offset + c * brickW;
      const rngTint = rng();
      const tone = rngTint > 0.5 ? `rgba(255,204,166,${(rngTint - 0.5) * 0.42})` : `rgba(88,54,42,${(0.5 - rngTint) * 0.46})`;
      ctx.fillStyle = tone;
      ctx.fillRect(x + 2.5, y + 2, brickW - 3.5, rowH - 4);
      ctx.fillStyle = 'rgba(255,225,196,0.20)';
      ctx.fillRect(x + 3, y + 2.5, brickW - 5, 1.4);
      ctx.fillStyle = 'rgba(34,20,16,0.30)';
      ctx.fillRect(x + 3, y + rowH - 4.5, brickW - 5, 2);
      // Pits and chips.
      if (rng() > 0.72) {
        ctx.fillStyle = 'rgba(38,23,18,0.32)';
        ctx.fillRect(x + 5 + rng() * (brickW - 16), y + 5 + rng() * (rowH - 12), 3 + rng() * 4, 1.5);
      }
    }
  }
}

function drawStoneBlocks(ctx: Ctx, rng: () => number): void {
  const rows = 6;
  const rowH = SIZE / rows;
  ctx.fillStyle = 'rgba(86,75,60,0.75)';
  ctx.fillRect(0, 0, SIZE, SIZE);
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    let x = -(rng() * 70);
    while (x < SIZE) {
      const w = 70 + rng() * 95;
      const g = ctx.createLinearGradient(x, y, x + w, y + rowH);
      const v = Math.round((rng() - 0.5) * 26);
      g.addColorStop(0, shade('#d2c6ae', v + 10));
      g.addColorStop(0.55, shade('#c8bba3', v));
      g.addColorStop(1, shade('#b4a78f', v - 12));
      ctx.fillStyle = g;
      ctx.fillRect(x + 2.5, y + 2.5, w - 5, rowH - 5);
      ctx.strokeStyle = 'rgba(56,48,37,0.36)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(x + 2.5, y + 2.5, w - 5, rowH - 5);
      ctx.fillStyle = 'rgba(255,250,234,0.20)';
      ctx.fillRect(x + 4, y + 4, w - 8, 1.8);
      // Tool marks.
      for (let i = 0; i < 3; i++) {
        ctx.strokeStyle = 'rgba(70,58,44,0.12)';
        ctx.beginPath();
        ctx.moveTo(x + 8 + rng() * (w - 20), y + 8 + rng() * (rowH - 18));
        ctx.lineTo(x + 12 + rng() * (w - 20), y + 10 + rng() * (rowH - 18));
        ctx.stroke();
      }
      x += w;
    }
  }
}

function drawWall(ctx: Ctx, spec: WallStyleSpec): void {
  const rng = mulberry32(spec.seed);
  const palette = wallPalette(spec);
  paintBase(ctx, palette.base, spec.seed, spec.style === 'brick' || spec.style === 'stone' ? 8 : 10);
  const trim = spec.trim;
  const accent = spec.accent;
  ctx.save();
  ctx.scale(TEX / SIZE, TEX / SIZE);

  switch (spec.style) {
    case 'cantera': {
      drawAshlar(ctx, rng, 8, 4);
      wallWash(ctx, rng, { patches: 8, streaks: 18 });
      hairlineCracks(ctx, rng, 3);
      drawCornice(ctx, trim, 46, true);
      drawPlinth(ctx, '#cbbfa7', 40);
      // Stone quoins at edges.
      for (let i = 0; i < 9; i++) {
        const y = 52 + i * 48;
        const w = i % 2 === 0 ? 38 : 27;
        for (const side of [0, 1]) {
          const x = side === 0 ? 0 : SIZE - w;
          const g = ctx.createLinearGradient(0, y, 0, y + 38);
          g.addColorStop(0, '#ece2cd');
          g.addColorStop(1, '#cbbda2');
          ctx.fillStyle = g;
          ctx.fillRect(x, y, w, 38);
          ctx.strokeStyle = 'rgba(70,58,43,0.35)';
          ctx.lineWidth = 1.4;
          ctx.strokeRect(x + 0.5, y + 0.5, w - 1, 37);
        }
      }
      drawWindow(ctx, 174, 150, 164, 258, { arched: true, trim: '#ded1b8', trimWidth: 20, frame: '#2d393c', muntins: true, seed: spec.seed });
      // Iron lantern-style wall sconce.
      ctx.fillStyle = '#2d312e';
      ctx.fillRect(103, 205, 4, 28);
      roundedRect(ctx, 93, 228, 24, 34, 4);
      ctx.fill();
      ctx.fillStyle = 'rgba(248,224,164,0.55)';
      ctx.fillRect(98, 235, 14, 18);
      break;
    }
    case 'ochre': {
      wallWash(ctx, rng, { patches: 12, streaks: 30 });
      drawStuccoSpecks(ctx, rng, 100);
      hairlineCracks(ctx, rng, 4);
      drawCornice(ctx, trim, 38, false);
      drawPlinth(ctx, '#c9b58f', 36);
      // Moulded vertical pilaster strips.
      for (const px of [22, SIZE - 42]) {
        const pg = ctx.createLinearGradient(px, 0, px + 20, 0);
        pg.addColorStop(0, 'rgba(255,238,204,0.16)');
        pg.addColorStop(1, 'rgba(50,34,18,0.16)');
        ctx.fillStyle = pg;
        ctx.fillRect(px, 40, 20, SIZE - 82);
      }
      // Tall French balcony window.
      drawWindow(ctx, 166, 96, 180, 286, { arched: false, trim: '#f0e2c4', trimWidth: 12, frame: '#302b25', muntins: true, seed: spec.seed, sill: false });
      // French door rail at floor.
      ctx.fillStyle = '#eee0c2';
      ctx.fillRect(182, 356, 148, 12);
      ctx.fillStyle = 'rgba(40,28,18,0.4)';
      ctx.fillRect(182, 368, 148, 4);
      drawBalcony(ctx, 148, 364, 282, 402, false);
      // Corner drain pipe for character.
      ctx.fillStyle = 'rgba(60,44,30,0.34)';
      ctx.fillRect(SIZE - 59, 44, 7, SIZE - 86);
      ctx.fillStyle = 'rgba(240,218,176,0.22)';
      ctx.fillRect(SIZE - 59, 44, 2, SIZE - 86);
      break;
    }
    case 'faded': {
      // Patchy faded stucco with exposed undercoat plaster.
      ctx.save();
      for (let i = 0; i < 8; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 26 + rng() * 68;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(230,205,178,0.28)' : 'rgba(198,120,92,0.20)';
        ctx.beginPath();
        ctx.ellipse(x, y, r, r * (0.5 + rng() * 0.5), rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      wallWash(ctx, rng, { patches: 8, streaks: 32 });
      drawStuccoSpecks(ctx, rng, 110);
      hairlineCracks(ctx, rng, 5);
      drawCornice(ctx, trim, 36, true);
      drawPlinth(ctx, '#c19c8e', 42);
      drawWindow(ctx, 178, 132, 158, 236, { arched: false, trim: '#f0e3cf', trimWidth: 15, frame: '#33322d', muntins: true, seed: spec.seed, shutters: accent });
      // Iron window grille bars.
      ctx.strokeStyle = '#2b2e2c';
      ctx.lineWidth = 2.6;
      for (let bx = 192; bx < 330; bx += 23) {
        ctx.beginPath();
        ctx.moveTo(bx, 150);
        ctx.lineTo(bx, 356);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(188, 236);
      ctx.lineTo(326, 236);
      ctx.stroke();
      break;
    }
    case 'teal': {
      wallWash(ctx, rng, { patches: 10, streaks: 22 });
      drawStuccoSpecks(ctx, rng, 85);
      hairlineCracks(ctx, rng, 3);
      drawCornice(ctx, trim, 44, true);
      drawPlinth(ctx, '#80a09b', 40);
      // Decorative white pilaster strips.
      for (const px of [18, SIZE - 38]) {
        ctx.fillStyle = shade(trim, -6);
        ctx.fillRect(px, 46, 20, SIZE - 90);
        ctx.fillStyle = 'rgba(255,252,240,0.55)';
        ctx.fillRect(px + 2, 46, 3, SIZE - 90);
        ctx.fillStyle = 'rgba(30,42,40,0.25)';
        ctx.fillRect(px + 17, 46, 3, SIZE - 90);
      }
      drawWindow(ctx, 170, 110, 172, 266, { arched: true, trim, trimWidth: 18, frame: '#263237', muntins: true, seed: spec.seed });
      // Tiled lintel band accent above window.
      ctx.fillStyle = 'rgba(190,92,62,0.18)';
      ctx.fillRect(140, 82, 232, 5);
      // Small Juliet ironwork.
      drawBalcony(ctx, 150, 362, 320, 384, false);
      break;
    }
    case 'cream': {
      wallWash(ctx, rng, { patches: 9, streaks: 20 });
      drawStuccoSpecks(ctx, rng, 90);
      drawCornice(ctx, trim, 40, true);
      drawPlinth(ctx, '#cbb99a', 36);
      // Storefront recessed opening.
      const sx = 58;
      const sy = 126;
      const sw = 396;
      const sh = 292;
      // Recess surround shadow.
      ctx.fillStyle = 'rgba(32,26,19,0.34)';
      ctx.fillRect(sx - 10, sy - 8, sw + 16, sh + 14);
      ctx.fillStyle = '#5b4c3b';
      ctx.fillRect(sx - 6, sy - 4, sw + 12, sh + 8);
      ctx.fillStyle = '#262622';
      ctx.fillRect(sx, sy, sw, sh);
      // Store glass panels.
      for (let i = 0; i < 2; i++) {
        const px = sx + 10 + i * (sw / 2);
        const pw = sw / 2 - 16;
        drawGlass(ctx, px, sy + 12, pw, sh - 28, false, spec.seed + i * 37);
        ctx.strokeStyle = '#2d2c26';
        ctx.lineWidth = 5;
        ctx.strokeRect(px, sy + 12, pw, sh - 28);
        ctx.strokeStyle = 'rgba(238,228,204,0.24)';
        ctx.lineWidth = 1;
        ctx.strokeRect(px + 3, sy + 15, pw - 6, sh - 34);
      }
      // Central mullion & kickplate.
      ctx.fillStyle = '#34332c';
      ctx.fillRect(sx + sw / 2 - 5, sy + 6, 10, sh - 8);
      ctx.fillStyle = 'rgba(44,38,28,0.85)';
      ctx.fillRect(sx + 4, sy + sh - 24, sw - 8, 22);
      ctx.fillStyle = 'rgba(255,248,230,0.18)';
      ctx.fillRect(sx + 6, sy + sh - 23, sw - 12, 2);
      // Sign board above opening.
      ctx.fillStyle = trim;
      ctx.fillRect(118, 78, 276, 34);
      ctx.strokeStyle = 'rgba(54,42,28,0.45)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(118, 78, 276, 34);
      ctx.fillStyle = 'rgba(150,112,64,0.55)';
      for (let i = 0; i < 5; i++) ctx.fillRect(148 + i * 44, 92, 26, 6);
      // Striped awning.
      drawAwning(ctx, 42, 470, 112, 66, accent, '#f0e1bd', spec.seed);
      break;
    }
    case 'blush': {
      wallWash(ctx, rng, { patches: 11, streaks: 24 });
      drawStuccoSpecks(ctx, rng, 95);
      hairlineCracks(ctx, rng, 3);
      drawCornice(ctx, trim, 42, true);
      drawPlinth(ctx, '#cfb6aa', 40);
      // Twin narrow windows with individual trim and iron.
      drawWindow(ctx, 92, 126, 122, 238, { arched: false, trim, trimWidth: 14, frame: '#34332e', muntins: true, seed: spec.seed });
      drawWindow(ctx, 298, 126, 122, 238, { arched: false, trim, trimWidth: 14, frame: '#34332e', muntins: true, seed: spec.seed + 53 });
      drawBalcony(ctx, 74, 232, 300, 362, false);
      drawBalcony(ctx, 280, 438, 300, 362, false);
      // Decorative oval medallion between windows.
      ctx.fillStyle = trim;
      ctx.beginPath();
      ctx.ellipse(256, 112, 18, 24, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(70,54,42,0.35)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = 'rgba(104,78,60,0.25)';
      ctx.beginPath();
      ctx.ellipse(256, 112, 10, 15, 0, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'blue': {
      wallWash(ctx, rng, { patches: 12, streaks: 28, cool: true });
      drawStuccoSpecks(ctx, rng, 90);
      hairlineCracks(ctx, rng, 4);
      drawCornice(ctx, trim, 40, true);
      drawPlinth(ctx, '#87a2b3', 38);
      // Ground floor shop: door + storefront window.
      // Door at left with warm wood and transom.
      ctx.fillStyle = 'rgba(20,19,17,0.32)';
      ctx.fillRect(54, 152, 134, 314);
      ctx.fillStyle = trim;
      ctx.fillRect(48, 146, 134, 320);
      ctx.fillStyle = '#5a3a26';
      ctx.fillRect(60, 158, 110, 300);
      const dg = ctx.createLinearGradient(60, 0, 170, 0);
      dg.addColorStop(0, '#6f4930');
      dg.addColorStop(0.5, '#573723');
      dg.addColorStop(1, '#3f2819');
      ctx.fillStyle = dg;
      ctx.fillRect(62, 160, 106, 296);
      // Door panels with inset mouldings.
      for (const [py, ph] of [[176, 78], [270, 78], [364, 72]] as const) {
        ctx.strokeStyle = 'rgba(28,18,12,0.55)';
        ctx.lineWidth = 2;
        ctx.strokeRect(74, py, 82, ph);
        ctx.strokeStyle = 'rgba(230,196,150,0.16)';
        ctx.strokeRect(77, py + 3, 76, ph - 6);
      }
      // Door glass upper transom.
      ctx.fillStyle = '#274b5c';
      ctx.fillRect(76, 166, 78, 8);
      ctx.fillStyle = '#c9a66a';
      ctx.beginPath();
      ctx.arc(156, 312, 5, 0, Math.PI * 2);
      ctx.fill();
      // Storefront window right.
      const wx = 214;
      const wy = 176;
      const ww = 252;
      const wh = 248;
      ctx.fillStyle = trim;
      ctx.fillRect(wx - 12, wy - 12, ww + 24, wh + 32);
      ctx.fillStyle = '#252a2b';
      ctx.fillRect(wx, wy, ww, wh);
      drawGlass(ctx, wx + 6, wy + 6, ww - 12, wh - 12, false, spec.seed + 9);
      ctx.strokeStyle = '#30312c';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.moveTo(wx + ww / 2, wy);
      ctx.lineTo(wx + ww / 2, wy + wh);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(245,236,214,0.28)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(wx + 3, wy + 3, ww - 6, wh - 6);
      ctx.fillStyle = trim;
      ctx.fillRect(wx - 18, wy + wh + 4, ww + 36, 16);
      ctx.fillStyle = 'rgba(20,18,16,0.3)';
      ctx.fillRect(wx - 14, wy + wh + 20, ww + 30, 6);
      // Awning across storefront only.
      drawAwning(ctx, 190, 492, 116, 62, accent, '#f4e8cf', spec.seed + 3);
      break;
    }
    case 'brick': {
      drawBrick(ctx, rng);
      wallWash(ctx, rng, { patches: 8, streaks: 22 });
      // Pale mortar wash / efflorescence.
      for (let i = 0; i < 7; i++) {
        const x = rng() * SIZE;
        const y = 50 + rng() * (SIZE - 110);
        const g = ctx.createRadialGradient(x, y, 0, x, y, 45 + rng() * 55);
        g.addColorStop(0, 'rgba(236,224,204,0.16)');
        g.addColorStop(1, 'rgba(236,224,204,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - 110, y - 110, 220, 220);
      }
      drawCornice(ctx, trim, 44, true);
      drawPlinth(ctx, '#a98273', 40);
      // Stone lintel + sill handled by trim.
      drawWindow(ctx, 176, 132, 160, 232, { arched: false, trim, trimWidth: 18, frame: '#2c2b26', muntins: true, seed: spec.seed });
      // Stone band course.
      ctx.fillStyle = trim;
      ctx.fillRect(0, 412, SIZE, 18);
      ctx.fillStyle = 'rgba(40,30,22,0.32)';
      ctx.fillRect(0, 428, SIZE, 4);
      ctx.fillStyle = 'rgba(255,250,236,0.30)';
      ctx.fillRect(0, 412, SIZE, 2);
      break;
    }
    case 'stone': {
      drawStoneBlocks(ctx, rng);
      wallWash(ctx, rng, { patches: 8, streaks: 20 });
      hairlineCracks(ctx, rng, 2);
      drawCornice(ctx, '#d2c6b0', 42, false);
      drawPlinth(ctx, '#b3a690', 42);
      drawWindow(ctx, 172, 104, 168, 258, { arched: true, trim: '#ddd0b8', trimWidth: 20, frame: '#2d3334', muntins: true, seed: spec.seed });
      // Heavy iron grille.
      ctx.strokeStyle = '#262b2c';
      ctx.lineWidth = 3;
      for (let bx = 192; bx <= 320; bx += 32) {
        ctx.beginPath();
        ctx.moveTo(bx, 190);
        ctx.lineTo(bx, 350);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(184, 272);
      ctx.lineTo(328, 272);
      ctx.stroke();
      // Stone medallion plaque near base.
      ctx.fillStyle = 'rgba(230,220,200,0.5)';
      roundedRect(ctx, 226, 398, 60, 26, 4);
      ctx.fill();
      ctx.strokeStyle = 'rgba(60,50,38,0.35)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      break;
    }
    case 'sage': {
      wallWash(ctx, rng, { patches: 10, streaks: 24 });
      drawStuccoSpecks(ctx, rng, 95);
      hairlineCracks(ctx, rng, 3);
      drawCornice(ctx, trim, 40, true);
      drawPlinth(ctx, '#9aa58d', 38);
      // Cafe storefront with transom and striped awning.
      const sx = 74;
      const sy = 168;
      const sw = 364;
      const sh = 244;
      ctx.fillStyle = trim;
      ctx.fillRect(sx - 12, sy - 12, sw + 24, sh + 34);
      ctx.fillStyle = '#272b27';
      ctx.fillRect(sx, sy, sw, sh);
      drawGlass(ctx, sx + 7, sy + 7, sw - 14, sh - 14, false, spec.seed + 11);
      ctx.strokeStyle = '#31352d';
      ctx.lineWidth = 6;
      for (const fx of [sx + sw / 3, sx + (sw * 2) / 3]) {
        ctx.beginPath();
        ctx.moveTo(fx, sy);
        ctx.lineTo(fx, sy + sh);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(sx, sy + 48);
      ctx.lineTo(sx + sw, sy + 48);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(246,236,214,0.25)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(sx + 4, sy + 4, sw - 8, sh - 8);
      ctx.fillStyle = trim;
      ctx.fillRect(sx - 16, sy + sh + 4, sw + 32, 16);
      ctx.fillStyle = 'rgba(18,16,12,0.30)';
      ctx.fillRect(sx - 12, sy + sh + 20, sw + 28, 6);
      // Hanging sign bracket.
      ctx.fillStyle = '#2e2d28';
      ctx.fillRect(444, 98, 4, 68);
      ctx.fillRect(432, 98, 16, 3);
      roundedRect(ctx, 430, 104, 28, 30, 3);
      ctx.fill();
      ctx.fillStyle = 'rgba(238,214,166,0.45)';
      ctx.fillRect(435, 109, 18, 20);
      // Awning.
      drawAwning(ctx, 64, 448, 112, 64, accent, '#f1e4c8', spec.seed + 5);
      break;
    }
    case 'school': {
      // Representative school bay (not surveyed per building): white stucco, green lower band, wide classroom window.
      wallWash(ctx, rng, { patches: 8, streaks: 16 });
      drawStuccoSpecks(ctx, rng, 70);
      drawCornice(ctx, spec.trim, 28, false);
      // Wide classroom ribbon window with transom.
      drawWindow(ctx, 48, 112, 416, 240, {
        arched: false,
        trim: spec.trim,
        trimWidth: 10,
        frame: '#33463b',
        muntins: true,
        seed: spec.seed,
      });
      ctx.fillStyle = '#33463b';
      ctx.fillRect(48, 188, 416, 6);
      ctx.fillStyle = 'rgba(255,255,255,0.22)';
      ctx.fillRect(48, 194, 416, 2);
      // Green lower band below windows, reaching the floor line.
      const bg = ctx.createLinearGradient(0, 392, 0, SIZE);
      bg.addColorStop(0, shade(accent, 8));
      bg.addColorStop(1, shade(accent, -10));
      ctx.fillStyle = bg;
      ctx.fillRect(0, 392, SIZE, SIZE - 392);
      ctx.fillStyle = 'rgba(255,255,255,0.32)';
      ctx.fillRect(0, 392, SIZE, 3);
      ctx.fillStyle = 'rgba(24,48,32,0.28)';
      ctx.fillRect(0, 395, SIZE, 4);
      ctx.fillStyle = shade(accent, -22);
      ctx.fillRect(0, SIZE - 22, SIZE, 22);
      break;
    }
    case 'health': {
      // Representative health bay: white stucco, light blue band, long horizontal windows. No cross/logo/text.
      wallWash(ctx, rng, { patches: 6, streaks: 12 });
      drawCornice(ctx, spec.trim, 26, false);
      // Light blue horizontal band above window line.
      ctx.fillStyle = accent;
      ctx.fillRect(0, 112, SIZE, 30);
      ctx.fillStyle = 'rgba(255,255,255,0.38)';
      ctx.fillRect(0, 112, SIZE, 3);
      ctx.fillStyle = 'rgba(40,80,100,0.18)';
      ctx.fillRect(0, 142, SIZE, 4);
      // Long horizontal window ribbon.
      drawWindow(ctx, 30, 170, 452, 196, {
        arched: false,
        trim: spec.trim,
        trimWidth: 8,
        frame: '#466574',
        muntins: true,
        seed: spec.seed,
      });
      ctx.fillStyle = '#466574';
      for (const mx of [180, 332]) ctx.fillRect(mx, 170, 5, 196);
      // Lower light blue dado and pale skirting.
      ctx.fillStyle = shade(accent, 12);
      ctx.fillRect(0, 392, SIZE, 86);
      ctx.fillStyle = shade(accent, -6);
      ctx.fillRect(0, 478, SIZE, 34);
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fillRect(0, 392, SIZE, 2);
      break;
    }
    case 'retail': {
      // Representative retail bay: light grey panels, plain colour strip (no text/logo), large shop glass.
      wallWash(ctx, rng, { patches: 5, streaks: 8 });
      drawCornice(ctx, spec.trim, 26, false);
      // Light grey panel joints.
      ctx.fillStyle = 'rgba(88,92,94,0.24)';
      for (const px of [128, 256, 384]) ctx.fillRect(px - 1, 34, 2, 58);
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.fillRect(0, 32, SIZE, 2);
      // Plain colour strip (solid band, no lettering).
      const sg = ctx.createLinearGradient(0, 96, 0, 134);
      sg.addColorStop(0, shade(accent, 8));
      sg.addColorStop(1, shade(accent, -8));
      ctx.fillStyle = sg;
      ctx.fillRect(0, 96, SIZE, 38);
      ctx.fillStyle = 'rgba(40,30,20,0.22)';
      ctx.fillRect(0, 134, SIZE, 5);
      // Large shop glass storefront.
      drawWindow(ctx, 28, 152, 456, 306, {
        arched: false,
        trim: spec.trim,
        trimWidth: 8,
        frame: '#2f3538',
        muntins: true,
        seed: spec.seed,
        sill: false,
      });
      ctx.fillStyle = '#2f3538';
      for (const mx of [180, 332]) ctx.fillRect(mx, 152, 6, 306);
      ctx.fillRect(28, 206, 456, 5);
      ctx.fillStyle = shade(spec.trim, -14);
      ctx.fillRect(0, 466, SIZE, 46);
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.fillRect(0, 466, SIZE, 2);
      break;
    }
    case 'worship': {
      // Representative worship bay: pale cantera, tall arched windows and stone buttresses.
      drawAshlar(ctx, rng, 8, 4);
      wallWash(ctx, rng, { patches: 8, streaks: 20 });
      drawCornice(ctx, trim, 34, true);
      // Two tall arched windows between buttresses.
      drawWindow(ctx, 74, 118, 152, 336, {
        arched: true,
        trim: '#d8cbb2',
        trimWidth: 12,
        frame: '#3a3630',
        muntins: true,
        seed: spec.seed,
      });
      drawWindow(ctx, 286, 118, 152, 336, {
        arched: true,
        trim: '#d8cbb2',
        trimWidth: 12,
        frame: '#3a3630',
        muntins: true,
        seed: spec.seed + 7,
      });
      // Stone buttresses on both edges with stepped offsets.
      for (const bx of [0, SIZE - 38]) {
        const bg = ctx.createLinearGradient(bx, 0, bx + 38, 0);
        bg.addColorStop(0, '#cfc2a8');
        bg.addColorStop(0.45, '#e3d8c2');
        bg.addColorStop(1, '#b5a78d');
        ctx.fillStyle = bg;
        ctx.fillRect(bx, 34, 38, SIZE - 34);
        ctx.strokeStyle = 'rgba(70,58,42,0.4)';
        ctx.lineWidth = 1.6;
        ctx.strokeRect(bx + 0.5, 34, 37, SIZE - 34);
        ctx.fillStyle = '#b9ab91';
        for (const cy of [196, 356]) {
          ctx.fillRect(bx - 3, cy, 44, 10);
          ctx.fillStyle = 'rgba(255,250,236,0.28)';
          ctx.fillRect(bx - 3, cy, 44, 2);
          ctx.fillStyle = '#b9ab91';
        }
      }
      drawPlinth(ctx, '#c5b79c', 30);
      break;
    }
    case 'civic': {
      // Representative civic bay: cantera ashlar, three columns and two tall windows.
      drawAshlar(ctx, rng, 10, 5);
      wallWash(ctx, rng, { patches: 7, streaks: 16 });
      drawCornice(ctx, trim, 34, true);
      ctx.fillStyle = shade(trim, -6);
      ctx.fillRect(0, 34, SIZE, 22);
      ctx.fillStyle = 'rgba(255,250,236,0.3)';
      ctx.fillRect(0, 34, SIZE, 2);
      // Tall windows between columns.
      drawWindow(ctx, 70, 112, 144, 344, {
        arched: false,
        trim: '#d4c6ab',
        trimWidth: 12,
        frame: '#33312c',
        muntins: true,
        seed: spec.seed,
      });
      drawWindow(ctx, 294, 112, 144, 344, {
        arched: false,
        trim: '#d4c6ab',
        trimWidth: 12,
        frame: '#33312c',
        muntins: true,
        seed: spec.seed + 5,
      });
      // Columns with capitals, fluted shading and bases.
      for (const cx of [12, 238, 468]) {
        const cw = 32;
        ctx.fillStyle = shade(trim, -12);
        ctx.fillRect(cx - 6, 56, cw + 12, 14);
        ctx.fillRect(cx - 6, 474, cw + 12, 16);
        const cg = ctx.createLinearGradient(cx, 0, cx + cw, 0);
        cg.addColorStop(0, '#b8aa8e');
        cg.addColorStop(0.32, '#efe5d0');
        cg.addColorStop(0.68, '#d9ccb2');
        cg.addColorStop(1, '#a99a7f');
        ctx.fillStyle = cg;
        ctx.fillRect(cx, 70, cw, 404);
        ctx.strokeStyle = 'rgba(72,60,44,0.32)';
        ctx.lineWidth = 1.2;
        for (const fx of [cx + 9, cx + 18, cx + 27]) {
          ctx.beginPath();
          ctx.moveTo(fx, 74);
          ctx.lineTo(fx, 470);
          ctx.stroke();
        }
        ctx.strokeRect(cx + 0.5, 70, cw - 1, 404);
      }
      drawPlinth(ctx, '#bfb195', 20);
      break;
    }
  }

  // Shared subtle daylight edge vignette to keep bays cohesive.
  const edge = ctx.createLinearGradient(0, 0, SIZE, 0);
  edge.addColorStop(0, 'rgba(24,20,16,0.05)');
  edge.addColorStop(0.05, 'rgba(24,20,16,0)');
  edge.addColorStop(0.95, 'rgba(24,20,16,0)');
  edge.addColorStop(1, 'rgba(24,20,16,0.05)');
  ctx.fillStyle = edge;
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.restore();
}

function drawRoof(ctx: Ctx, spec: RoofStyleSpec): void {
  const rng = mulberry32(spec.seed);
  const palette = parseHex(spec.base);
  paintBase(ctx, palette, spec.seed, 9);
  ctx.save();
  ctx.scale(TEX / SIZE, TEX / SIZE);

  switch (spec.style) {
    case 'concrete': {
      // Subtle expansion seams inset from tile borders to avoid repeating grid bands.
      const jointColor = 'rgba(122,112,98,0.18)';
      const hiColor = 'rgba(250,246,236,0.24)';
      for (let i = 1; i <= 3; i++) {
        const p = (i / 4) * SIZE;
        ctx.fillStyle = jointColor;
        ctx.fillRect(0, p - 1.2, SIZE, 2.4);
        ctx.fillRect(p - 1.2, 0, 2.4, SIZE);
        ctx.fillStyle = hiColor;
        ctx.fillRect(0, p + 1.2, SIZE, 1.2);
        ctx.fillRect(p + 1.2, 0, 1.2, SIZE);
      }
      // Subtle trowel arcs and aggregate.
      for (let i = 0; i < 34; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 30 + rng() * 90;
        ctx.strokeStyle = rng() > 0.5 ? 'rgba(252,247,238,0.08)' : 'rgba(100,90,76,0.07)';
        ctx.lineWidth = 1.2 + rng() * 2.6;
        ctx.beginPath();
        ctx.arc(x, y, r, Math.PI * (0.1 + rng() * 0.3), Math.PI * (0.8 + rng() * 0.4));
        ctx.stroke();
      }
      // Soft moisture stains with randomized placement (no obvious dark blotch grid).
      for (let i = 0; i < 5; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 45 + rng() * 115;
        const g = ctx.createRadialGradient(x, y, r * 0.15, x, y, r);
        g.addColorStop(0, 'rgba(138,122,102,0.065)');
        g.addColorStop(0.7, 'rgba(138,122,102,0.03)');
        g.addColorStop(1, 'rgba(138,122,102,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      // Hairline cracks.
      hairlineCracks(ctx, rng, 3);
      break;
    }
    case 'clay': {
      // Barrel clay tiles: 8 columns x 8 rows across 6m.
      const cols = 8;
      const rows = 8;
      const tw = SIZE / cols;
      const th = SIZE / rows;
      ctx.fillStyle = 'rgba(144,112,94,0.9)';
      ctx.fillRect(0, 0, SIZE, SIZE);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = c * tw + (r % 2 ? tw * 0.5 : 0);
          const y = r * th;
          const tone = (rng() - 0.5) * 22;
          for (const ox of [0, -SIZE]) {
            if (x + ox + tw < 0 || x + ox > SIZE) continue;
            // Soft weathered barrel-tile gradient.
            const g = ctx.createLinearGradient(x + ox, 0, x + ox + tw, 0);
            g.addColorStop(0, shade('#9f7762', tone - 4));
            g.addColorStop(0.24, shade('#b88b71', tone));
            g.addColorStop(0.5, shade('#c9a084', tone + 6));
            g.addColorStop(0.74, shade('#b4876e', tone));
            g.addColorStop(1, shade('#98705c', tone - 8));
            ctx.fillStyle = g;
            ctx.fillRect(x + ox + 1, y - 2, tw - 2, th + 4);
            // Soft tile overlap shadow at bottom.
            const sg = ctx.createLinearGradient(0, y + th - 9, 0, y + th + 2);
            sg.addColorStop(0, 'rgba(84,58,46,0.0)');
            sg.addColorStop(1, 'rgba(84,58,46,0.28)');
            ctx.fillStyle = sg;
            ctx.fillRect(x + ox + 1, y + th - 9, tw - 2, 11);
            // Top highlight lip.
            ctx.fillStyle = 'rgba(255,236,214,0.18)';
            ctx.fillRect(x + ox + tw * 0.2, y + 1, tw * 0.55, 2.2);
          }
        }
      }
      // Weathering: gentle lichen and sun-bleached patches.
      for (let i = 0; i < 8; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 22 + rng() * 62;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, i % 3 === 0 ? 'rgba(126,136,106,0.10)' : 'rgba(116,86,70,0.09)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      break;
    }
    case 'zinc': {
      // Corrugated sheets: 12 ridges across.
      const ridges = 12;
      const rw = SIZE / ridges;
      for (let i = 0; i < ridges; i++) {
        const g = ctx.createLinearGradient(i * rw, 0, (i + 1) * rw, 0);
        g.addColorStop(0, 'rgba(86,98,102,0.20)');
        g.addColorStop(0.22, 'rgba(214,224,222,0.22)');
        g.addColorStop(0.5, 'rgba(244,248,245,0.30)');
        g.addColorStop(0.76, 'rgba(168,180,182,0.14)');
        g.addColorStop(1, 'rgba(78,90,94,0.24)');
        ctx.fillStyle = g;
        ctx.fillRect(i * rw, 0, rw, SIZE);
      }
      // Subtle horizontal lap seams every 1.5m (inset from border).
      for (let i = 1; i <= 3; i++) {
        const y = (i / 4) * SIZE;
        ctx.fillStyle = 'rgba(84,96,100,0.20)';
        ctx.fillRect(0, y - 1.5, SIZE, 2.6);
        ctx.fillStyle = 'rgba(244,248,244,0.30)';
        ctx.fillRect(0, y + 1.1, SIZE, 1.4);
      }
      // Soft rust runs and screw heads.
      for (let i = 0; i < 14; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const len = 20 + rng() * 85;
        const g = ctx.createLinearGradient(0, y, 0, y + len);
        g.addColorStop(0, 'rgba(160,120,94,0.20)');
        g.addColorStop(1, 'rgba(160,120,94,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, 2 + rng() * 6, len);
      }
      for (let i = 0; i < 22; i++) {
        ctx.fillStyle = 'rgba(88,98,100,0.30)';
        ctx.beginPath();
        ctx.arc(rng() * SIZE, rng() * SIZE, 1.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(246,250,246,0.35)';
        ctx.beginPath();
        ctx.arc(rng() * SIZE + 1, rng() * SIZE + 1, 0.8, 0, Math.PI * 2);
        ctx.fill();
      }
      // Soft cloud streaks.
      for (let i = 0; i < 7; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 45 + rng() * 90;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(244,248,246,0.12)');
        g.addColorStop(1, 'rgba(244,248,246,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      break;
    }
    case 'membrane': {
      // Sun-faded dusty terracotta waterproof membrane with soft lap seams.
      for (let i = 1; i <= 3; i++) {
        const y = (i / 4) * SIZE;
        const g = ctx.createLinearGradient(0, y, 0, y + 12);
        g.addColorStop(0, 'rgba(232,198,180,0.18)');
        g.addColorStop(0.35, 'rgba(240,212,196,0.08)');
        g.addColorStop(0.72, 'rgba(108,76,64,0.10)');
        g.addColorStop(1, 'rgba(108,76,64,0.16)');
        ctx.fillStyle = g;
        ctx.fillRect(0, y, SIZE, 12);
      }
      // Subtle cross laps.
      for (const x of [SIZE * 0.25, SIZE * 0.72]) {
        ctx.fillStyle = 'rgba(104,72,62,0.11)';
        ctx.fillRect(x, 0, 2.4, SIZE);
        ctx.fillStyle = 'rgba(232,198,180,0.12)';
        ctx.fillRect(x + 2.4, 0, 1.4, SIZE);
      }
      // Soft blisters / ponding stains / scuffs.
      for (let i = 0; i < 10; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const rx = 16 + rng() * 48;
        const ry = 10 + rng() * 32;
        const g = ctx.createRadialGradient(x - rx * 0.3, y - ry * 0.3, 0, x, y, rx);
        g.addColorStop(0, i % 4 === 0 ? 'rgba(230,188,168,0.14)' : 'rgba(118,80,68,0.085)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(x, y, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      // Fine wrinkles.
      for (let i = 0; i < 22; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        ctx.strokeStyle = rng() > 0.5 ? 'rgba(112,76,64,0.11)' : 'rgba(232,190,172,0.11)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.quadraticCurveTo(x + 8 + rng() * 14, y + (rng() - 0.5) * 8, x + 14 + rng() * 24, y + (rng() - 0.5) * 14);
        ctx.stroke();
      }
      break;
    }
    case 'gravel': {
      // Washed gravel roof: dense pebble clusters, patches and joints.
      for (let i = 0; i < 5200; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 1.2 + rng() * 3.8;
        const tone = rng();
        ctx.fillStyle = tone > 0.66 ? 'rgba(238,230,216,0.50)' : tone > 0.33 ? 'rgba(168,158,142,0.42)' : 'rgba(112,103,90,0.34)';
        ctx.beginPath();
        ctx.ellipse(x, y, r, r * (0.6 + rng() * 0.5), rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      // Sparse patch repairs and seams.
      for (let i = 0; i < 4; i++) {
        const x = rng() * SIZE * 0.7;
        const y = rng() * SIZE * 0.7;
        const w = 60 + rng() * 100;
        const h = 45 + rng() * 75;
        ctx.fillStyle = 'rgba(140,130,116,0.12)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = 'rgba(94,86,76,0.16)';
        ctx.lineWidth = 1.4;
        ctx.strokeRect(x, y, w, h);
      }
      // Gentle damp stains and subtle roof seams.
      for (let i = 0; i < 5; i++) {
        const x = rng() * SIZE;
        const y = rng() * SIZE;
        const r = 35 + rng() * 85;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(104,94,82,0.08)');
        g.addColorStop(1, 'rgba(104,94,82,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      ctx.fillStyle = 'rgba(104,96,84,0.15)';
      ctx.fillRect(0, SIZE / 2 - 1.2, SIZE, 2.4);
      ctx.fillRect(SIZE / 2 - 1.2, 0, 2.4, SIZE);
      break;
    }
  }

  // Fine sealed grain overlay for cohesive material response.
  const overlay = ctx.createLinearGradient(0, 0, SIZE, SIZE);
  overlay.addColorStop(0, 'rgba(255,250,236,0.045)');
  overlay.addColorStop(0.5, 'rgba(255,255,255,0)');
  overlay.addColorStop(1, 'rgba(24,20,16,0.035)');
  ctx.fillStyle = overlay;
  ctx.fillRect(0, 0, SIZE, SIZE);
  for (let i = 0; i < 900; i++) {
    const light = rng() > 0.5;
    ctx.fillStyle = light ? 'rgba(255,250,236,0.045)' : 'rgba(38,30,24,0.05)';
    const s = 0.7 + rng() * 1.6;
    ctx.fillRect(rng() * SIZE, rng() * SIZE, s, s);
  }
  ctx.restore();
}

function makeTextureCanvas(three: typeof import('three'), draw: (ctx: Ctx) => void, name: string): import('three').CanvasTexture {
  if (typeof document === 'undefined') throw new Error('createFinishes requires a DOM canvas');
  const canvas = document.createElement('canvas');
  canvas.width = TEX;
  canvas.height = TEX;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(`Canvas 2D context unavailable for ${name}`);
  draw(ctx);
  const texture = new three.CanvasTexture(canvas);
  texture.name = name;
  texture.colorSpace = three.SRGBColorSpace;
  texture.wrapS = three.RepeatWrapping;
  texture.wrapT = three.RepeatWrapping;
  texture.minFilter = three.LinearMipmapLinearFilter;
  texture.magFilter = three.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

export function createFinishes(three: typeof import('three')) {
  const textures: import('three').CanvasTexture[] = [];
  const allMaterials: import('three').MeshLambertMaterial[] = [];

  const walls = WALL_STYLES.map((spec) => {
    const texture = makeTextureCanvas(three, (ctx) => drawWall(ctx, spec), `wall-${spec.name}`);
    textures.push(texture);
    const material = new three.MeshLambertMaterial({
      map: texture,
      vertexColors: true,
      name: `wall-${spec.name}`,
    });
    material.userData = { ...material.userData, finish: spec.style };
    allMaterials.push(material);
    return material;
  });

  const roofs = ROOF_STYLES.map((spec) => {
    const texture = makeTextureCanvas(three, (ctx) => drawRoof(ctx, spec), `roof-${spec.name}`);
    textures.push(texture);
    const material = new three.MeshLambertMaterial({
      map: texture,
      vertexColors: true,
      name: `roof-${spec.name}`,
    });
    material.userData = { ...material.userData, finish: spec.style };
    allMaterials.push(material);
    return material;
  });

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const texture of textures) texture.dispose();
    for (const material of allMaterials) material.dispose();
  };

  return { walls, roofs, dispose };
}
