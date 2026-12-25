import {
  BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  ShapeUtils,
  Vector2,
} from 'three';

export type Ring = Array<[number, number]>; // [east, north] en metros locales

export interface CentroBuildingInput {
  id: number;
  h: number;
  source: string;
  rings: number[][][];
  /** Opcional: varios polígonos disjuntos (p. ej. fragmentos fusionados entre teselas). */
  polygons?: number[][][][];
}

export interface CentroData {
  origin: [number, number];
  buildings: CentroBuildingInput[];
  plaza: number[][];
  trees: number[][];
}

export const CLOCK_FEATURE_ID = 81099;
export const WALL_BAY_METERS = 3.3;
export const STOREY_METERS = 3.2;
export const ROOF_REPEAT_METERS = 6;

const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;
const MIN_RING_AREA = 0.35;

type Vec3 = [number, number, number];
type Color3 = [number, number, number];

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Limpia anillo: quita punto final duplicado, duplicados consecutivos y valores no finitos. */
export function cleanRing(raw: unknown): Ring {
  if (!Array.isArray(raw)) return [];
  const out: Ring = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2 || !isFiniteNum(p[0]) || !isFiniteNum(p[1])) continue;
    const x = p[0];
    const y = p[1];
    const prev = out[out.length - 1];
    if (prev && Math.hypot(prev[0] - x, prev[1] - y) < 0.02) continue;
    out.push([x, y]);
  }
  if (out.length > 2) {
    const f = out[0];
    const l = out[out.length - 1];
    if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.02) out.pop();
  }
  if (out.length < 3 || Math.abs(ringArea(out)) < MIN_RING_AREA) return [];
  return out;
}

/** Área con signo en (east, north): positiva = CCW. */
export function ringArea(r: Ring): number {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i++) {
    const p = r[i];
    const q = r[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a * 0.5;
}

export function pointInRing(x: number, north: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > north) !== (yj > north) && x < ((xj - xi) * (north - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInFootprint(east: number, north: number, rings: Ring[]): boolean {
  if (rings.length === 0 || !pointInRing(east, north, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(east, north, rings[i])) return false;
  }
  return true;
}

export function parseCentroData(raw: unknown): { ok: true; value: CentroData } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'centro.json no es un objeto' };
  const r = raw as Record<string, unknown>;
  const o = r.origin;
  if (!Array.isArray(o) || o.length < 2 || !isFiniteNum(o[0]) || !isFiniteNum(o[1])) {
    return { ok: false, reason: 'centro.json origin inválido' };
  }
  if (!Array.isArray(r.buildings)) return { ok: false, reason: 'centro.json buildings inválido' };
  const origin: [number, number] = [o[0], o[1]];
  const buildings: CentroBuildingInput[] = [];
  const seen = new Set<number>();
  for (const item of r.buildings) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (!isFiniteNum(b.id) || !isFiniteNum(b.h) || b.id === CLOCK_FEATURE_ID || seen.has(b.id)) continue;
    if (!Array.isArray(b.rings) || b.rings.length === 0) continue;
    const rings: number[][][] = [b.rings[0] as number[][]];
    for (let i = 1; i < b.rings.length; i++) {
      if (cleanRing(b.rings[i]).length >= 3) rings.push(b.rings[i] as number[][]);
    }
    if (cleanRing(rings[0]).length < 3) continue;
    seen.add(b.id);
    buildings.push({
      id: b.id,
      h: Math.max(2.2, b.h),
      source: typeof b.source === 'string' ? b.source : 'unknown',
      rings,
    });
  }
  return {
    ok: true,
    value: {
      origin,
      buildings,
      plaza: Array.isArray(r.plaza) ? (r.plaza as number[][]) : [],
      trees: Array.isArray(r.trees) ? (r.trees as number[][]) : [],
    },
  };
}

export function lngLatToLocalMeters(lng: number, lat: number, origin: [number, number]): [number, number] {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0)); // unidades Mercator por metro local
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (cl * Math.PI) / 180;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  return [(x - x0) / s, -(y - y0) / s];
}

