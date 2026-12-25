import type { BufferGeometry } from 'three';

type ThreeNS = typeof import('three');

/**
 * Under 400 triangles per mesh. Sizes are representative metres except the
 * obelisk height, which is the OSM `height=12.5` tag on the only obelisk.
 * Bases sit on y=0. Colours are per vertex. Nothing here is a surveyed kit.
 */
export const PARK_PROP_TRIANGLE_MAX = 400;
export const PARK_PROP_TYPES = [
  'slide',
  'swing',
  'climber',
  'seesaw',
  'fountain',
  'bust',
  'obelisk',
  'cross',
  'gym',
] as const;
export type ParkPropType = (typeof PARK_PROP_TYPES)[number];

const TYPE_SET: ReadonlySet<string> = new Set(PARK_PROP_TYPES);
const GRID_EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;

export interface ParkPropPoint {
  type: ParkPropType;
  lng: number;
  lat: number;
  heading: number;
}

type RGB = [number, number, number];
type Vec3 = [number, number, number];

const RED = rgb('#e23d3d');
const YELLOW = rgb('#f2c14e');
const BLUE = rgb('#2f7de1');
const GREEN = rgb('#2fad4a');
const ORANGE = rgb('#f07a24');
const METAL = rgb('#5e666e');
const WATER = rgb('#3a8fd4');
const WATER_DEEP = rgb('#1d6aaf');
const BASIN = rgb('#d5dbe2');
const BASIN_DARK = rgb('#8ea0ae');
const STONE = rgb('#c4b8a6');
const STONE_DARK = rgb('#8d8274');
const BRONZE = rgb('#b08a56');
const GYM = rgb('#3d4a55');
const PAD = rgb('#d64545');

export function isParkPropType(value: unknown): value is ParkPropType {
  return typeof value === 'string' && TYPE_SET.has(value);
}

/** Compact rows [[type, lng, lat, heading], ...] from parque.json. */
export function parseParkProps(raw: unknown): ParkPropPoint[] {
  if (!Array.isArray(raw)) return [];
  const out: ParkPropPoint[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 4) continue;
    if (!isParkPropType(row[0])) continue;
    const lng = Number(row[1]);
    const lat = Number(row[2]);
    const heading = Number(row[3]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(heading)) continue;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) continue;
    out.push({ type: row[0], lng, lat, heading });
  }
  return out;
}

/** Local east/north metres. Same equirectangular frame as the furniture grid. */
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
 * Yaw so model +Z follows heading.
 * heading 0 = north, clockwise. Scene +Z is south when yaw is 0.
 */
