import type { BufferGeometry, Color, Matrix4, Vector3 } from 'three';

type ThreeNS = typeof import('three');

export const VEGETATION_ORIGIN: [number, number] = [-98.7318009, 20.1275717];
export const VEGETATION_MIN_ZOOM = 15.5;
export const TREE_VARIANT_COUNT = 4;
export const TREE_TRIANGLE_MIN = 250;
export const TREE_TRIANGLE_MAX = 900;
export const SHADOW_ALPHA_CENTER = 0.27;
export const SHADOW_RADIUS = 0.68;
export const TREE_LOD_TRIANGLE_MIN = 60;
export const TREE_LOD_TRIANGLE_MAX = 90;
export const TREE_GRID_CELL_M = 250;
export const TREE_VIEW_PADDING_M = 250;
export const TREE_SELECTION_RADIUS_M = 900;
export const TREE_MAX_VISIBLE = 1200;
export const TREE_NEAR_LOD = 250;
export const TREE_ORIGIN_REBASE_M = 1000;
export const TREE_GRID_CELL_CAPACITY = 512;

export type CityTreeSource = 'node' | 'row' | 'wood';

const GRID_EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;
const CITY_TREE_SOURCES: readonly CityTreeSource[] = ['node', 'row', 'wood'];

export interface TreePoint {
  lng: number;
  lat: number;
  crownM: number;
  tone: number;
  osmId: number | null;
  source?: 'plaza' | CityTreeSource;
}

export interface TreeVariantSpec {
  readonly name: string;
  readonly heightFactor: number;
  readonly lobeCount: number;
  readonly branchCount: number;
  readonly trunkHeight: number;
  readonly trunkRadius: number;
  readonly paletteLow: string;
  readonly paletteMid: string;
  readonly paletteHigh: string;
}

export const TREE_VARIANTS: readonly TreeVariantSpec[] = [
  {
    name: 'laurel redonda',
    heightFactor: 0.95,
    lobeCount: 6,
    branchCount: 2,
    trunkHeight: 0.46,
    trunkRadius: 0.026,
    paletteLow: '#4f6d38',
    paletteMid: '#73944a',
    paletteHigh: '#94b15d',
  },
  {
    name: 'fresno alto',
    heightFactor: 1.34,
    lobeCount: 5,
    branchCount: 3,
    trunkHeight: 0.72,
    trunkRadius: 0.022,
    paletteLow: '#4c6a35',
    paletteMid: '#6f9147',
    paletteHigh: '#8fae5a',
  },
  {
    name: 'jacaranda ancha',
    heightFactor: 0.82,
    lobeCount: 6,
    branchCount: 3,
    trunkHeight: 0.36,
    trunkRadius: 0.03,
    paletteLow: '#496b3a',
    paletteMid: '#6d914d',
    paletteHigh: '#8bb062',
  },
  {
    name: 'cipres esbelto',
    heightFactor: 1.56,
    lobeCount: 7,
    branchCount: 2,
    trunkHeight: 0.34,
    trunkRadius: 0.02,
    paletteLow: '#486338',
    paletteMid: '#6a8a4b',
    paletteHigh: '#88a85f',
  },
];

export interface VariantGeometry {
  variant: number;
  trunk: BufferGeometry;
  crown: BufferGeometry;
  trunkTriangles: number;
  crownTriangles: number;
  triangles: number;
}

export interface LodGeometry {
  variant: number;
  geometry: BufferGeometry;
  triangles: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lee exclusivamente puntos reales kind='tree' de plaza.geojson; nunca inventa árboles. */
export function parseTreeFeatures(raw: unknown): TreePoint[] {
  if (!isRecord(raw) || !Array.isArray(raw.features)) return [];
  const trees: TreePoint[] = [];
  for (const feature of raw.features) {
    if (!isRecord(feature) || !isRecord(feature.properties) || !isRecord(feature.geometry)) continue;
    const props = feature.properties;
    if (props.kind !== 'tree') continue;
    const geometry = feature.geometry;
    if (geometry.type !== 'Point' || !Array.isArray(geometry.coordinates) || geometry.coordinates.length < 2) continue;
    const lng = Number(geometry.coordinates[0]);
    const lat = Number(geometry.coordinates[1]);
    const crownM = Number(props.crown_m);
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(crownM) || crownM <= 0) continue;
    const toneRaw = Number(props.tone);
    const tone = Number.isFinite(toneRaw)
      ? ((Math.trunc(toneRaw) % TREE_VARIANT_COUNT) + TREE_VARIANT_COUNT) % TREE_VARIANT_COUNT
      : 0;
    const osmRaw = Number(props.osm_id);
    trees.push({
      lng,
      lat,
      crownM,
      tone,
      osmId: Number.isFinite(osmRaw) ? osmRaw : null,
    });
  }
  return trees;
}