export function localMetersToLngLat(east: number, north: number, origin: [number, number]): [number, number] {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const x = x0 + east * s;
  const y = y0 - north * s;
  return [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
}

/** Distancia aproximada en metros sobre la superficie local entre dos lngLat. */
export function approxDistanceMeters(a: [number, number], b: [number, number]): number {
  const latMid = ((a[1] + b[1]) * 0.5 * Math.PI) / 180;
  const dx = (b[0] - a[0]) * (Math.PI / 180) * EARTH_CIRCUMFERENCE * Math.cos(latMid) / (2 * Math.PI);
  const dy = (b[1] - a[1]) * (EARTH_CIRCUMFERENCE / 360);
  return Math.hypot(dx, dy);
}

function hash32(n: number): number {
  let h = (n | 0) ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Bucket {
  pos: number[] = [];
  norm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  readonly colorSize: 3 | 4;
  constructor(colorSize: 3 | 4 = 3) {
    this.colorSize = colorSize;
  }

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  vert(p: Vec3, n: Vec3, u: number, v: number, c: Color3, alpha = 1): number {
    const i = this.pos.length / 3;
    this.pos.push(p[0], p[1], p[2]);
    this.norm.push(n[0], n[1], n[2]);
    this.uv.push(u, v);
    if (this.colorSize === 4) this.col.push(c[0], c[1], c[2], alpha);
    else this.col.push(c[0], c[1], c[2]);
    return i;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  toGeometry(): BufferGeometry {
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new Float32BufferAttribute(this.norm, 3));
    g.setAttribute('uv', new Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new Float32BufferAttribute(this.col, this.colorSize));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }

  toData(): GeometryData {
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.norm),
      uvs: new Float32Array(this.uv),
      colors: new Float32Array(this.col),
      indices: new Uint32Array(this.idx),
      colorSize: this.colorSize,
    };
  }
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm3 = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** Agrega quad p0..p1..p2..p3 (en orden de perímetro) con normal orientada hacia expectedNormal. */
function addOrientedQuad(
  b: Bucket,
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  expected: Vec3,
  uv: [[number, number], [number, number], [number, number], [number, number]],
  cols: [Color3, Color3, Color3, Color3],
  alphas?: [number, number, number, number],
): void {
  const n = norm3(expected);
  const fn = cross(sub(p1, p0), sub(p2, p0));
  const flip = dot(fn, n) < 0;
  const al = alphas ?? [1, 1, 1, 1];
  if (!flip) {
    const i0 = b.vert(p0, n, uv[0][0], uv[0][1], cols[0], al[0]);
    const i1 = b.vert(p1, n, uv[1][0], uv[1][1], cols[1], al[1]);
    const i2 = b.vert(p2, n, uv[2][0], uv[2][1], cols[2], al[2]);
    const i3 = b.vert(p3, n, uv[3][0], uv[3][1], cols[3], al[3]);
    b.quad(i0, i1, i2, i3);
  } else {
    const i0 = b.vert(p0, n, uv[0][0], uv[0][1], cols[0], al[0]);
    const i1 = b.vert(p3, n, uv[3][0], uv[3][1], cols[3], al[3]);
    const i2 = b.vert(p2, n, uv[2][0], uv[2][1], cols[2], al[2]);
    const i3 = b.vert(p1, n, uv[1][0], uv[1][1], cols[1], al[1]);
    b.quad(i0, i1, i2, i3);
  }
}

function addOrientedTri(
  b: Bucket,
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  expected: Vec3,
  u: [number, number] = [0.006, 0.03],
  col: Color3 = [1, 1, 1],
): void {
  const n = norm3(expected);
  const flip = dot(cross(sub(p1, p0), sub(p2, p0)), n) < 0;
  const i0 = b.vert(p0, n, u[0], u[1], col);
  const i1 = b.vert(p1, n, u[0], u[1], col);
  const i2 = b.vert(p2, n, u[0], u[1], col);
  if (flip) b.tri(i0, i2, i1);
  else b.tri(i0, i1, i2);
}

/** Caja sin cara inferior, centrada en (cx, cz), rotada ang alrededor de Y. */
function addBox(
  b: Bucket,
  cx: number,
  cz: number,
  y0: number,
  w: number,
  d: number,
  hgt: number,
  ang: number,
  colTop: Color3,
  colSide: Color3,
  uRange: [number, number] = [0.001, 0.012],
  vRange: [number, number] = [0.015, 0.045],
): void {
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const local: Array<[number, number]> = [
    [-w / 2, -d / 2],
    [w / 2, -d / 2],
    [w / 2, d / 2],
    [-w / 2, d / 2],
  ];
  const pt = (lx: number, y: number, lz: number): Vec3 => [
    cx + lx * ca - lz * sa,
    y,
    cz + lx * sa + lz * ca,
  ];
  const [u0, u1] = uRange;
  const [v0, v1] = vRange;
  for (let i = 0; i < 4; i++) {
    const a = local[i];
    const c = local[(i + 1) % 4];
    const mx = (a[0] + c[0]) * 0.5;
    const mz = (a[1] + c[1]) * 0.5;
    // normal saliente en plano local de la arista
    const ex = c[0] - a[0];
    const ez = c[1] - a[1];
    const nx = ez * ca - (-ex) * sa;
    const nz = ez * sa + (-ex) * ca;
    const n = norm3([nx || mx, 0, nz || mz]);
    addOrientedQuad(
      b,
      pt(a[0], y0, a[1]),
      pt(c[0], y0, c[1]),
      pt(c[0], y0 + hgt, c[1]),
      pt(a[0], y0 + hgt, a[1]),
      n,
      [[u0, v0], [u1, v0], [u1, v1], [u0, v1]],
      [colSide, colSide, colTop, colTop],
    );
  }
  addOrientedQuad(
    b,
    pt(-w / 2, y0 + hgt, -d / 2),
    pt(w / 2, y0 + hgt, -d / 2),
    pt(w / 2, y0 + hgt, d / 2),
    pt(-w / 2, y0 + hgt, d / 2),
    [0, 1, 0],
    [[u0, v0], [u1, v0], [u1, v1], [u0, v1]],
    [colTop, colTop, colTop, colTop],
  );
}

function addCylinder(
  b: Bucket,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  r0: number,
  r1: number,
  segs: number,
  colSide: Color3,
  colTop: Color3,
): void {
  const [u0, u1] = [0.001, 0.012];
  const v0 = 0.02;
  const v1 = 0.04;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const p00: Vec3 = [cx + Math.cos(a0) * r0, y0, cz + Math.sin(a0) * r0];
    const p10: Vec3 = [cx + Math.cos(a1) * r0, y0, cz + Math.sin(a1) * r0];
    const p11: Vec3 = [cx + Math.cos(a1) * r1, y1, cz + Math.sin(a1) * r1];
    const p01: Vec3 = [cx + Math.cos(a0) * r1, y1, cz + Math.sin(a0) * r1];
    const nm = norm3([Math.cos((a0 + a1) * 0.5), (r0 - r1) / Math.max(0.2, y1 - y0), Math.sin((a0 + a1) * 0.5)]);
    const ua = u0 + ((u1 - u0) * i) / segs;
    const ub = u0 + ((u1 - u0) * (i + 1)) / segs;
    addOrientedQuad(
      b,
      p00, p10, p11, p01, nm,
      [[ua, v0], [ub, v0], [ub, v1], [ua, v1]],
      [colSide, colSide, colTop, colTop],
    );
  }
  // tapa superior
  const topN: Vec3 = [0, 1, 0];
  const center = b.vert([cx, y1, cz], topN, 0.005, 0.03, colTop);
  const ringIdx: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    ringIdx.push(b.vert([cx + Math.cos(a) * r1, y1, cz + Math.sin(a) * r1], topN, 0.005, 0.03, colTop));
  }
  for (let i = 0; i < segs; i++) {
    const i0 = ringIdx[i];
    const i1 = ringIdx[(i + 1) % segs];
    b.tri(center, i1, i0);
  }
}

function segDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function ringClearance(east: number, north: number, rings: Ring[]): number {
  if (!pointInFootprint(east, north, rings)) return 0;
  let best = Infinity;
  for (const r of rings) {
    for (let i = 0; i < r.length; i++) {
      const a = r[i];
      const c = r[(i + 1) % r.length];
      best = Math.min(best, segDistance(east, north, a[0], a[1], c[0], c[1]));
    }
  }
  return best;
}

/** Candidatos cerca de esquinas y bordes (inset hacia adentro), nunca en el centro aislado de techos grandes. */
function buildEdgeCandidates(outer: Ring): Array<{ p: [number, number]; corner: boolean }> {
  const out: Array<{ p: [number, number]; corner: boolean }> = [];
  const n = outer.length;
  const inwardNormal = (i: number): [number, number] => {
    const a = outer[i];
    const c = outer[(i + 1) % n];
    const dx = c[0] - a[0];
    const dn = c[1] - a[1];
    const l = Math.hypot(dx, dn) || 1;
    // Anillo CCW en (east, north): interior a la izquierda (-dn, dx).
    return [-dn / l, dx / l];
  };
  for (let i = 0; i < n; i++) {
    const prevIn = inwardNormal((i + n - 1) % n);
    const nextIn = inwardNormal(i);
    let bx = prevIn[0] + nextIn[0];
    let bn = prevIn[1] + nextIn[1];
    const bl = Math.hypot(bx, bn);
    if (bl > 1e-4) {
      bx /= bl;
      bn /= bl;
      for (const d of [2.2, 3.4]) {
        out.push({ p: [outer[i][0] + bx * d, outer[i][1] + bn * d], corner: true });
      }
    }
    const a = outer[i];
    const c = outer[(i + 1) % n];
    const len = Math.hypot(c[0] - a[0], c[1] - a[1]);
    if (len >= 4) {
      for (const t of [0.22, 0.5, 0.78]) {
        const inset = 2.4 + (1 - t) * 1.6;
        out.push({
          p: [a[0] + (c[0] - a[0]) * t + nextIn[0] * inset, a[1] + (c[1] - a[1]) * t + nextIn[1] * inset],
          corner: false,
        });
      }
    }
  }
  return out;
}