export function parkPropYawRadians(headingDeg: number): number {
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

function addRamp(
  acc: Acc,
  x0: number,
  x1: number,
  z0: number,
  y0: number,
  z1: number,
  y1: number,
  thick: number,
  color: RGB,
): void {
  const yb0 = y0 - thick;
  const yb1 = y1 - thick;
  const top: Vec3[] = [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
  const bot: Vec3[] = [
    [x0, yb0, z0],
    [x1, yb0, z0],
    [x1, yb1, z1],
    [x0, yb1, z1],
  ];
  const inside: Vec3 = [(x0 + x1) / 2, (y0 + y1) / 2 - thick / 2, (z0 + z1) / 2];
  acc.addQuad(top[0], top[1], top[2], top[3], color, inside);
  acc.addQuad(bot[0], bot[3], bot[2], bot[1], color, inside);
  acc.addQuad(top[0], bot[0], bot[1], top[1], color, inside);
  acc.addQuad(top[1], bot[1], bot[2], top[2], color, inside);
  acc.addQuad(top[2], bot[2], bot[3], top[3], color, inside);
  acc.addQuad(top[3], bot[3], bot[0], top[0], color, inside);
}

function addTaperSquare(acc: Acc, y0: number, y1: number, r0: number, r1: number, color: RGB): void {
  const b: Vec3[] = [
    [-r0, y0, -r0],
    [r0, y0, -r0],
    [r0, y0, r0],
    [-r0, y0, r0],
  ];
  const t: Vec3[] = [
    [-r1, y1, -r1],
    [r1, y1, -r1],
    [r1, y1, r1],
    [-r1, y1, r1],
  ];
  const mid: Vec3 = [0, (y0 + y1) / 2, 0];
  acc.addQuad(b[0], b[1], t[1], t[0], color, mid);
  acc.addQuad(b[1], b[2], t[2], t[1], color, mid);
  acc.addQuad(b[2], b[3], t[3], t[2], color, mid);
  acc.addQuad(b[3], b[0], t[0], t[3], color, mid);
}

function addPyramid(acc: Acc, y0: number, y1: number, radius: number, color: RGB): void {
  const top: Vec3 = [0, y1, 0];
  const c: Vec3[] = [
    [-radius, y0, -radius],
    [radius, y0, -radius],
    [radius, y0, radius],
    [-radius, y0, radius],
  ];
  const inside: Vec3 = [0, (y0 + y1) / 2, 0];
  acc.addQuad(c[0], c[1], top, top, color, inside);
  acc.addQuad(c[1], c[2], top, top, color, inside);
  acc.addQuad(c[2], c[3], top, top, color, inside);
  acc.addQuad(c[3], c[0], top, top, color, inside);
}

function finish(three: ThreeNS, acc: Acc, name: string): BufferGeometry {
  const triangles = acc.pos.length / 9;
  if (triangles >= PARK_PROP_TRIANGLE_MAX) {
    throw new Error(`${name} has ${triangles} triangles, budget is under ${PARK_PROP_TRIANGLE_MAX}`);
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

/** Ladder, platform and red chute. Representative 3.2 m slide, not a surveyed kit. */
function buildSlide(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.34, 0, -1.05, -0.22, 1.05, -0.93, YELLOW);
  addBox(acc, 0.22, 0, -1.05, 0.34, 1.05, -0.93, YELLOW);
  addBox(acc, -0.34, 0, -0.5, -0.22, 1.05, -0.38, YELLOW);
  addBox(acc, 0.22, 0, -0.5, 0.34, 1.05, -0.38, YELLOW);
  addBox(acc, -0.4, 0.98, -1.15, 0.4, 1.1, -0.32, BLUE);
  addBox(acc, -0.26, 0, -1.55, -0.14, 1.02, -1.43, YELLOW);
  addBox(acc, 0.14, 0, -1.55, 0.26, 1.02, -1.43, YELLOW);
  addBox(acc, -0.26, 0.28, -1.55, 0.26, 0.36, -1.43, ORANGE);
  addBox(acc, -0.26, 0.56, -1.55, 0.26, 0.64, -1.43, ORANGE);
  addBox(acc, -0.26, 0.82, -1.55, 0.26, 0.9, -1.43, ORANGE);
  addRamp(acc, -0.32, 0.32, -0.32, 1.02, 1.55, 0.16, 0.07, RED);
  addBox(acc, -0.4, 0.2, 0.1, -0.32, 0.72, 1.35, YELLOW);
  addBox(acc, 0.32, 0.2, 0.1, 0.4, 0.72, 1.35, YELLOW);
  return finish(three, acc, 'slide');
}

/** Frame, two seats. Representative swing, about 2.5 m across. */
function buildSwing(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -1.25, 0, -0.9, -1.1, 2.15, -0.75, YELLOW);
  addBox(acc, 1.1, 0, -0.9, 1.25, 2.15, -0.75, YELLOW);
  addBox(acc, -1.25, 0, 0.75, -1.1, 2.15, 0.9, YELLOW);
  addBox(acc, 1.1, 0, 0.75, 1.25, 2.15, 0.9, YELLOW);
  addBox(acc, -1.25, 2.05, -0.08, 1.25, 2.2, 0.08, BLUE);
  addBox(acc, -0.55, 0.52, -0.03, -0.48, 2.05, 0.03, METAL);
  addBox(acc, -0.12, 0.52, -0.03, -0.05, 2.05, 0.03, METAL);
  addBox(acc, 0.05, 0.52, -0.03, 0.12, 2.05, 0.03, METAL);
  addBox(acc, 0.48, 0.52, -0.03, 0.55, 2.05, 0.03, METAL);
  addBox(acc, -0.62, 0.4, -0.16, 0.02, 0.5, 0.16, RED);
  addBox(acc, 0.02, 0.4, -0.16, 0.66, 0.5, 0.16, GREEN);
  return finish(three, acc, 'swing');
}

/** Four posts and rungs. Representative climbing frame, 1.7 m square. */
function buildClimber(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  const posts: Array<[number, number]> = [
    [-0.75, -0.75],
    [0.75, -0.75],
    [-0.75, 0.75],
    [0.75, 0.75],
  ];
  for (const [x, z] of posts) addBox(acc, x - 0.07, 0, z - 0.07, x + 0.07, 1.7, z + 0.07, GREEN);
  addBox(acc, -0.82, 1.55, -0.82, 0.82, 1.67, -0.68, ORANGE);
  addBox(acc, -0.82, 1.55, 0.68, 0.82, 1.67, 0.82, ORANGE);
  addBox(acc, -0.82, 1.55, -0.68, -0.68, 1.67, 0.68, ORANGE);
  addBox(acc, 0.68, 1.55, -0.68, 0.82, 1.67, 0.68, ORANGE);
  addBox(acc, -0.75, 0.42, -0.06, 0.75, 0.52, 0.06, YELLOW);
  addBox(acc, -0.06, 0.82, -0.75, 0.06, 0.92, 0.75, RED);
  addBox(acc, -0.75, 1.18, -0.06, 0.75, 1.28, 0.06, YELLOW);
  return finish(three, acc, 'climber');
}

/** Plank and fulcrum. Representative seesaw, 2.8 m long. */
function buildSeesaw(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.14, 0, -0.18, 0.14, 0.36, 0.18, RED);
  addBox(acc, -0.16, 0.3, -1.4, 0.16, 0.4, 1.4, YELLOW);
  addBox(acc, -0.24, 0.4, -1.4, 0.24, 0.5, -1.05, RED);
  addBox(acc, -0.24, 0.4, 1.05, 0.24, 0.5, 1.4, BLUE);
  addBox(acc, -0.04, 0.5, -1.32, 0.04, 0.78, -1.22, METAL);
  addBox(acc, -0.04, 0.5, 1.22, 0.04, 0.78, 1.32, METAL);
  return finish(three, acc, 'seesaw');
}

/** Three basins and water discs. Representative fountain, not a surveyed basin. */
function buildFountain(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addPrism(acc, 0, 0, 1.2, 0, 0.28, 8, BASIN, false);
  addPrism(acc, 0, 0, 0.78, 0.28, 0.52, 8, BASIN_DARK, false);
  addPrism(acc, 0, 0, 0.4, 0.52, 0.74, 8, BASIN, false);
  addFan(acc, 0, 0, 1.02, 0.2, 8, WATER);
  addFan(acc, 0, 0, 0.62, 0.44, 8, WATER_DEEP);
  addFan(acc, 0, 0, 0.28, 0.66, 8, WATER);
  addPrism(acc, 0, 0, 0.06, 0.66, 1.15, 6, WATER_DEEP, true);
  return finish(three, acc, 'fountain');
}

/**
 * Stepped pedestal and a generic head. Not a portrait of the named person.
 * memorial and monument nodes share this mesh.
 */
function buildBust(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.62, 0, -0.62, 0.62, 0.22, 0.62, STONE_DARK);
  addBox(acc, -0.4, 0.22, -0.4, 0.4, 1.2, 0.4, STONE);
  addBox(acc, -0.32, 1.2, -0.18, 0.32, 1.42, 0.22, BRONZE);
  addPrism(acc, 0, 0.04, 0.16, 1.42, 1.78, 6, BRONZE, true);
  return finish(three, acc, 'bust');
}