/** Lee el array compacto [lng, lat, crown_m, source] de la ciudad; ignora filas inválidas. */
export function parseCityTrees(raw: unknown): TreePoint[] {
  if (!Array.isArray(raw)) return [];
  const trees: TreePoint[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 4) continue;
    const lng = Number(entry[0]);
    const lat = Number(entry[1]);
    const crownM = Number(entry[2]);
    const sourceRaw = entry[3];
    if (
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      !Number.isFinite(crownM) ||
      crownM <= 0 ||
      lng < -180 ||
      lng > 180 ||
      lat < -90 ||
      lat > 90
    ) {
      continue;
    }
    if (typeof sourceRaw !== 'string') continue;
    const source = sourceRaw as CityTreeSource;
    if (!CITY_TREE_SOURCES.includes(source)) continue;
    const sourceSalt = source === 'node' ? 0 : source === 'row' ? 1 : 2;
    const lngQ = Math.round(lng * 1e6) >>> 0;
    const latQ = Math.round(Math.abs(lat) * 1e6) >>> 0;
    const tone = hash32(lngQ ^ Math.imul(latQ, 0x9e3779b1) ^ (sourceSalt * 0x45d9f3b)) % TREE_VARIANT_COUNT;
    trees.push({ lng, lat, crownM, tone, osmId: null, source });
  }
  return trees;
}

/** Proyecta lng/lat a metros locales este/norte sobre un arreglo reutilizable. */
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

/** Distancia aproximada en metros entre dos coordenadas lng/lat. */
export function lngLatDistanceMeters(a: [number, number], b: [number, number]): number {
  const latMid = ((a[1] + b[1]) * 0.5 * Math.PI) / 180;
  const dx = ((b[0] - a[0]) * Math.PI / 180) * 6378137 * Math.cos(latMid);
  const dy = ((b[1] - a[1]) * Math.PI / 180) * 6378137;
  return Math.hypot(dx, dy);
}

export function lngLatDistanceMetersTo(origin: [number, number], lng: number, lat: number): number {
  const latMid = ((origin[1] + lat) * 0.5 * Math.PI) / 180;
  const dx = ((lng - origin[0]) * Math.PI / 180) * 6378137 * Math.cos(latMid);
  const dy = ((lat - origin[1]) * Math.PI / 180) * 6378137;
  return Math.hypot(dx, dy);
}

export function shouldRebaseLocalOrigin(
  origin: [number, number],
  center: [number, number],
  thresholdM = TREE_ORIGIN_REBASE_M,
): boolean {
  return lngLatDistanceMeters(origin, center) > thresholdM;
}

export function shouldRebaseLocalOriginTo(
  origin: [number, number],
  lng: number,
  lat: number,
  thresholdM = TREE_ORIGIN_REBASE_M,
): boolean {
  return lngLatDistanceMetersTo(origin, lng, lat) > thresholdM;
}

export function packTreeGridCell(cx: number, cy: number): number {
  return (cx + 32768) * 65536 + (cy + 32768);
}

export function unpackTreeGridCell(key: number): [number, number] {
  const cy = (key % 65536) - 32768;
  const cx = Math.floor(key / 65536) - 32768;
  return [cx, cy];
}

export function treeGridKeyFromMeters(east: number, north: number): number {
  return packTreeGridCell(
    Math.floor(east / TREE_GRID_CELL_M),
    Math.floor(north / TREE_GRID_CELL_M),
  );
}