interface TakenSpot {
  x: number;
  n: number;
  r: number;
}

/** Verifica círculo estrictamente dentro del polígono exterior y fuera de cualquier hueco. */
function circleFits(east: number, north: number, radius: number, rings: Ring[]): boolean {
  return pointInFootprint(east, north, rings) && ringClearance(east, north, rings) >= radius;
}

function placeSpot(
  candidates: Array<{ p: [number, number]; corner: boolean }>,
  rings: Ring[],
  radius: number,
  taken: TakenSpot[],
  rand: () => number,
): [number, number] | null {
  const pool = candidates.filter((c) => c.corner);
  const edgePool = candidates.filter((c) => !c.corner);
  const shuffle = (arr: Array<{ p: [number, number]; corner: boolean }>) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  };
  const ordered = [...shuffle(pool), ...shuffle(edgePool)];
  for (const cand of ordered) {
    const [x, n] = cand.p;
    if (!circleFits(x, n, radius, rings)) continue;
    let clearOfOthers = true;
    for (const t of taken) {
      if (Math.hypot(x - t.x, n - t.n) < radius + t.r + 0.7) {
        clearOfOthers = false;
        break;
      }
    }
    if (clearOfOthers) {
      taken.push({ x, n, r: radius });
      return [x, n];
    }
  }
  return null;
}

function addTinaco(b: Bucket, cx: number, cz: number, y0: number, rand: () => number): void {
  // Colores claros neutros (material sin textura): beige arena, gris claro, crema.
  const palette: Color3[] = [
    [0.66, 0.61, 0.49],
    [0.62, 0.62, 0.6],
    [0.7, 0.66, 0.57],
    [0.64, 0.6, 0.52],
  ];
  const body = palette[Math.floor(rand() * palette.length)];
  const lid: Color3 = [Math.min(0.86, body[0] * 1.12), Math.min(0.86, body[1] * 1.12), Math.min(0.86, body[2] * 1.12)];
  const padCol: Color3 = [0.56, 0.55, 0.52];
  const s = 0.92 + rand() * 0.22;
  const r = 0.56 * s;
  const bodyH = 1.02 * s;
  addBox(b, cx, cz, y0, r * 2.15, r * 2.15, 0.14, 0, padCol, padCol);
  addCylinder(b, cx, cz, y0 + 0.14, y0 + 0.14 + bodyH, r * 0.95, r, 14, body, body);
  // Anillos moldeados característicos de tinaco.
  for (const f of [0.34, 0.68]) {
    const yy = y0 + 0.14 + bodyH * f;
    addCylinder(b, cx, cz, yy, yy + 0.055, r * 1.03, r * 1.03, 14, body, body);
  }
  const yTop = y0 + 0.14 + bodyH;
  addCylinder(b, cx, cz, yTop, yTop + 0.18 * s, r * 1.02, r * 0.38, 14, lid, lid);
}

function addCuarto(b: Bucket, cx: number, cz: number, y0: number, w: number, d: number, hgt: number, ang: number, rand: () => number): void {
  const stucco: Color3 = rand() < 0.5 ? [0.68, 0.65, 0.58] : [0.72, 0.7, 0.64];
  const slabCol: Color3 = [0.58, 0.57, 0.54];
  addBox(b, cx, cz, y0, w, d, hgt, ang, slabCol, stucco);
  addBox(b, cx, cz, y0 + hgt, w + 0.22, d + 0.22, 0.13, ang, [0.66, 0.65, 0.61], slabCol);
  // Pequeño vano de puerta gris cálido en fachada local -Z (discreto, no negro).
  const sa = Math.sin(ang);
  const lz = -(d / 2 + 0.035);
  const dx = cx - lz * sa;
  const dz = cz + lz * Math.cos(ang);
  const doorCol: Color3 = [0.32, 0.3, 0.27];
  addBox(b, dx, dz, y0 + 0.02, 0.78, 0.06, 1.92, ang, doorCol, doorCol);
}

function addSkylightProp(b: Bucket, cx: number, cz: number, y0: number, ang: number, rand: () => number): void {
  const curbCol: Color3 = [0.62, 0.6, 0.56];
  const glassCol: Color3 = [0.25, 0.35, 0.43];
  const w = 1.65 + rand() * 0.45;
  const d = 1.15 + rand() * 0.3;
  addBox(b, cx, cz, y0, w, d, 0.22, ang, [0.68, 0.66, 0.62], curbCol);
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const pt = (lx: number, y: number, lz: number): Vec3 => [cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca];
  const hw = w * 0.46;
  const hd = d * 0.46;
  const yb = y0 + 0.22;
  const rise = 0.26;
  const uvs: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0], [0, 0], [0, 0], [0, 0],
  ];
  const cols: [Color3, Color3, Color3, Color3] = [glassCol, glassCol, glassCol, glassCol];
  addOrientedQuad(
    b,
    pt(-hw, yb, -hd), pt(hw, yb, -hd), pt(hw, yb + rise, 0), pt(-hw, yb + rise, 0),
    norm3([rise * sa, hd, -rise * ca]),
    uvs, cols,
  );
  addOrientedQuad(
    b,
    pt(-hw, yb + rise, 0), pt(hw, yb + rise, 0), pt(hw, yb, hd), pt(-hw, yb, hd),
    norm3([-rise * sa, hd, rise * ca]),
    uvs, cols,
  );
  addOrientedTri(b, pt(-hw, yb, -hd), pt(-hw, yb, hd), pt(-hw, yb + rise, 0), [-ca, 0, -sa], [0, 0], glassCol);
  addOrientedTri(b, pt(hw, yb, -hd), pt(hw, yb, hd), pt(hw, yb + rise, 0), [ca, 0, sa], [0, 0], glassCol);
}

