import type { BufferGeometry } from 'three';

type ThreeNS = typeof import('three');

/** Under 260 triangles per mesh. Representative metres, not surveyed sizes. */
export const FURNITURE_TRIANGLE_MAX = 260;
export const FURNITURE_TYPES = [
  'traffic_signals',
  'bus_stop',
  'street_lamp',
  'bench',
  'fountain',
  'memorial',
  'monument',
] as const;
export type FurnitureType = (typeof FURNITURE_TYPES)[number];

const TYPE_SET: ReadonlySet<string> = new Set(FURNITURE_TYPES);
const GRID_EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;

export interface FurniturePoint {
  type: FurnitureType;
  lng: number;
  lat: number;
  heading: number;
}

type RGB = [number, number, number];
type Vec3 = [number, number, number];

const POLE = rgb('#4a4e55');
const POLE_DARK = rgb('#2c3036');
const METAL = rgb('#8d9298');
const WOOD = rgb('#8a6244');
const WOOD_DARK = rgb('#6b4a34');
const ROOF = rgb('#5e656c');
const SIGN = rgb('#2f6ea8');
const SIGN_FACE = rgb('#d7e4f0');
const BENCH_METAL = rgb('#5c6168');
const STONE = rgb('#b7b1a6');
const STONE_DARK = rgb('#8e887e');
const STONE_LIGHT = rgb('#d4cfc4');
const WATER = rgb('#3a7eb8');
const BASIN = rgb('#9aa3a8');
const BASIN_DARK = rgb('#6e777c');
const LAMP = rgb('#f0d48a');
const RED = rgb('#c4453a');
const AMBER = rgb('#e0a03a');
const GREEN = rgb('#2f9a45');

export function isFurnitureType(value: unknown): value is FurnitureType {
  return typeof value === 'string' && TYPE_SET.has(value);
}

/** Compact rows [[type, lng, lat, heading], ...] from mobiliario.json. */
export function parseFurniture(raw: unknown): FurniturePoint[] {
  if (!Array.isArray(raw)) return [];
  const out: FurniturePoint[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 4) continue;
    if (!isFurnitureType(row[0])) continue;
    const lng = Number(row[1]);
    const lat = Number(row[2]);
    const heading = Number(row[3]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(heading)) continue;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) continue;
    out.push({ type: row[0], lng, lat, heading });
  }
  return out;
}

/** Local east/north metres. Same equirectangular frame as the vegetation grid. */
export function writeLocalMeters(
  lng: number,
  lat: number,
  origin: [number, number],
  out: [number, number],
): void {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (GRID_EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (cl * Math.PI) / 180;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  out[0] = (x - x0) / s;
  out[1] = -(y - y0) / s;
}

/**
 * Yaw so model +Z follows the road heading.
 * heading 0 = north, clockwise. Scene +Z is south when yaw is 0
 * (instance position stores -north on Z, same as vegetation).
 */
export function furnitureYawRadians(headingDeg: number): number {
  return Math.PI - (headingDeg * Math.PI) / 180;
}

export function geometryTriangles(geo: BufferGeometry): number {
  const index = geo.getIndex();
  if (index) return index.count / 3;
  const pos = geo.getAttribute('position');
  return pos ? pos.count / 3 : 0;
}

export function geometryMinY(geo: BufferGeometry): number {
  const pos = geo.getAttribute('position');
  let minY = Infinity;
  for (let i = 0; i < pos.count; i++) minY = Math.min(minY, pos.getY(i));
  return minY;
}

function rgb(hex: string): RGB {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

class Acc {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];

  addTri(a: Vec3, b: Vec3, c: Vec3, color: RGB): void {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-8) return;
    nx /= len;
    ny /= len;
    nz /= len;
    this.push(a, nx, ny, nz, color);
    this.push(b, nx, ny, nz, color);
    this.push(c, nx, ny, nz, color);
  }

  addQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, color: RGB, outwardFrom: Vec3): void {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const mx = (a[0] + b[0] + c[0]) / 3 - outwardFrom[0];
    const my = (a[1] + b[1] + c[1]) / 3 - outwardFrom[1];
    const mz = (a[2] + b[2] + c[2]) / 3 - outwardFrom[2];
    if (nx * mx + ny * my + nz * mz < 0) {
      this.addTri(a, c, b, color);
      this.addTri(a, d, c, color);
      return;
    }
    this.addTri(a, b, c, color);
    this.addTri(a, c, d, color);
  }

  private push(p: Vec3, nx: number, ny: number, nz: number, color: RGB): void {
    this.pos.push(p[0], p[1], p[2]);
    this.nor.push(nx, ny, nz);
    this.col.push(color[0], color[1], color[2]);
  }
}