/**
 * Shaft to 12.5 m. Height is the OSM tag on way 1273979359, the only obelisk.
 * The shaft width is representative; OSM has no width.
 */
function buildObelisk(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.7, 0, -0.7, 0.7, 0.35, 0.7, STONE_DARK);
  addTaperSquare(acc, 0.35, 11.15, 0.48, 0.2, STONE);
  addPyramid(acc, 11.15, 12.5, 0.2, STONE_DARK);
  return finish(three, acc, 'obelisk');
}

/** Wayside cross. Representative 2.2 m, no height tag in the extract. */
function buildCross(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.32, 0, -0.32, 0.32, 0.16, 0.32, STONE_DARK);
  addBox(acc, -0.08, 0.16, -0.08, 0.08, 2.2, 0.08, STONE);
  addBox(acc, -0.58, 1.42, -0.07, 0.58, 1.64, 0.07, STONE);
  return finish(three, acc, 'cross');
}

/** Bar, seat and bench. Representative outdoor machine, not an equipment inventory. */
function buildGym(three: ThreeNS): BufferGeometry {
  const acc = new Acc();
  addBox(acc, -0.9, 0, -0.08, -0.76, 1.55, 0.08, GYM);
  addBox(acc, 0.76, 0, -0.08, 0.9, 1.55, 0.08, GYM);
  addBox(acc, -0.9, 1.42, -0.08, 0.9, 1.55, 0.08, METAL);
  addBox(acc, -0.08, 0, 0.02, 0.08, 0.48, 0.14, GYM);
  addBox(acc, -0.28, 0.42, -0.16, 0.28, 0.54, 0.22, PAD);
  addBox(acc, -0.55, 0.28, 0.48, 0.55, 0.38, 1.05, PAD);
  addBox(acc, -0.42, 0, 0.55, -0.3, 0.28, 0.67, GYM);
  addBox(acc, 0.3, 0, 0.55, 0.42, 0.28, 0.67, GYM);
  return finish(three, acc, 'gym');
}

export function buildParkPropGeometry(type: ParkPropType, three: ThreeNS): BufferGeometry {
  switch (type) {
    case 'slide':
      return buildSlide(three);
    case 'swing':
      return buildSwing(three);
    case 'climber':
      return buildClimber(three);
    case 'seesaw':
      return buildSeesaw(three);
    case 'fountain':
      return buildFountain(three);
    case 'bust':
      return buildBust(three);
    case 'obelisk':
      return buildObelisk(three);
    case 'cross':
      return buildCross(three);
    case 'gym':
      return buildGym(three);
    default:
      return buildBust(three);
  }
}