function addLowWall(
  b: Bucket,
  outer: Ring,
  rings: Ring[],
  h: number,
  taken: TakenSpot[],
  rand: () => number,
): void {
  const n = outer.length;
  const order = outer.map((_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = order[i];
    order[i] = order[j];
    order[j] = t;
  }
  for (const i of order) {
    const a = outer[i];
    const c = outer[(i + 1) % n];
    const dx = c[0] - a[0];
    const dn = c[1] - a[1];
    const len = Math.hypot(dx, dn);
    if (len < 5.5) continue;
    const inX = -dn / len;
    const inN = dx / len;
    const wallLen = Math.min(len * 0.42, 3.2 + rand() * 3.2);
    const inset = 3.4 + rand() * 3.8;
    const t0 = Math.min(0.85 - wallLen / len, 0.15 + rand() * 0.35);
    const midT = t0 + (wallLen / len) * 0.5;
    const mx = a[0] + dx * midT + inX * inset;
    const mn = a[1] + dn * midT + inN * inset;
    const ux = dx / len;
    const un = dn / len;
    const halfT = 0.12;
    let fits = true;
    for (let s = 0; s <= 8; s++) {
      const t = -wallLen * 0.5 + (wallLen * s) / 8;
      const px = mx + ux * t;
      const pn = mn + un * t;
      if (!circleFits(px, pn, halfT + 0.45, rings)) {
        fits = false;
        break;
      }
      for (const tk of taken) {
        if (Math.hypot(px - tk.x, pn - tk.n) < tk.r + 0.85) {
          fits = false;
          break;
        }
      }
      if (!fits) break;
    }
    if (!fits) continue;
    const wallAng = Math.atan2(-un, ux);
    const wallH = 0.55 + rand() * 0.3;
    addBox(b, mx, -mn, h, wallLen, halfT * 2, wallH, wallAng, [0.7, 0.68, 0.63], [0.64, 0.62, 0.57]);
    taken.push({ x: mx, n: mn, r: wallLen * 0.4 });
    return;
  }
}

function addRoofProps(
  propsBucket: Bucket,
  outer: Ring,
  holes: Ring[],
  h: number,
  id: number,
  area: number,
): void {
  const rand = mulberry32(hash32(id * 2654435761));
  const rings: Ring[] = [outer, ...holes];
  const candidates = buildEdgeCandidates(outer);
  const taken: TakenSpot[] = [];

  let bestLen = 0;
  let ang = 0;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i];
    const c = outer[(i + 1) % outer.length];
    const l = Math.hypot(c[0] - a[0], c[1] - a[1]);
    if (l > bestLen) {
      bestLen = l;
      ang = Math.atan2(-(c[1] - a[1]), c[0] - a[0]);
    }
  }

  const large = area > 250;
  if (large) {
    if (rand() < 0.72) {
      const w = 3.0 + rand() * 1.1;
      const d = 2.5 + rand() * 0.9;
      const hgt = 2.35 + rand() * 0.4;
      const spot = placeSpot(candidates, rings, Math.hypot((w + 0.3) / 2, (d + 0.3) / 2), taken, rand);
      if (spot) addCuarto(propsBucket, spot[0], -spot[1], h, w, d, hgt, ang, rand);
    }
    const lowWalls = 1 + (rand() < 0.45 ? 1 : 0);
    for (let i = 0; i < lowWalls; i++) addLowWall(propsBucket, outer, rings, h, taken, rand);

    const tinacosTarget = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < tinacosTarget; i++) {
      const spot = placeSpot(candidates, rings, 1.06, taken, rand);
      if (spot) addTinaco(propsBucket, spot[0], -spot[1], h, rand);
    }

    if (rand() < 0.62) {
      const spot = placeSpot(candidates, rings, 1.34, taken, rand);
      if (spot) addSkylightProp(propsBucket, spot[0], -spot[1], h, ang, rand);
    }
    return;
  }

  if (area >= 40 && rand() < 0.4) {
    const spot = placeSpot(candidates, rings, 0.95, taken, rand);
    if (spot) addTinaco(propsBucket, spot[0], -spot[1], h, rand);
  }
  if (area > 120 && rand() < 0.24) {
    const spot = placeSpot(candidates, rings, 1.15, taken, rand);
    if (spot) addSkylightProp(propsBucket, spot[0], -spot[1], h, ang, rand);
  }
}

export interface FinishDescriptor {
  finish?: string;
  name?: string;
}

export type RoofCategory = 'light' | 'membrane' | 'zinc' | 'clay';

/** Clasifica variante de techo por userData.finish o name (peer finishes.ts), con fallback determinista por índice. */
export function classifyRoofCategory(desc: FinishDescriptor | undefined, index: number): RoofCategory {
  const finish = (desc?.finish ?? '').toLowerCase();
  const name = (desc?.name ?? '').toLowerCase();
  if (!finish && !name) {
    // Orden canónico de ROOF_STYLES del peer: concrete, clay, zinc, membrane, gravel.
    return (['light', 'clay', 'zinc', 'membrane', 'light'] as const)[index % 5];
  }
  if (finish === 'clay' || /clay|teja/.test(name)) return 'clay';
  if (finish === 'zinc' || /zinc|corrugated|metal|lamina/.test(name)) return 'zinc';
  if (finish === 'membrane' || /waterproof|membrane|impermeab/.test(name)) return 'membrane';
  return 'light';
}

/** Hormigón plano (excluye grava para regla >800 m2). */
export function isConcreteRoof(desc: FinishDescriptor | undefined, index: number): boolean {
  const finish = (desc?.finish ?? '').toLowerCase();
  const name = (desc?.name ?? '').toLowerCase();
  if (!finish && !name) return index % 5 === 0 || index % 5 === 4;
  if (classifyRoofCategory(desc, index) !== 'light') return false;
  if (finish === 'gravel' || /gravel|grava/.test(name)) return false;
  return true;
}

export function chooseRoofVariant(opts: {
  area: number;
  id: number;
  roofCount: number;
  roofFinishes?: readonly (FinishDescriptor | undefined)[];
}): number {
  const { area, id, roofCount, roofFinishes } = opts;
  if (roofCount <= 1) return 0;
  const pools: Record<RoofCategory, number[]> = { light: [], membrane: [], zinc: [], clay: [] };
  const concreteIdx: number[] = [];
  for (let i = 0; i < roofCount; i++) {
    const desc = roofFinishes?.[i];
    pools[classifyRoofCategory(desc, i)].push(i);
    if (isConcreteRoof(desc, i)) concreteIdx.push(i);
  }
  const rand = mulberry32(hash32(id ^ 0x5bd1e995));
  const pickFrom = (arr: number[]): number => arr[Math.floor(rand() * arr.length) % arr.length];

  // Misma familia que la azotea lejana de farFacades.ts (`id % 8`): 1 impermeabilizante, 5 lámina, resto claro.
  const far = Math.abs(id) % 8;
  let cat: RoofCategory = 'light';
  if (far === 5) cat = 'zinc';
  else if (far === 1) cat = area < 300 && rand() < 0.5 ? 'clay' : 'membrane';
  if (cat === 'light' && area > 800 && concreteIdx.length > 0) return pickFrom(concreteIdx);

  if (pools[cat].length > 0) return pickFrom(pools[cat]);
  if (pools.light.length > 0) return pickFrom(pools.light);
  return 0;
}