function addBox(acc: Acc, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, color: RGB): void {
  const c: Vec3 = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
  const v: Vec3[] = [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
  const faces: Array<[number, number, number, number]> = [
    [0, 1, 2, 3],
    [4, 5, 6, 7],
    [0, 4, 7, 3],
    [1, 5, 6, 2],
    [0, 1, 5, 4],
    [3, 2, 6, 7],
  ];
  for (const [i, j, k, l] of faces) acc.addQuad(v[i], v[j], v[k], v[l], color, c);
}

function addPrism(
  acc: Acc,
  cx: number,
  cz: number,
  radius: number,
  y0: number,
  y1: number,
  sides: number,
  color: RGB,
  caps: boolean,
): void {
  const mid: Vec3 = [cx, (y0 + y1) / 2, cz];
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const x0 = cx + Math.cos(a0) * radius;
    const z0 = cz + Math.sin(a0) * radius;
    const x1 = cx + Math.cos(a1) * radius;
    const z1 = cz + Math.sin(a1) * radius;
    acc.addQuad([x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], color, mid);
  }
  if (!caps) return;
  const top: Vec3 = [cx, y1, cz];
  const bot: Vec3 = [cx, y0, cz];
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const x0 = cx + Math.cos(a0) * radius;
    const z0 = cz + Math.sin(a0) * radius;
    const x1 = cx + Math.cos(a1) * radius;
    const z1 = cz + Math.sin(a1) * radius;
    acc.addTri(top, [x1, y1, z1], [x0, y1, z0], color);
    acc.addTri(bot, [x0, y0, z0], [x1, y0, z1], color);
  }
}

function addFan(acc: Acc, cx: number, cz: number, radius: number, y: number, sides: number, color: RGB): void {
  const center: Vec3 = [cx, y, cz];
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    acc.addTri(
      center,
      [cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius],
      [cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius],
      color,
    );
  }
}

function finish(three: ThreeNS, acc: Acc, name: string): BufferGeometry {
  const triangles = acc.pos.length / 9;
  if (triangles >= FURNITURE_TRIANGLE_MAX) {
    throw new Error(`${name} has ${triangles} triangles, budget is under ${FURNITURE_TRIANGLE_MAX}`);
  }
  let minY = Infinity;
  for (let i = 1; i < acc.pos.length; i += 3) minY = Math.min(minY, acc.pos[i]);
  if (minY !== 0) throw new Error(`${name} base is ${minY}, expected y=0`);
  const geo = new three.BufferGeometry();
  geo.setAttribute('position', new three.Float32BufferAttribute(acc.pos, 3));
  geo.setAttribute('normal', new three.Float32BufferAttribute(acc.nor, 3));
  geo.setAttribute('color', new three.Float32BufferAttribute(acc.col, 3));
  return geo;
}

/** Pole, side arm, housing, red / amber / green lenses. Representative 4.2 m mast. */
export function buildTrafficLightGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addPrism(acc, 0, 0, 0.07, 0, 4.2, 6, POLE, true);
  addBox(acc, 0.04, 3.52, -0.045, 1.18, 3.66, 0.045, POLE_DARK);
  addBox(acc, 1.02, 2.82, -0.11, 1.28, 3.58, 0.11, POLE_DARK);
  addBox(acc, 1.07, 3.34, 0.11, 1.23, 3.5, 0.16, RED);
  addBox(acc, 1.07, 3.12, 0.11, 1.23, 3.28, 0.16, AMBER);
  addBox(acc, 1.07, 2.9, 0.11, 1.23, 3.06, 0.16, GREEN);
  return finish(three, acc, 'traffic_signals');
}