function hash32(n: number): number {
  let h = (n | 0) ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function treeSeed(tree: TreePoint): number {
  const lngQ = Math.round(tree.lng * 1e6) >>> 0;
  const latQ = Math.round(Math.abs(tree.lat) * 1e6) >>> 0;
  let seed = hash32(lngQ ^ Math.imul(latQ, 0x9e3779b1));
  if (tree.osmId !== null) seed = hash32(seed ^ hash32(tree.osmId));
  return seed >>> 0;
}

function unitFromSeed(seed: number, salt: number): number {
  return (hash32(seed ^ Math.imul(salt, 0x85ebca6b)) >>> 0) / 4294967296;
}

export function treeVariantIndex(tree: TreePoint): number {
  return ((Math.trunc(tree.tone) % TREE_VARIANT_COUNT) + TREE_VARIANT_COUNT) % TREE_VARIANT_COUNT;
}

export function treeVariation(tree: TreePoint): number {
  return 0.9 + 0.2 * unitFromSeed(treeSeed(tree), 11);
}

export function treeScale(tree: TreePoint): number {
  return tree.crownM * treeVariation(tree);
}

export function treeRotation(tree: TreePoint): number {
  return unitFromSeed(treeSeed(tree), 23) * Math.PI * 2;
}

export function treeTint(tree: TreePoint): [number, number, number] {
  const seed = treeSeed(tree);
  return [
    0.93 + 0.12 * unitFromSeed(seed, 31),
    0.94 + 0.1 * unitFromSeed(seed, 37),
    0.9 + 0.12 * unitFromSeed(seed, 41),
  ];
}

export function treeHeightMeters(tree: TreePoint): number {
  return treeScale(tree) * TREE_VARIANTS[treeVariantIndex(tree)].heightFactor;
}

export function createTreeInstanceMatrix(
  east: number,
  north: number,
  up: number,
  scale: number,
  rotation: number,
  three: ThreeNS,
): Matrix4 {
  const position = new three.Vector3(east, up, -north);
  const quaternion = new three.Quaternion().setFromAxisAngle(new three.Vector3(0, 1, 0), rotation);
  const size = new three.Vector3(scale, scale, scale);
  return new three.Matrix4().compose(position, quaternion, size);
}

export function createShadowInstanceMatrix(
  east: number,
  north: number,
  up: number,
  scale: number,
  three: ThreeNS,
): Matrix4 {
  const position = new three.Vector3(east, up, -north);
  const quaternion = new three.Quaternion();
  const size = new three.Vector3(scale * SHADOW_RADIUS, 1, scale * SHADOW_RADIUS);
  return new three.Matrix4().compose(position, quaternion, size);
}

interface IcoSphere {
  verts: Vector3[];
  faces: Array<[number, number, number]>;
}

const icoCache = new Map<number, IcoSphere>();

function makeIcosphere(detail: number, three: ThreeNS): IcoSphere {
  const cached = icoCache.get(detail);
  if (cached) return cached;
  const t = (1 + Math.sqrt(5)) / 2;
  const verts: Vector3[] = [
    [-1, t, 0],
    [1, t, 0],
    [-1, -t, 0],
    [1, -t, 0],
    [0, -1, t],
    [0, 1, t],
    [0, -1, -t],
    [0, 1, -t],
    [t, 0, -1],
    [t, 0, 1],
    [-t, 0, -1],
    [-t, 0, 1],
  ].map(([x, y, z]) => new three.Vector3(x, y, z).normalize());
  let faces: Array<[number, number, number]> = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];
  faces = faces.map(([a, b, c]) => {
    const pa = verts[a];
    const pb = verts[b];
    const pc = verts[c];
    const normal = pc.clone().sub(pa).cross(pb.clone().sub(pa));
    return normal.dot(pa) < 0 ? ([a, c, b] as [number, number, number]) : ([a, b, c] as [number, number, number]);
  });
  for (let d = 0; d < detail; d++) {
    const midCache = new Map<string, number>();
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const existing = midCache.get(key);
      if (existing !== undefined) return existing;
      const index = verts.length;
      verts.push(verts[a].clone().add(verts[b]).normalize());
      midCache.set(key, index);
      return index;
    };
    const next: Array<[number, number, number]> = [];
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  const result: IcoSphere = { verts, faces };
  icoCache.set(detail, result);
  return result;
}

interface LobeSpec {
  center: [number, number, number];
  radii: [number, number, number];
  detail: number;
  seed: number;
}

interface CrownShape {
  centerY: number;
  rx: number;
  ry: number;
  rz: number;
  lobeRadius: number;
  lobeYScale: number;
}

const CROWN_SHAPES: readonly CrownShape[] = [
  { centerY: 0.62, rx: 0.34, ry: 0.28, rz: 0.34, lobeRadius: 0.2, lobeYScale: 1.0 },
  { centerY: 0.82, rx: 0.16, ry: 0.14, rz: 0.16, lobeRadius: 0.12, lobeYScale: 1.0 },
  { centerY: 0.5, rx: 0.42, ry: 0.16, rz: 0.38, lobeRadius: 0.16, lobeYScale: 0.8 },
  { centerY: 0.74, rx: 0.13, ry: 0.4, rz: 0.13, lobeRadius: 0.12, lobeYScale: 1.3 },
];