const SOBER_FINISH = new Set(['cream', 'blue', 'sage', 'stone', 'brick', 'concrete', 'stucco', 'plaster']);

export function isSoberWall(desc: FinishDescriptor | undefined, index: number): boolean {
  const finish = (desc?.finish ?? '').toLowerCase();
  const name = (desc?.name ?? '').toLowerCase();
  if (finish) return SOBER_FINISH.has(finish);
  if (name) return /shop|store|cafe|masonry|brick|concrete|sober|comercial|storefront/.test(name);
  return [false, false, false, false, true, false, true, true, true, true][index % 10];
}

/**
 * Acabados cercanos equivalentes a cada muro lejano de farFacades.ts (`id % 8`): marfil, arena,
 * terracota, rosa, amarillo, azul, salvia y block. Así un edificio no cambia de color al acercarse.
 */
const NEAR_WALLS_BY_FAR = [[0], [1], [2, 7], [5], [4], [6, 3], [9], [8]] as const;

/** Estilos de muro para usos públicos: índices 10..14 al final de WALL_STYLES. */
export const USE_GROUPS = ['school', 'health', 'retail', 'worship', 'civic'] as const;
export type UseGroup = (typeof USE_GROUPS)[number];
export type UsesData = Record<UseGroup, number[]>;

export const USE_WALL_STYLE_INDEX: Record<UseGroup, number> = {
  school: 10,
  health: 11,
  retail: 12,
  worship: 13,
  civic: 14,
};

export const EMPTY_USES: UsesData = { school: [], health: [], retail: [], worship: [], civic: [] };

/** Valida usos.json; ignora entradas inválidas y garantiza listas de enteros ordenadas y disjuntas. */
export function parseUsesData(raw: unknown): UsesData {
  const out: UsesData = { school: [], health: [], retail: [], worship: [], civic: [] };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  const seen = new Set<number>();
  for (const g of USE_GROUPS) {
    const list = r[g];
    if (!Array.isArray(list)) continue;
    const groupIds = new Set<number>();
    for (const v of list) {
      if (typeof v === 'number' && Number.isInteger(v) && !seen.has(v)) groupIds.add(v);
    }
    for (const id of groupIds) seen.add(id);
    out[g] = [...groupIds].sort((a, b) => a - b);
  }
  return out;
}

/** Mapa id de edificio -> índice de estilo de muro (10..14). */
export function buildUseStyleMap(uses: UsesData): Map<number, number> {
  const map = new Map<number, number>();
  for (const g of USE_GROUPS) {
    const styleIdx = USE_WALL_STYLE_INDEX[g];
    for (const id of uses[g] ?? []) {
      if (!map.has(id)) map.set(id, styleIdx);
    }
  }
  return map;
}

export function chooseWallVariant(opts: {
  h: number;
  id: number;
  wallCount: number;
  wallFinishes?: readonly (FinishDescriptor | undefined)[];
  /** Índice de estilo de muro de uso público (10..14) cuando el edificio está en usos.json. */
  use?: number;
}): number {
  const { h, id, wallCount, wallFinishes, use } = opts;
  if (wallCount <= 1) return 0;
  if (use !== undefined && Number.isInteger(use) && use >= 10 && use <= 14 && use < wallCount) return use;
  const storeys = h / STOREY_METERS;
  if (storeys > 5) {
    const sober: number[] = [];
    const normalWallLimit = Math.min(wallCount, 10);
    for (let i = 0; i < normalWallLimit; i++) {
      if (isSoberWall(wallFinishes?.[i], i)) sober.push(i);
    }
    if (sober.length > 0) return sober[hash32(id * 7919 + 17) % sober.length];
  }
  const hash = hash32(Math.imul(id | 0, 2654435761) ^ 0x7f4a7c15);
  const near = NEAR_WALLS_BY_FAR[Math.abs(id) % 8];
  return near[hash % near.length] % wallCount;
}

function ringCentroid(r: Ring): [number, number] {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i];
    const q = r[(i + 1) % r.length];
    const f = p[0] * q[1] - q[0] * p[1];
    a += f;
    cx += (p[0] + q[0]) * f;
    cy += (p[1] + q[1]) * f;
  }
  if (Math.abs(a) < 1e-6) return [r[0][0], r[0][1]];
  return [cx / (3 * a), cy / (3 * a)];
}

export interface VertexSpan {
  kind: 'wall' | 'roof' | 'shadow' | 'props';
  bucket: number;
  start: number;
  count: number;
}

export interface DistrictBuildingMeta {
  id: number;
  h: number;
  area: number;
  wallVariant: number;
  roofVariant: number;
  source: string;
  centroidEast: number;
  centroidNorth: number;
  centroidLngLat: [number, number];
  rings: Ring[];
  /** Todos los polígonos del edificio (p. ej. fragmentos sin solape entre costuras). */
  polygons?: Ring[][];
  minEast: number;
  maxEast: number;
  minNorth: number;
  maxNorth: number;
  spans: VertexSpan[];
}

export interface BucketGeometry {
  bucket: number;
  geometry: BufferGeometry;
}

export interface BuiltDistrictGeometry {
  walls: BucketGeometry[];
  roofs: BucketGeometry[];
  props: BufferGeometry | null;
  shadow: BufferGeometry;
  buildings: DistrictBuildingMeta[];
  coveredIds: number[];
  origin: [number, number];
  bounds: { minEast: number; maxEast: number; minNorth: number; maxNorth: number };
  triangleCount: number;
}

/** Buffers tipados transferibles (postMessage con lista de transferencia, sin DOM). */
export interface GeometryData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  colorSize: 3 | 4;
}

export interface BucketGeometryData {
  bucket: number;
  data: GeometryData;
}

export interface BuiltGeometryData {
  walls: BucketGeometryData[];
  roofs: BucketGeometryData[];
  props: GeometryData | null;
  shadow: GeometryData | null;
  buildings: DistrictBuildingMeta[];
  coveredIds: number[];
  origin: [number, number];
  bounds: { minEast: number; maxEast: number; minNorth: number; maxNorth: number };
  triangleCount: number;
}

export interface BuildGeometryOptions {
  skirtDepth?: number;
  parapetHeight?: number;
  wallFinishes?: readonly (FinishDescriptor | undefined)[];
  roofFinishes?: readonly (FinishDescriptor | undefined)[];
  /** Mapa opcional id de edificio -> estilo de muro de uso público (10..14). */
  useById?: ReadonlyMap<number, number>;
  /** true = pretiles y props de azotea; false = muros + losas planas (LOD lejano). */
  detail?: boolean;
  includeShadow?: boolean;
  excludeIds?: ReadonlySet<number>;
  /** Elevación extra de losa/muros para que la malla cubra la extrusión plana durante el traspaso. */
  roofLift?: number;
  /** Desplazamiento exterior de muros en metros (cascarón ligeramente mayor, sin z-fighting). */
  wallOutset?: number;
  minHeight?: number;
}