/** Roof, bench and sign. Representative shelter, not a surveyed stop. */
export function buildBusShelterGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -1.45, 0, -0.55, -1.33, 2.28, -0.43, METAL);
  addBox(acc, 1.33, 0, -0.55, 1.45, 2.28, -0.43, METAL);
  addBox(acc, -1.55, 2.22, -0.7, 1.55, 2.32, 0.62, ROOF);
  addBox(acc, -1.4, 0.9, -0.58, 1.4, 2.05, -0.52, SIGN_FACE);
  addBox(acc, -0.7, 0.42, -0.16, 0.7, 0.5, 0.22, WOOD);
  addBox(acc, -0.62, 0, -0.1, -0.52, 0.42, 0.02, WOOD_DARK);
  addBox(acc, 0.52, 0, -0.1, 0.62, 0.42, 0.02, WOOD_DARK);
  addBox(acc, 1.55, 0, 0.15, 1.63, 2.55, 0.23, METAL);
  addBox(acc, 1.48, 2.15, 0.08, 1.7, 2.48, 0.3, SIGN);
  return finish(three, acc, 'bus_stop');
}

/** Pole and lamp head. Representative 6 m post; OSM has no height here. */
export function buildLampPostGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addPrism(acc, 0, 0, 0.06, 0, 5.7, 6, POLE, true);
  addBox(acc, 0.02, 5.42, -0.04, 0.72, 5.54, 0.04, POLE_DARK);
  addBox(acc, 0.52, 5.28, -0.14, 0.86, 5.46, 0.14, POLE_DARK);
  addBox(acc, 0.56, 5.18, -0.1, 0.82, 5.28, 0.1, LAMP);
  return finish(three, acc, 'street_lamp');
}

/** Seat, back and legs. Representative 1.8 m bench. */
export function buildBenchGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.9, 0.42, -0.18, 0.9, 0.5, 0.18, WOOD);
  addBox(acc, -0.9, 0.62, -0.2, 0.9, 0.96, -0.12, WOOD);
  addBox(acc, -0.78, 0, -0.14, -0.68, 0.42, -0.04, BENCH_METAL);
  addBox(acc, -0.78, 0, 0.04, -0.68, 0.42, 0.14, BENCH_METAL);
  addBox(acc, 0.68, 0, -0.14, 0.78, 0.42, -0.04, BENCH_METAL);
  addBox(acc, 0.68, 0, 0.04, 0.78, 0.42, 0.14, BENCH_METAL);
  return finish(three, acc, 'bench');
}

/** Octagonal basin and blue water disc. Representative basin, not a surveyed fountain. */
export function buildFountainGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addPrism(acc, 0, 0, 1.15, 0, 0.42, 8, BASIN, false);
  addPrism(acc, 0, 0, 0.92, 0.06, 0.36, 8, BASIN_DARK, false);
  const rim: Vec3 = [0, 0.2, 0];
  for (let i = 0; i < 8; i++) {
    const a0 = (i / 8) * Math.PI * 2;
    const a1 = ((i + 1) / 8) * Math.PI * 2;
    const ox0 = Math.cos(a0);
    const oz0 = Math.sin(a0);
    const ox1 = Math.cos(a1);
    const oz1 = Math.sin(a1);
    acc.addQuad(
      [ox0 * 0.92, 0.36, oz0 * 0.92],
      [ox1 * 0.92, 0.36, oz1 * 0.92],
      [ox1 * 1.15, 0.42, oz1 * 1.15],
      [ox0 * 1.15, 0.42, oz0 * 1.15],
      BASIN,
      rim,
    );
  }
  addFan(acc, 0, 0, 0.9, 0.28, 8, WATER);
  return finish(three, acc, 'fountain');
}

/** Stepped stone plinth. Shared by memorial and monument nodes; not a measured monument. */
export function buildMemorialGeometry(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.8, 0, -0.8, 0.8, 0.28, 0.8, STONE_DARK);
  addBox(acc, -0.58, 0.28, -0.58, 0.58, 0.5, 0.58, STONE);
  addBox(acc, -0.26, 0.5, -0.26, 0.26, 1.9, 0.26, STONE_LIGHT);
  addBox(acc, -0.36, 1.9, -0.36, 0.36, 2.06, 0.36, STONE);
  return finish(three, acc, 'memorial');
}

export function buildFurnitureGeometry(type: FurnitureType, three: ThreeNS): BufferGeometry {
  switch (type) {
    case 'traffic_signals':
      return buildTrafficLightGeometry(three);
    case 'bus_stop':
      return buildBusShelterGeometry(three);
    case 'street_lamp':
      return buildLampPostGeometry(three);
    case 'bench':
      return buildBenchGeometry(three);
    case 'fountain':
      return buildFountainGeometry(three);
    case 'memorial':
    case 'monument':
      return buildMemorialGeometry(three);
    default:
      return buildMemorialGeometry(three);
  }
}