function crownLobesFor(variant: number): LobeSpec[] {
  const lobes: LobeSpec[] = [];
  const push = (
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    seed: number,
  ) => {
    lobes.push({ center: [x, y, z], radii: [rx, ry, rz], detail: 2, seed });
  };
  if (variant === 0) {
    push(0, 0.62, 0, 0.28, 0.24, 0.27, 1.15);
    for (let i = 0; i < 5; i++) {
      const angle = i * 2.399963229728653 + 0.4;
      push(Math.cos(angle) * 0.18, 0.56 + (i % 2) * 0.09, Math.sin(angle) * 0.17, 0.19, 0.17, 0.18, 2.3 + i * 1.37);
    }
  } else if (variant === 1) {
    push(0, 0.84, 0, 0.15, 0.13, 0.15, 3.2);
    for (let i = 0; i < 4; i++) {
      const angle = (i / 4) * Math.PI * 2 + 0.6;
      push(Math.cos(angle) * 0.09, 0.8 + (i % 2) * 0.05, Math.sin(angle) * 0.09, 0.11, 0.1, 0.11, 4.4 + i * 1.1);
    }
  } else if (variant === 2) {
    push(0, 0.5, 0, 0.34, 0.15, 0.31, 5.25);
    for (let i = 0; i < 5; i++) {
      const angle = i * 2.399963229728653 + 0.15;
      push(Math.cos(angle) * 0.24, 0.47 + (i % 2) * 0.04, Math.sin(angle) * 0.22, 0.17, 0.12, 0.16, 6.4 + i * 1.05);
    }
  } else {
    for (let i = 0; i < 7; i++) {
      const t = i / 6;
      const width = 0.16 * (1 - t * 0.7);
      push(
        Math.sin(i * 9.17 + 1.4) * 0.01,
        0.36 + t * 0.72,
        Math.cos(i * 7.31 + 0.8) * 0.01,
        width,
        0.2,
        width * 0.96,
        8.2 + i * 1.63,
      );
    }
  }
  return lobes;
}

interface LobeData {
  positions: number[];
  faces: Array<[number, number, number]>;
  shade: number;
  center: [number, number, number];
  radii: [number, number, number];
}

interface KeptFace {
  lobe: number;
  a: number;
  b: number;
  c: number;
  score: number;
}

interface Detail2Ico {
  verts: Vector3[];
  faces: Array<[number, number, number]>;
}

let detail2Ico: Detail2Ico | null = null;

function foliageNoise(x: number, y: number, z: number, seed: number): number {
  const s = seed * 1.6180339887;
  const n1 = Math.sin(x * 6.4 + s) * Math.sin(y * 5.2 + s * 1.7) * Math.cos(z * 4.8 + s * 0.8);
  const n2 = Math.sin(x * 12.7 + y * 9.1 + s * 2.2) * Math.cos(z * 11.3 - s * 1.3);
  const n3 = Math.sin((x - z) * 8.6 + y * 3.4 + s * 4.4);
  return n1 * 0.62 + n2 * 0.26 + n3 * 0.12;
}

function jacarandaAccent(variant: number, blobIndex: number, vertexIndex: number, heightT: number): number {
  if (variant !== 2 || heightT < 0.42) return 0;
  const h = Math.sin(blobIndex * 17.13 + vertexIndex * 0.37 + 2.2);
  if (h < 0.42) return 0;
  return 0.14 + 0.05 * h;
}

function icosahedronDetail2(three: ThreeNS): Detail2Ico {
  if (detail2Ico) return detail2Ico;
  const geo = new three.IcosahedronGeometry(1, 2);
  const position = geo.getAttribute('position');
  const index = geo.getIndex();
  const verts: Vector3[] = [];
  for (let i = 0; i < position.count; i++) {
    verts.push(new three.Vector3(position.getX(i), position.getY(i), position.getZ(i)).normalize());
  }
  const faces: Array<[number, number, number]> = [];
  if (index) {
    for (let i = 0; i < index.count; i += 3) {
      faces.push([index.getX(i), index.getX(i + 1), index.getX(i + 2)]);
    }
  } else {
    for (let i = 0; i < position.count; i += 3) faces.push([i, i + 1, i + 2]);
  }
  geo.dispose();
  detail2Ico = { verts, faces };
  return detail2Ico;
}