export type GeometryBuildingInput = {
  id: number;
  h: number;
  source: string;
  rings: number[][][];
  polygons?: number[][][][];
};

function toBufferGeometryFromData(d: GeometryData): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(d.positions, 3));
  g.setAttribute('normal', new BufferAttribute(d.normals, 3));
  g.setAttribute('uv', new BufferAttribute(d.uvs, 2));
  g.setAttribute('color', new BufferAttribute(d.colors, d.colorSize));
  g.setIndex(new BufferAttribute(d.indices, 1));
  g.computeBoundingSphere();
  return g;
}

function polygonNetArea(rings: Ring[]): number {
  let a = Math.abs(ringArea(rings[0]));
  for (let i = 1; i < rings.length; i++) a -= Math.abs(ringArea(rings[i]));
  return Math.max(0, a);
}

/** Desplaza un anillo hacia afuera del sólido (exterior hacia fuera, huecos hacia su interior). */
function outsetRing(ring: Ring, outset: number, isHole: boolean): Ring {
  if (outset === 0) return ring;
  const n = ring.length;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const prev = ring[(i + n - 1) % n];
    const cur = ring[i];
    const next = ring[(i + 1) % n];
    const e0x = cur[0] - prev[0], e0n = cur[1] - prev[1];
    const e1x = next[0] - cur[0], e1n = next[1] - cur[1];
    const l0 = Math.hypot(e0x, e0n) || 1;
    const l1 = Math.hypot(e1x, e1n) || 1;
    const n0x = e0n / l0, n0n = -e0x / l0;
    const n1x = e1n / l1, n1n = -e1x / l1;
    let mx = n0x + n1x, mn = n0n + n1n;
    const ml = Math.hypot(mx, mn);
    if (ml < 1e-4) { mx = n0x; mn = n0n; } else { mx /= ml; mn /= ml; }
    const miterScale = Math.min(1.7, 1 / Math.max(0.55, mx * n0x + mn * n0n));
    let px = cur[0] + mx * outset * miterScale;
    let pn = cur[1] + mn * outset * miterScale;
    const inside = pointInRing(px, pn, ring);
    if (isHole ? !inside : inside) {
      px = cur[0] - mx * outset * miterScale;
      pn = cur[1] - mn * outset * miterScale;
    }
    out.push([px, pn]);
  }
  return out;
}

/**
 * Núcleo puro de geometría reutilizable en Worker y hilo principal (sin DOM).
 * Soporta MultiPolygon (`polygons`) y LOD near/far; devuelve typed arrays transferibles.
 */
export function buildGeometryData(
  data: { origin: [number, number]; buildings: readonly GeometryBuildingInput[] },
  wallCount: number,
  roofCount: number,
  options?: BuildGeometryOptions,
): BuiltGeometryData {
  if (wallCount < 1 || roofCount < 1) throw new Error('Se requieren materiales de muro y techo');
  const skirt = options?.skirtDepth ?? 6;
  const parapetH = options?.parapetHeight ?? 0.44;
  const detail = options?.detail ?? true;
  const includeShadow = options?.includeShadow ?? detail;
  const roofLift = options?.roofLift ?? 0;
  const wallOutset = options?.wallOutset ?? 0;
  const minHeight = options?.minHeight ?? 2.2;
  const excluded = options?.excludeIds;

  const wallBuckets = Array.from({ length: wallCount }, () => new Bucket(3));
  const roofBuckets = Array.from({ length: roofCount }, () => new Bucket(3));
  const propsBucket = new Bucket(3);
  const shadowBucket = new Bucket(4);
  const buildings: DistrictBuildingMeta[] = [];
  const bounds = { minEast: Infinity, maxEast: -Infinity, minNorth: Infinity, maxNorth: -Infinity };

  for (const b of data.buildings) {
    if (b.id === CLOCK_FEATURE_ID || excluded?.has(b.id)) continue;
    const rawPolys: number[][][][] = b.polygons && b.polygons.length > 0
      ? b.polygons
      : (b.rings && b.rings.length > 0 ? [b.rings] : []);
    const cleanedPolys: Ring[][] = [];
    for (const raw of rawPolys) {
      if (!Array.isArray(raw) || raw.length === 0) continue;
      const outerRaw = cleanRing(raw[0]);
      if (outerRaw.length < 3) continue;
      const outer = ringArea(outerRaw) < 0 ? [...outerRaw].reverse() : outerRaw;
      const holes: Ring[] = [];
      for (let i = 1; i < raw.length; i++) {
        const hr = cleanRing(raw[i]);
        if (hr.length >= 3) holes.push(ringArea(hr) > 0 ? [...hr].reverse() : hr);
      }
      const pol = [outer, ...holes];
      if (polygonNetArea(pol) < MIN_RING_AREA) continue;
      cleanedPolys.push(pol);
    }
    if (cleanedPolys.length === 0) continue;
    cleanedPolys.sort((p, q) => polygonNetArea(q) - polygonNetArea(p));

    const h = Math.max(2.2, b.h);
    const hg = Math.max(minHeight, b.h) + roofLift;
    const primary = cleanedPolys[0];
    const area = cleanedPolys.reduce((acc, p) => acc + polygonNetArea(p), 0);

    let ce = 0, cn = 0, cw = 0;
    if (cleanedPolys.length === 1) {
      [ce, cn] = ringCentroid(primary[0]);
    } else {
      for (const p of cleanedPolys) {
        const aw = polygonNetArea(p);
        const [pcx, pcy] = ringCentroid(p[0]);
        ce += pcx * aw; cn += pcy * aw; cw += aw;
      }
      if (cw > 0) { ce /= cw; cn /= cw; }
    }

    const wIdx = chooseWallVariant({
      h,
      id: b.id,
      wallCount,
      wallFinishes: options?.wallFinishes,
      use: options?.useById?.get(b.id),
    });
    const rIdx = chooseRoofVariant({ area, id: b.id, roofCount, roofFinishes: options?.roofFinishes });
    const wallB = wallBuckets[wIdx];
    const roofB = roofBuckets[rIdx];

    const wallStarts = wallBuckets.map((wb) => wb.vertexCount);
    const roofStarts = roofBuckets.map((rb) => rb.vertexCount);
    const propsStart = propsBucket.vertexCount;
    const shadowStart = shadowBucket.vertexCount;

    let minEast = Infinity, maxEast = -Infinity, minNorth = Infinity, maxNorth = -Infinity;
    for (const p of cleanedPolys) {
      for (const pt of p[0]) {
        minEast = Math.min(minEast, pt[0]);
        maxEast = Math.max(maxEast, pt[0]);
        minNorth = Math.min(minNorth, pt[1]);
        maxNorth = Math.max(maxNorth, pt[1]);
      }
    }

    for (const pol of cleanedPolys) {
      const outer = outsetRing(pol[0], wallOutset, false);
      const holes = pol.slice(1).map((hr) => outsetRing(hr, wallOutset, true));

      // 1) Muros exteriores y de patios interiores con zócalo en faldón (skirt) y AO horneado.
      for (const ring of [outer, ...holes]) {
        let uAccum = 0;
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i];
          const c = ring[(i + 1) % ring.length];
          const dx = c[0] - a[0];
          const dn = c[1] - a[1];
          const len = Math.hypot(dx, dn);
          if (len < 0.05) continue;
          const outX = dn / len;
          const outZ = dx / len;
          const n: Vec3 = [outX, 0, outZ];
          const u0 = uAccum / WALL_BAY_METERS;
          const u1 = (uAccum + len) / WALL_BAY_METERS;
          uAccum += len;
          const pA = (y: number): Vec3 => [a[0], y, -a[1]];
          const pC = (y: number): Vec3 => [c[0], y, -c[1]];

          addOrientedQuad(
            wallB,
            pA(-skirt), pC(-skirt), pC(0), pA(0),
            n,
            [[u0, 0.012], [u1, 0.012], [u1, 0.004], [u0, 0.004]],
            [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.79, 0.79, 0.79], [0.79, 0.79, 0.79]],
          );

          const y1 = Math.min(2.5, hg * 0.42);
          const y2 = Math.max(y1, hg - 0.5);
          const levels: Array<[number, number]> = [[0, 0.79], [y1, 1.0], [y2, 1.0], [hg, 0.97]];
          for (let k = 0; k < levels.length - 1; k++) {
            const [ya, aoa] = levels[k];
            const [yb, aob] = levels[k + 1];
            if (yb - ya < 0.03) continue;
            const ca: Color3 = [aoa, aoa, aoa];
            const cb: Color3 = [aob, aob, aob];
            addOrientedQuad(
              wallB,
              pA(ya), pC(ya), pC(yb), pA(yb),
              n,
              [[u0, ya / STOREY_METERS], [u1, ya / STOREY_METERS], [u1, yb / STOREY_METERS], [u0, yb / STOREY_METERS]],
              [ca, ca, cb, cb],
            );
          }

          if (detail) {
            // Pretil de yeso claro con UV en zona lisa del acabado (ver buildDistrictGeometry).
            const t = 0.24;
            const bev = 0.055;
            const prof: Array<[number, number, number]> = [
              [-t, 0, 0.92],
              [-t, parapetH - bev, 0.95],
              [-t + bev, parapetH, 0.99],
              [0.03, parapetH, 1.0],
              [0.05, parapetH - bev, 0.98],
              [0.05, 0, 0.93],
            ];
            const tX3 = dx / len;
            const tZ3 = -dn / len;
            const pad = t * 0.55;
            const startX = a[0] - tX3 * pad;
            const startZ = -a[1] - tZ3 * pad;
            const endX = c[0] + tX3 * pad;
            const endZ = -c[1] + tZ3 * pad;

            for (let j = 0; j < prof.length - 1; j++) {
              const [d0, y0r, ao0] = prof[j];
              const [d1, y1r, ao1] = prof[j + 1];
              const dd = d1 - d0;
              const dy = y1r - y0r;
              const plen = Math.hypot(dd, dy);
              if (plen < 1e-4) continue;
              const nd = -dy / plen;
              const ny = dd / plen;
              const pn: Vec3 = norm3([nd * outX, ny, nd * outZ]);
              const q0: Vec3 = [startX + outX * d0, hg + y0r, startZ + outZ * d0];
              const q1: Vec3 = [endX + outX * d0, hg + y0r, endZ + outZ * d0];
              const q2: Vec3 = [endX + outX * d1, hg + y1r, endZ + outZ * d1];
              const q3: Vec3 = [startX + outX * d1, hg + y1r, startZ + outZ * d1];
              const c0: Color3 = [ao0, ao0, ao0];
              const c1: Color3 = [ao1, ao1, ao1];
              const warm0: Color3 = [c0[0], c0[0] * 0.99, c0[0] * 0.96];
              const warm1: Color3 = [c1[0], c1[0] * 0.99, c1[0] * 0.96];
              addOrientedQuad(
                wallB,
                q0, q1, q2, q3, pn,
                [[0.095, 0.84], [0.122, 0.84], [0.122, 0.848], [0.095, 0.848]],
                [warm0, warm0, warm1, warm1],
              );
            }
          }
        }
      }

      // 2) Losa de azotea plana con huecos preservados.
      const contourV2 = outer.map((p) => new Vector2(p[0], p[1]));
      const holeV2 = holes.map((hr) => hr.map((p) => new Vector2(p[0], p[1])));
      const tris = ShapeUtils.triangulateShape(contourV2, holeV2);
      const flat2d = [...contourV2, ...holeV2.flat()];
      const roofTint = 0.965 + (hash32(b.id * 13) % 60) / 1000;
      const rCol: Color3 = [roofTint, roofTint, roofTint];
      const upN: Vec3 = [0, 1, 0];
      for (const t of tris) {
        const p0 = flat2d[t[0]];
        const p1 = flat2d[t[1]];
        const p2 = flat2d[t[2]];
        const v0: Vec3 = [p0.x, hg, -p0.y];
        const v1: Vec3 = [p1.x, hg, -p1.y];
        const v2: Vec3 = [p2.x, hg, -p2.y];
        const cr = cross(sub(v1, v0), sub(v2, v0));
        const i0 = roofB.vert(v0, upN, v0[0] / ROOF_REPEAT_METERS, v0[2] / ROOF_REPEAT_METERS, rCol);
        const i1 = roofB.vert(v1, upN, v1[0] / ROOF_REPEAT_METERS, v1[2] / ROOF_REPEAT_METERS, rCol);
        const i2 = roofB.vert(v2, upN, v2[0] / ROOF_REPEAT_METERS, v2[2] / ROOF_REPEAT_METERS, rCol);
        if (cr[1] >= 0) roofB.tri(i0, i1, i2);
        else roofB.tri(i0, i2, i1);
      }

      // 3) Props solo en LOD cercano.
      if (detail) {
        addRoofProps(propsBucket, outer, holes, hg, b.id, area);
      }

      // 4) Sombra de contacto opcional.
      if (includeShadow) {
        const shadowY = 0.14;
        const shadowCol: Color3 = [0.17, 0.14, 0.11];
        const nOuter = outer.length;
        const innerIdx: number[] = [];
        const midIdx: number[] = [];
        const outIdx: number[] = [];
        for (let i = 0; i < nOuter; i++) {
          const prev = outer[(i + nOuter - 1) % nOuter];
          const cur = outer[i];
          const next = outer[(i + 1) % nOuter];
          const e0x = cur[0] - prev[0];
          const e0n = cur[1] - prev[1];
          const e1x = next[0] - cur[0];
          const e1n = next[1] - cur[1];
          const l0 = Math.hypot(e0x, e0n) || 1;
          const l1 = Math.hypot(e1x, e1n) || 1;
          const n0x = e0n / l0, n0n = -e0x / l0;
          const n1x = e1n / l1, n1n = -e1x / l1;
          let mx = n0x + n1x;
          let mn = n0n + n1n;
          const ml = Math.hypot(mx, mn);
          if (ml < 1e-4) { mx = n0x; mn = n0n; } else { mx /= ml; mn /= ml; }
          const miterScale = Math.min(1.7, 1 / Math.max(0.55, mx * n0x + mn * n0n));
          const mkVert = (spread: number, alpha: number): number =>
            shadowBucket.vert(
              [cur[0] + mx * spread * miterScale, shadowY, -(cur[1] + mn * spread * miterScale)],
              upN, 0, 0, shadowCol, alpha,
            );
          innerIdx.push(mkVert(0, 0.28));
          midIdx.push(mkVert(0.42, 0.15));
          outIdx.push(mkVert(1.2, 0));
        }
        for (let i = 0; i < nOuter; i++) {
          const j = (i + 1) % nOuter;
          const pairs: Array<[number, number]> = [[innerIdx[i], innerIdx[j]], [midIdx[i], midIdx[j]], [outIdx[i], outIdx[j]]];
          for (let s = 0; s < 2; s++) {
            const a0 = pairs[s][0];
            const b0 = pairs[s][1];
            const a1 = pairs[s + 1][0];
            const b1 = pairs[s + 1][1];
            const alphas: [number, number, number, number] = [
              shadowBucket.col[a0 * 4 + 3],
              shadowBucket.col[b0 * 4 + 3],
              shadowBucket.col[b1 * 4 + 3],
              shadowBucket.col[a1 * 4 + 3],
            ];
            const uvFlat: [[number, number], [number, number], [number, number], [number, number]] = [[0, 0], [0, 0], [0, 0], [0, 0]];
            const colsS: [Color3, Color3, Color3, Color3] = [shadowCol, shadowCol, shadowCol, shadowCol];
            addOrientedQuad(
              shadowBucket,
              [shadowBucket.pos[a0 * 3], shadowBucket.pos[a0 * 3 + 1], shadowBucket.pos[a0 * 3 + 2]],
              [shadowBucket.pos[b0 * 3], shadowBucket.pos[b0 * 3 + 1], shadowBucket.pos[b0 * 3 + 2]],
              [shadowBucket.pos[b1 * 3], shadowBucket.pos[b1 * 3 + 1], shadowBucket.pos[b1 * 3 + 2]],
              [shadowBucket.pos[a1 * 3], shadowBucket.pos[a1 * 3 + 1], shadowBucket.pos[b1 * 3 + 2]],
              upN, uvFlat, colsS, alphas,
            );
          }
        }
      }
    }

    bounds.minEast = Math.min(bounds.minEast, minEast);
    bounds.maxEast = Math.max(bounds.maxEast, maxEast);
    bounds.minNorth = Math.min(bounds.minNorth, minNorth);
    bounds.maxNorth = Math.max(bounds.maxNorth, maxNorth);

    const spans: VertexSpan[] = [];
    for (let i = 0; i < wallCount; i++) {
      const count = wallBuckets[i].vertexCount - wallStarts[i];
      if (count > 0) spans.push({ kind: 'wall', bucket: i, start: wallStarts[i], count });
    }
    for (let i = 0; i < roofCount; i++) {
      const count = roofBuckets[i].vertexCount - roofStarts[i];
      if (count > 0) spans.push({ kind: 'roof', bucket: i, start: roofStarts[i], count });
    }
    const shCount = shadowBucket.vertexCount - shadowStart;
    if (shCount > 0) spans.push({ kind: 'shadow', bucket: 0, start: shadowStart, count: shCount });
    const propsCount = propsBucket.vertexCount - propsStart;
    if (propsCount > 0) spans.push({ kind: 'props', bucket: 0, start: propsStart, count: propsCount });

    buildings.push({
      id: b.id,
      h,
      area,
      wallVariant: wIdx,
      roofVariant: rIdx,
      source: b.source,
      centroidEast: ce,
      centroidNorth: cn,
      centroidLngLat: localMetersToLngLat(ce, cn, data.origin),
      rings: primary,
      polygons: cleanedPolys,
      minEast,
      maxEast,
      minNorth,
      maxNorth,
      spans,
    });
  }

  const walls: BucketGeometryData[] = [];
  const roofs: BucketGeometryData[] = [];
  let triangleCount = 0;
  for (let i = 0; i < wallCount; i++) {
    if (wallBuckets[i].vertexCount > 0) {
      const data = wallBuckets[i].toData();
      triangleCount += data.indices.length / 3;
      walls.push({ bucket: i, data });
    }
  }
  for (let i = 0; i < roofCount; i++) {
    if (roofBuckets[i].vertexCount > 0) {
      const data = roofBuckets[i].toData();
      triangleCount += data.indices.length / 3;
      roofs.push({ bucket: i, data });
    }
  }
  const shadow = includeShadow && shadowBucket.vertexCount > 0 ? shadowBucket.toData() : null;
  if (shadow) triangleCount += shadow.indices.length / 3;
  const props = propsBucket.vertexCount > 0 ? propsBucket.toData() : null;
  if (props) triangleCount += props.indices.length / 3;

  return {
    walls,
    roofs,
    props,
    shadow,
    buildings,
    coveredIds: buildings.map((b) => b.id).sort((a, c) => a - c),
    origin: [...data.origin] as [number, number],
    bounds,
    triangleCount,
  };
}

export function geometryFromData(d: GeometryData): BufferGeometry {
  return toBufferGeometryFromData(d);
}

export function buildDistrictGeometry(
  data: CentroData,
  wallCount: number,
  roofCount: number,
  options?: BuildGeometryOptions,
): BuiltDistrictGeometry {
  const built = buildGeometryData(data, wallCount, roofCount, options);
  const walls: BucketGeometry[] = built.walls.map((w) => ({ bucket: w.bucket, geometry: geometryFromData(w.data) }));
  const roofs: BucketGeometry[] = built.roofs.map((r) => ({ bucket: r.bucket, geometry: geometryFromData(r.data) }));
  const shadow = built.shadow ? geometryFromData(built.shadow) : new BufferGeometry();
  const props = built.props ? geometryFromData(built.props) : null;
  return {
    walls,
    roofs,
    props,
    shadow,
    buildings: built.buildings,
    coveredIds: built.coveredIds,
    origin: built.origin,
    bounds: built.bounds,
    triangleCount: built.triangleCount,
  };
}