function selectOuterFaces(lobeData: LobeData[], crownX: number, crownY: number, crownZ: number): KeptFace[] {
  const scored: Array<KeptFace & { buried: boolean; facing: number }> = [];
  for (let li = 0; li < lobeData.length; li++) {
    const lobe = lobeData[li];
    for (const [a, b, c] of lobe.faces) {
      const ax = lobe.positions[a * 3];
      const ay = lobe.positions[a * 3 + 1];
      const az = lobe.positions[a * 3 + 2];
      const bx = lobe.positions[b * 3];
      const by = lobe.positions[b * 3 + 1];
      const bz = lobe.positions[b * 3 + 2];
      const cx = lobe.positions[c * 3];
      const cy = lobe.positions[c * 3 + 1];
      const cz = lobe.positions[c * 3 + 2];
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;
      let buried = false;
      for (let oj = 0; oj < lobeData.length; oj++) {
        if (oj === li) continue;
        const other = lobeData[oj];
        const dx = (mx - other.center[0]) / other.radii[0];
        const dy = (my - other.center[1]) / other.radii[1];
        const dz = (mz - other.center[2]) / other.radii[2];
        if (dx * dx + dy * dy + dz * dz < 0.74 * 0.74) {
          buried = true;
          break;
        }
      }
      const ox = mx - crownX;
      const oy = my - crownY;
      const oz = mz - crownZ;
      const od = Math.hypot(ox, oy, oz) || 1;
      const e1x = bx - ax;
      const e1y = by - ay;
      const e1z = bz - az;
      const e2x = cx - ax;
      const e2y = cy - ay;
      const e2z = cz - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const fn = Math.hypot(nx, ny, nz) || 1;
      const facing = (nx / fn) * (ox / od) + (ny / fn) * (oy / od) + (nz / fn) * (oz / od);
      scored.push({ lobe: li, a, b, c, score: facing * 1.6 + od, buried, facing });
    }
  }
  const byScore = (p: KeptFace, q: KeptFace) =>
    q.score - p.score || p.lobe - q.lobe || p.a - q.a || p.b - q.b || p.c - q.c;
  let kept = scored.filter((face) => !face.buried && face.facing >= -0.05);
  if (kept.length < 280) kept = scored.filter((face) => face.facing >= -0.4);
  if (kept.length > 840) {
    kept.sort(byScore);
    kept.length = 840;
  }
  if (kept.length < 280) {
    scored.sort(byScore);
    return scored.slice(0, 420);
  }
  return kept;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function srgbColor(three: ThreeNS, hex: string): Color {
  return new three.Color().setStyle(hex, three.SRGBColorSpace);
}

function blendColor(a: Color, b: Color, t: number): [number, number, number] {
  return [
    a.r + (b.r - a.r) * t,
    a.g + (b.g - a.g) * t,
    a.b + (b.b - a.b) * t,
  ];
}

function buildCrownGeometry(variant: number, three: ThreeNS): BufferGeometry {
  const spec = TREE_VARIANTS[variant];
  const lobes = crownLobesFor(variant);
  const low = srgbColor(three, spec.paletteLow);
  const mid = srgbColor(three, spec.paletteMid);
  const high = srgbColor(three, spec.paletteHigh);
  const underside = srgbColor(three, '#5b7a40');
  const lobeData: LobeData[] = lobes.map((lobe, lobeIndex) => {
    const ico = icosahedronDetail2(three);
    const positions: number[] = [];
    for (const dir of ico.verts) {
      const deform = 1 + 0.32 * foliageNoise(dir.x, dir.y, dir.z, lobe.seed);
      positions.push(
        lobe.center[0] + dir.x * lobe.radii[0] * deform,
        lobe.center[1] + dir.y * lobe.radii[1] * deform,
        lobe.center[2] + dir.z * lobe.radii[2] * deform,
      );
    }
    const shade = 0.97 + 0.06 * ((lobeIndex * 0.37 + variant * 0.21) % 1);
    return { positions, faces: ico.faces, shade, center: lobe.center, radii: lobe.radii };
  });

  let minY = Infinity;
  let maxY = -Infinity;
  for (const lobe of lobeData) {
    for (let i = 1; i < lobe.positions.length; i += 3) {
      const y = lobe.positions[i];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const spanY = Math.max(maxY - minY, 1e-5);

  let crownX = 0;
  let crownY = 0;
  let crownZ = 0;
  for (const lobe of lobeData) {
    crownX += lobe.center[0];
    crownY += lobe.center[1];
    crownZ += lobe.center[2];
  }
  const crownScale = 1 / lobeData.length;
  crownX *= crownScale;
  crownY *= crownScale;
  crownZ *= crownScale;
  const keptFaces = selectOuterFaces(lobeData, crownX, crownY, crownZ);
  const violet = srgbColor(three, '#c4b0dc');

  const pos: number[] = [];
  const norm: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const offsets: number[] = [];

  for (let lobeIndex = 0; lobeIndex < lobeData.length; lobeIndex++) {
    const lobe = lobeData[lobeIndex];
    const count = lobe.positions.length / 3;
    offsets.push(pos.length / 3);
    for (let i = 0; i < count; i++) {
      const px = lobe.positions[i * 3];
      const py = lobe.positions[i * 3 + 1];
      const pz = lobe.positions[i * 3 + 2];
      pos.push(px, py, pz);
      let nx = px - crownX;
      let ny = py - crownY;
      let nz = pz - crownZ;
      let nlen = Math.hypot(nx, ny, nz);
      if (nlen < 1e-8) {
        nx = 0;
        ny = 1;
        nz = 0;
        nlen = 1;
      }
      norm.push(nx / nlen, ny / nlen, nz / nlen);
      const t = clamp01((py - minY) / spanY);
      const base = t < 0.5
        ? blendColor(low, mid, t * 2)
        : blendColor(mid, high, (t - 0.5) * 2);
      const shade = lobe.shade;
      let r = base[0] * shade;
      let g = base[1] * shade;
      let b = base[2] * shade;
      const accent = jacarandaAccent(variant, lobeIndex, i, t);
      if (accent > 0) {
        r += (violet.r - r) * accent;
        g += (violet.g - g) * accent;
        b += (violet.b - b) * accent;
      }
      col.push(
        Math.max(clamp01(r), underside.r),
        Math.max(clamp01(g), underside.g),
        Math.max(clamp01(b), underside.b),
      );
    }
  }
  for (const face of keptFaces) {
    const offset = offsets[face.lobe];
    idx.push(offset + face.a, offset + face.b, offset + face.c);
  }

  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new three.Float32BufferAttribute(norm, 3));
  geometry.setAttribute('color', new three.Float32BufferAttribute(col, 3));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  return geometry;
}

interface TrunkAccumulator {
  pos: number[];
  norm: number[];
  col: number[];
  idx: number[];
}

function appendFrustum(
  acc: TrunkAccumulator,
  a: Vector3,
  b: Vector3,
  radiusA: number,
  radiusB: number,
  sides: number,
  colorA: Color,
  colorB: Color,
  three: ThreeNS,
): void {
  const axis = b.clone().sub(a);
  const length = axis.length();
  if (length < 1e-6) return;
  axis.divideScalar(length);
  const reference =
    Math.abs(axis.y) > 0.9 ? new three.Vector3(1, 0, 0) : new three.Vector3(0, 1, 0);
  const u = new three.Vector3().crossVectors(axis, reference).normalize();
  const v = new three.Vector3().crossVectors(axis, u).normalize();
  const base = acc.pos.length / 3;

  for (let ring = 0; ring < 2; ring++) {
    const origin = ring === 0 ? a : b;
    const radius = ring === 0 ? radiusA : radiusB;
    const color = ring === 0 ? colorA : colorB;
    for (let s = 0; s < sides; s++) {
      const angle = (s / sides) * Math.PI * 2;
      const x = origin.x + u.x * Math.cos(angle) * radius + v.x * Math.sin(angle) * radius;
      const y = origin.y + u.y * Math.cos(angle) * radius + v.y * Math.sin(angle) * radius;
      const z = origin.z + u.z * Math.cos(angle) * radius + v.z * Math.sin(angle) * radius;
      acc.pos.push(x, y, z);
      acc.col.push(color.r, color.g, color.b);
      acc.norm.push(0, 0, 0);
    }
  }

  const triStart = acc.idx.length;
  for (let s = 0; s < sides; s++) {
    const next = (s + 1) % sides;
    const a0 = base + s;
    const a1 = base + next;
    const b0 = base + sides + s;
    const b1 = base + sides + next;
    acc.idx.push(a0, a1, b0, a1, b1, b0);
  }

  const vertexCount = sides * 2;
  const localNormals = new Float64Array(vertexCount * 3);
  for (let t = 0; t < sides * 2; t++) {
    const ia = acc.idx[triStart + t * 3];
    const ib = acc.idx[triStart + t * 3 + 1];
    const ic = acc.idx[triStart + t * 3 + 2];
    const ax = acc.pos[ia * 3];
    const ay = acc.pos[ia * 3 + 1];
    const az = acc.pos[ia * 3 + 2];
    const bx = acc.pos[ib * 3];
    const by = acc.pos[ib * 3 + 1];
    const bz = acc.pos[ib * 3 + 2];
    const cx = acc.pos[ic * 3];
    const cy = acc.pos[ic * 3 + 1];
    const cz = acc.pos[ic * 3 + 2];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const tri = [ia - base, ib - base, ic - base];
    for (const vi of tri) {
      localNormals[vi * 3] += nx;
      localNormals[vi * 3 + 1] += ny;
      localNormals[vi * 3 + 2] += nz;
    }
  }
  for (let i = 0; i < vertexCount; i++) {
    let nx = localNormals[i * 3];
    let ny = localNormals[i * 3 + 1];
    let nz = localNormals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    acc.norm[(base + i) * 3] = nx;
    acc.norm[(base + i) * 3 + 1] = ny;
    acc.norm[(base + i) * 3 + 2] = nz;
  }
}

function buildTrunkGeometry(variant: number, three: ThreeNS): BufferGeometry {
  const spec = TREE_VARIANTS[variant];
  const acc: TrunkAccumulator = { pos: [], norm: [], col: [], idx: [] };
  const mid = srgbColor(three, '#8a6f55');
  const low = mid.clone().multiplyScalar(0.88);
  const high = mid.clone().multiplyScalar(1.08);
  const radius = spec.trunkRadius;
  const height = spec.trunkHeight;

  const p0 = new three.Vector3(0, 0, 0);
  const p1 = new three.Vector3(0.008, height * 0.4, 0.006);
  const p2 = new three.Vector3(0, height + 0.05, 0);
  appendFrustum(acc, p0, p1, radius * 1.3, radius * 0.9, 6, low, mid, three);
  appendFrustum(acc, p1, p2, radius * 0.9, radius * 0.42, 6, mid, high, three);

  const reach =
    variant === 0 ? 0.2 : variant === 1 ? 0.14 : variant === 2 ? 0.28 : 0.09;
  for (let i = 0; i < spec.branchCount; i++) {
    const angle = (i / spec.branchCount) * Math.PI * 2 + variant * 0.9 + 0.4;
    const startY = Math.max(height * 0.45, height * 0.78 - i * height * 0.1);
    const start = new three.Vector3(Math.cos(angle) * 0.006, startY, Math.sin(angle) * 0.006);
    const targetY = height + (spec.heightFactor - height) * (0.22 + 0.12 * i);
    const end = new three.Vector3(Math.cos(angle) * reach, targetY, Math.sin(angle) * reach);
    appendFrustum(acc, start, end, radius * 0.55, radius * 0.18, 4, mid, high, three);
  }

  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(acc.pos, 3));
  geometry.setAttribute('normal', new three.Float32BufferAttribute(acc.norm, 3));
  geometry.setAttribute('color', new three.Float32BufferAttribute(acc.col, 3));
  geometry.setIndex(acc.idx);
  geometry.computeBoundingSphere();
  return geometry;
}

export function buildTreeVariantGeometry(variant: number, three: ThreeNS): VariantGeometry {
  const v = ((Math.trunc(variant) % TREE_VARIANT_COUNT) + TREE_VARIANT_COUNT) % TREE_VARIANT_COUNT;
  const crown = buildCrownGeometry(v, three);
  const trunk = buildTrunkGeometry(v, three);
  const crownTriangles = (crown.getIndex()?.count ?? 0) / 3;
  const trunkTriangles = (trunk.getIndex()?.count ?? 0) / 3;
  return {
    variant: v,
    trunk,
    crown,
    trunkTriangles,
    crownTriangles,
    triangles: trunkTriangles + crownTriangles,
  };
}

/** Versión económica para árboles lejanos: 3 lóbulos de icósfera + tronco, 72 triángulos. */
export function buildTreeLodGeometry(variant: number, three: ThreeNS): LodGeometry {
  const v = ((Math.trunc(variant) % TREE_VARIANT_COUNT) + TREE_VARIANT_COUNT) % TREE_VARIANT_COUNT;
  const spec = TREE_VARIANTS[v];
  const shape = CROWN_SHAPES[v];
  const low = srgbColor(three, spec.paletteLow);
  const mid = srgbColor(three, spec.paletteMid);
  const high = srgbColor(three, spec.paletteHigh);
  const underside = srgbColor(three, '#5b7a40');
  const ico = makeIcosphere(0, three);

  interface LodLobe {
    positions: number[];
    shade: number;
  }
  const lobes: LodLobe[] = [];
  const vertical = v === 3;
  for (let i = 0; i < 3; i++) {
    const angle = (i / 3) * Math.PI * 2 + v * 0.7;
    const ox = vertical ? 0 : Math.cos(angle) * shape.rx * 0.42;
    const oy = vertical ? (i - 1) * shape.ry * 0.52 : 0;
    const oz = vertical ? 0 : Math.sin(angle) * shape.rz * 0.42;
    const rx = shape.rx * 0.72;
    const ry = shape.ry * 0.72;
    const rz = shape.rz * 0.72;
    const positions: number[] = [];
    for (const dir of ico.verts) {
      positions.push(
        ox + dir.x * rx,
        shape.centerY + oy + dir.y * ry,
        oz + dir.z * rz,
      );
    }
    lobes.push({ positions, shade: 0.97 + 0.05 * ((i * 0.41 + v * 0.23) % 1) });
  }

  let minY = Infinity;
  let maxY = -Infinity;
  for (const lobe of lobes) {
    for (let i = 1; i < lobe.positions.length; i += 3) {
      const y = lobe.positions[i];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const spanY = Math.max(maxY - minY, 1e-5);

  const acc: TrunkAccumulator = { pos: [], norm: [], col: [], idx: [] };
  for (const lobe of lobes) {
    const count = lobe.positions.length / 3;
    const normals = new Float64Array(count * 3);
    for (const [a, b, c] of ico.faces) {
      const ax = lobe.positions[a * 3];
      const ay = lobe.positions[a * 3 + 1];
      const az = lobe.positions[a * 3 + 2];
      const bx = lobe.positions[b * 3];
      const by = lobe.positions[b * 3 + 1];
      const bz = lobe.positions[b * 3 + 2];
      const cx = lobe.positions[c * 3];
      const cy = lobe.positions[c * 3 + 1];
      const cz = lobe.positions[c * 3 + 2];
      const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
      const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      for (const vi of [a, b, c]) {
        normals[vi * 3] += nx;
        normals[vi * 3 + 1] += ny;
        normals[vi * 3 + 2] += nz;
      }
    }
    const offset = acc.pos.length / 3;
    for (let i = 0; i < count; i++) {
      const px = lobe.positions[i * 3];
      const py = lobe.positions[i * 3 + 1];
      const pz = lobe.positions[i * 3 + 2];
      acc.pos.push(px, py, pz);
      let nx = normals[i * 3];
      let ny = normals[i * 3 + 1];
      let nz = normals[i * 3 + 2];
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      const rx = px;
      const ry = py - shape.centerY;
      const rz = pz;
      const rlen = Math.hypot(rx, ry, rz);
      if (rlen > 1e-5) {
        const radialWeight = 0.6;
        nx = nx * (1 - radialWeight) + (rx / rlen) * radialWeight;
        ny = ny * (1 - radialWeight) + (ry / rlen) * radialWeight;
        nz = nz * (1 - radialWeight) + (rz / rlen) * radialWeight;
      }
      ny += 0.35;
      const nlen = Math.hypot(nx, ny, nz) || 1;
      acc.norm.push(nx / nlen, ny / nlen, nz / nlen);
      const t = clamp01((py - minY) / spanY);
      const base = t < 0.5
        ? blendColor(low, mid, t * 2)
        : blendColor(mid, high, (t - 0.5) * 2);
      let r = base[0] * lobe.shade;
      let g = base[1] * lobe.shade;
      let b = base[2] * lobe.shade;
      const accent = jacarandaAccent(v, Math.round((px + 2) * 17 + (pz + 2) * 9), i, t);
      if (accent > 0) {
        const violet = srgbColor(three, '#c4b0dc');
        r += (violet.r - r) * accent;
        g += (violet.g - g) * accent;
        b += (violet.b - b) * accent;
      }
      acc.col.push(
        Math.max(clamp01(r), underside.r),
        Math.max(clamp01(g), underside.g),
        Math.max(clamp01(b), underside.b),
      );
    }
    for (const [a, b, c] of ico.faces) {
      acc.idx.push(offset + a, offset + b, offset + c);
    }
  }

  const trunkLow = srgbColor(three, '#8a6f55').multiplyScalar(0.9);
  const trunkMid = srgbColor(three, '#8a6f55');
  const p0 = new three.Vector3(0, 0, 0);
  const p1 = new three.Vector3(0, spec.trunkHeight + 0.05, 0);
  appendFrustum(
    acc,
    p0,
    p1,
    spec.trunkRadius * 1.3,
    spec.trunkRadius * 0.45,
    6,
    trunkLow,
    trunkMid,
    three,
  );

  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(acc.pos, 3));
  geometry.setAttribute('normal', new three.Float32BufferAttribute(acc.norm, 3));
  geometry.setAttribute('color', new three.Float32BufferAttribute(acc.col, 3));
  geometry.setIndex(acc.idx);
  geometry.computeBoundingSphere();
  return {
    variant: v,
    geometry,
    triangles: acc.idx.length / 3,
  };
}

/** Disco con alfa radial en colores de vértice (RGBA): opaco al centro, transparente en el borde. */
export function buildShadowGeometry(three: ThreeNS): BufferGeometry {
  const segments = 20;
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const y = 0.025;
  const shade = 0.06;

  pos.push(0, y, 0);
  col.push(shade, shade * 0.85, shade * 0.7, SHADOW_ALPHA_CENTER);

  const rings = [
    { radius: 0.45, alpha: SHADOW_ALPHA_CENTER * 0.62 },
    { radius: 1, alpha: 0 },
  ];
  for (const ring of rings) {
    for (let s = 0; s < segments; s++) {
      const angle = (s / segments) * Math.PI * 2;
      pos.push(Math.cos(angle) * ring.radius, y, Math.sin(angle) * ring.radius);
      col.push(shade, shade * 0.85, shade * 0.7, ring.alpha);
    }
  }

  const ring0 = 1;
  const ring1 = 1 + segments;
  for (let s = 0; s < segments; s++) {
    const next = (s + 1) % segments;
    idx.push(0, ring0 + next, ring0 + s);
    idx.push(ring0 + s, ring0 + next, ring1 + s);
    idx.push(ring1 + s, ring0 + next, ring1 + next);
  }

  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('color', new three.Float32BufferAttribute(col, 4));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  return geometry;
}
