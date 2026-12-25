/**
 * Pure simulation, low-poly geometry and spatial math for the living-streets layer.
 * No `three` nor DOM: runs in Node/Vitest and returns plain typed arrays.
 * All models are original stylised low-poly shapes (nose along -Z, up +Y, right +X).
 */
import { ASPHALT_WIDTH_M } from './streets';

export const TRAFFIC_LAYER_ID = 'traffic-3d';
export const TRAFFIC_MIN_ZOOM = 16.2;
export const SIM_RADIUS_M = 520;
export const SIM_DESPAWN_RADIUS_M = 570;
/** Calles que deben estar cargadas alrededor de la cámara; cubre SIM_DESPAWN_RADIUS_M. */
export const ZONE_LOAD_RADIUS_M = 600;
/** Más lejos que esto, una zona ya cargada sale de la simulación. */
export const ZONE_KEEP_RADIUS_M = 2000;
export const MAX_VEHICLES = 260;
export const MAX_PEDESTRIANS = 190;
export const MAX_BUSES = 18;
export const MAX_FPS = 30;
export const FRAME_INTERVAL_MS = 1000 / MAX_FPS;
export const MIN_SPAWN_DIST_FROM_CAM_M = 62;
export const MIDLANE_SPAWN_DIST_FROM_CAM_M = 62;
export const NEAR_VEHICLE_RADIUS_M = 350;
export const CORRIDOR_BUS_RADIUS_M = 900;
export const PEDESTRIAN_CLUSTER_RADIUS_M = 300;
/** Cars near the camera, at most, per car that the class densities would give. */
const VEHICLE_DENSITY_BOOST = 2.5;
/** Sidewalk length per walking pedestrian, so short streets do not fill with people. */
const METRES_PER_PEDESTRIAN = 14;
export const ENTRY_CLEARANCE_M = 18;
export const BUMPER_GAP_M = 3.2;
export const DEAD_END_FADE_M = 24;
export const UNKNOWN_ELEV = -99999;
export const MAX_TRIANGLES_PER_VEHICLE = 150;
export const MIN_TRIANGLES_PER_VEHICLE = 60;
export const TRAFFIC_DRAW_CALL_BUDGET = 8;
/** Total InstancedMesh draw calls: 4 vehicle bodies + 2 pedestrian + 1 contact shadow. */
export const TRAFFIC_DRAW_CALLS = 7;

export interface TrafficVisibilityInput {
  ready: boolean;
  is3d: boolean;
  zoom: number;
}

/** Visible from zoom 16.2 in 3D only. Never culls by projecting an origin point. */
export function shouldRenderTraffic(v: TrafficVisibilityInput): boolean {
  return Boolean(v.ready && v.is3d && Number.isFinite(v.zoom) && v.zoom >= TRAFFIC_MIN_ZOOM);
}

export interface TrafficAnimationInput {
  visible: boolean;
  playing: boolean;
  tabHidden: boolean;
  reducedMotion: boolean;
}

/** Animation (and map.triggerRepaint loop) only runs under all five live conditions. */
export function shouldAnimateTraffic(v: TrafficAnimationInput): boolean {
  return Boolean(v.visible && v.playing && !v.tabHidden && !v.reducedMotion);
}

export type VehicleType = 'car' | 'combi' | 'taxi' | 'bus';
export const VEHICLE_TYPES: readonly VehicleType[] = ['car', 'combi', 'taxi', 'bus'];

export function vehicleTypeIndex(type: VehicleType): number {
  return VEHICLE_TYPES.indexOf(type);
}

export interface VehicleSpec {
  type: VehicleType;
  length: number;
  width: number;
  height: number;
}

export const VEHICLE_SPECS: Record<VehicleType, VehicleSpec> = {
  car: { type: 'car', length: 4.3, width: 1.86, height: 1.46 },
  combi: { type: 'combi', length: 4.65, width: 1.88, height: 2.02 },
  taxi: { type: 'taxi', length: 4.2, width: 1.84, height: 1.68 },
  bus: { type: 'bus', length: 13.2, width: 2.5, height: 3.05 },
};

/** Drivable OSM highway classes (cars, combis, taxis; buses also require bus corridor name). */
export const VEHICLE_CLASSES: readonly string[] = [
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'residential',
  'unclassified',
  'living_street',
  'service',
  'busway',
  'road',
];

/** Footpath classes inside the `roads` MVT layer used by pedestrians. */
export function isVehicleClass(cls: string): boolean {
  return VEHICLE_CLASSES.includes(cls);
}

/** Articulated buses ONLY on roads whose name contains 'Tuzobús' or 'Tuzobus'. */
export function isBusCorridorName(name: string): boolean {
  return typeof name === 'string' && (name.includes('Tuzobús') || name.includes('Tuzobus'));
}

export function speedMpsForClass(cls: string): number {
  switch (cls) {
    case 'trunk':
      return 11.8;
    case 'trunk_link':
      return 8.0;
    case 'primary':
      return 11.0;
    case 'primary_link':
      return 7.8;
    case 'secondary':
      return 9.2;
    case 'secondary_link':
      return 7.0;
    case 'tertiary':
      return 7.8;
    case 'tertiary_link':
      return 6.2;
    case 'living_street':
      return 3.6;
    case 'service':
      return 4.3;
    case 'busway':
      return 12.0;
    case 'road':
    case 'unclassified':
      return 6.5;
    case 'residential':
    default:
      return 6.0;
  }
}

/** Target vehicle density per km of directed lane by road class. */
export function densityPerKmForClass(cls: string): number {
  switch (cls) {
    case 'busway':
      return 20;
    case 'primary':
    case 'trunk':
      return 22;
    case 'primary_link':
    case 'secondary_link':
    case 'trunk_link':
      return 15;
    case 'secondary':
      return 16;
    case 'tertiary':
      return 11;
    case 'tertiary_link':
      return 8;
    case 'living_street':
      return 4;
    case 'service':
      return 2.5;
    case 'unclassified':
      return 6;
    case 'road':
      return 7;
    case 'residential':
    default:
      return 5.5;
  }
}

export function laneOffsetForClass(cls: string): number {
  if (cls === 'primary' || cls === 'trunk' || cls === 'busway') return 2.8;
  if (cls === 'secondary') return 2.6;
  if (cls === 'service' || cls === 'living_street') return 2.1;
  return 2.4;
}

// ---------------------------------------------------------------------------
// Deterministic RNG and colour helpers
// ---------------------------------------------------------------------------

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

export function nextRng(state: number): { state: number; value: number } {
  const s = (state + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: s, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function hexToLinearRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = parseInt(h, 16);
  return [
    srgbChannelToLinear(((n >> 16) & 255) / 255),
    srgbChannelToLinear(((n >> 8) & 255) / 255),
    srgbChannelToLinear((n & 255) / 255),
  ];
}

type RGB = [number, number, number];

export const CAR_COLORS_HEX = [
  '#c8553d', '#3b6ea5', '#7d9b76', '#d4a037', '#8e3b46', '#5c6b73', '#d96b52',
  '#e8dfc8', '#2f4f6f', '#3f6b57', '#b88b9a', '#9aa5b1',
] as const;

export const COMBI_COLORS_HEX = [
  '#f8f6f0', '#f4f1ea', '#f7f5ef', '#eeeae1', '#f2f4f5', '#f6f3ec',
] as const;

export const TAXI_COLORS_HEX = [
  '#f4c430', '#f7b731', '#f5d76e', '#eeb61b', '#f7d117', '#efe8d2',
] as const;

export const PEDESTRIAN_CLOTHING_HEX = [
  '#d95f43', '#2f669d', '#e0a72e', '#5c946e', '#8e4f7d', '#c94b62', '#2f8f9d',
  '#33415c', '#d9cfc0', '#7a8450', '#e07a3f', '#4b5563',
] as const;

export const PEDESTRIAN_SKIN_HEX = [
  '#e8b896', '#d49b74', '#b87d58', '#f0c7a8', '#9c6644', '#c98e68',
] as const;

const CAR_COLORS: readonly RGB[] = CAR_COLORS_HEX.map(hexToLinearRgb);
const COMBI_COLORS: readonly RGB[] = COMBI_COLORS_HEX.map(hexToLinearRgb);
const TAXI_COLORS: readonly RGB[] = TAXI_COLORS_HEX.map(hexToLinearRgb);
const PED_CLOTHING: readonly RGB[] = PEDESTRIAN_CLOTHING_HEX.map(hexToLinearRgb);
const PED_SKIN: readonly RGB[] = PEDESTRIAN_SKIN_HEX.map(hexToLinearRgb);

const WHITE_PAINT: RGB = [1, 1, 1];
const GLASS_RGB = hexToLinearRgb('#1f2933');
const BUMPER_RGB = hexToLinearRgb('#2b3036');
const TYRE_RGB = hexToLinearRgb('#202328');
const HEADLIGHT_RGB = hexToLinearRgb('#fff4cf');
const TAILLIGHT_RGB = hexToLinearRgb('#e03a2e');
const TAXI_SIGN_RGB = hexToLinearRgb('#fff7d6');
const BUS_RED: RGB = hexToLinearRgb('#c82832');
const BUS_WHITE: RGB = hexToLinearRgb('#f4f1ea');
const BUS_BELLOWS = hexToLinearRgb('#30343a');
const PANTS_RGB = hexToLinearRgb('#2e3440');

// ---------------------------------------------------------------------------
// Coordinate conversion (identical to districtGeometry local ground metres)
// ---------------------------------------------------------------------------

const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;

export function lngLatToLocalMeters(lng: number, lat: number, origin: [number, number]): [number, number] {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (cl * Math.PI) / 180;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  return [(x - x0) / s, -(y - y0) / s];
}

export function lngLatToLocalMetersInto(lng: number, lat: number, origin: [number, number], out: { east: number; north: number }): void {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (cl * Math.PI) / 180;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  out.east = (x - x0) / s;
  out.north = -(y - y0) / s;
}

export function localMetersToLngLatInto(east: number, north: number, origin: [number, number], out: { lng: number; lat: number }): void {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const x = x0 + east * s;
  const y = y0 - north * s;
  out.lng = x * 360 - 180;
  out.lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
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

// ---------------------------------------------------------------------------
// Vida network parsing and directed lane graph
// ---------------------------------------------------------------------------

export interface RoadPolyline {
  /** Número estable de la calle en toda la ciudad: la reconoce al cambiar de zonas. */
  id: number;
  cls: string;
  name: string;
  isBus: boolean;
  xs: Float64Array;
  ys: Float64Array;
  /** Asfalto que cabe entre fachadas (m), si es menor al de la clase. */
  widthM?: number;
}

export interface VidaNetwork {
  origin: [number, number];
  unit: number;
  classes: string[];
  names: string[];
  roads: RoadPolyline[];
}

/** `vida/zonas.json`: encabezado común y lista de zonas que existen. */
export interface VidaZones {
  origin: [number, number];
  zoneM: number;
  zones: string[];
}

/** `vida/{zx}_{zy}.json`: toda calle que toca la zona; una misma calle puede venir en varias. */
export interface VidaZone {
  ids: number[];
  roads: unknown[];
}

/** Zonas existentes a menos de `radiusM` de un punto local. La zona 0_0 está centrada en el origen. */
export function zonesNear(index: VidaZones, east: number, north: number, radiusM: number): string[] {
  const S = index.zoneM;
  return index.zones.filter((key) => {
    const [zx, zy] = key.split('_').map(Number);
    const dx = Math.max(0, Math.abs(east - zx * S) - S / 2);
    const dy = Math.max(0, Math.abs(north - zy * S) - S / 2);
    return dx * dx + dy * dy <= radiusM * radiusM;
  });
}

/** Junta zonas en una sola red, con cada calle una vez y en orden estable. */
export function mergeVidaZones(index: VidaZones, zones: Iterable<VidaZone>): VidaNetwork {
  const byId = new Map<number, unknown>();
  for (const zone of zones) zone.ids.forEach((id, i) => byId.set(id, zone.roads[i]));
  const ids = [...byId.keys()].sort((a, b) => a - b);
  return parseVidaData({ ...index, ids, roads: ids.map((id) => byId.get(id)) });
}

export function decodeRoadDeltaCoords(flat: readonly number[], unit: number): { xs: Float64Array; ys: Float64Array } {
  const n = Math.floor(flat.length / 2);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let ix = 0;
  let iy = 0;
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      ix = Math.round(flat[0]);
      iy = Math.round(flat[1]);
    } else {
      ix += Math.round(flat[i * 2]);
      iy += Math.round(flat[i * 2 + 1]);
    }
    xs[i] = ix * unit;
    ys[i] = iy * unit;
  }
  return { xs, ys };
}

export function parseVidaData(raw: unknown): VidaNetwork {
  if (!raw || typeof raw !== 'object') throw new Error('datos de vida inválidos');
  const r = raw as Record<string, unknown>;
  const originRaw = r.origin as number[] | undefined;
  if (!Array.isArray(originRaw) || originRaw.length < 2) throw new Error('datos de vida sin origin');
  const origin: [number, number] = [Number(originRaw[0]), Number(originRaw[1])];
  const unit = typeof r.unit === 'number' && r.unit > 0 ? r.unit : 0.1;
  const classes = Array.isArray(r.classes) ? (r.classes as string[]).map(String) : [];
  const namesRaw = Array.isArray(r.names) ? (r.names as string[]).map(String) : [];
  // Never expose non-bus names even if malformed input sneaks them in.
  const names = namesRaw.map((n) => (isBusCorridorName(n) ? n : ''));
  const roadsRaw = Array.isArray(r.roads) ? r.roads : [];
  const ids = Array.isArray(r.ids) ? (r.ids as number[]) : null;
  const roads: RoadPolyline[] = [];
  for (const [k, item] of roadsRaw.entries()) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const ci = Number(item[0]);
    const ni = Number(item[1]);
    const flat = item[2];
    if (!Number.isInteger(ci) || ci < 0 || ci >= classes.length || !Array.isArray(flat) || flat.length < 4) continue;
    const { xs, ys } = decodeRoadDeltaCoords(flat, unit);
    if (xs.length < 2) continue;
    const cls = classes[ci];
    const name = Number.isInteger(ni) && ni >= 0 && ni < names.length ? names[ni] : '';
    const busName = isBusCorridorName(name) ? name : '';
    const widthM = Number(item[3]) > 0 ? Number(item[3]) / 10 : undefined;
    roads.push({ id: ids ? ids[k] : k, cls, name: busName, isBus: isBusCorridorName(busName), xs, ys, widthM });
  }
  return {
    origin,
    unit,
    classes,
    names: Array.from(new Set(names.filter(isBusCorridorName))),
    roads,
  };
}

export interface Lane {
  index: number;
  roadIndex: number;
  reverseIndex: number;
  cls: string;
  isBus: boolean;
  startNode: number;
  endNode: number;
  /** Travel-direction centre line points (local metres). */
  cx: Float64Array;
  cy: Float64Array;
  /** Right-hand side offset polyline points (travel direction, local metres). */
  ox: Float64Array;
  oy: Float64Array;
  /** Cumulative arc length along the offset polyline. */
  cum: Float64Array;
  /** Cached terrain elevation (metres ASL) per lane vertex, or UNKNOWN_ELEV. */
  absElev: Float32Array;
  n: number;
  length: number;
  laneOffset: number;
  speedMps: number;
  next: number[];
  /** Bus-only successors: only lanes on Tuzobús corridors so buses never leave named corridors. */
  busNext: number[];
  deadEnd: boolean;
  startTx: number;
  startTy: number;
  endTx: number;
  endTy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function cleanPolyline(xsIn: ArrayLike<number>, ysIn: ArrayLike<number>, minSpacingM = 1.6): { xs: Float64Array; ys: Float64Array } | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < xsIn.length; i++) {
    const x = xsIn[i];
    const y = ysIn[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const last = xs.length - 1;
    if (last >= 0 && i < xsIn.length - 1 && Math.hypot(x - xs[last], y - ys[last]) < minSpacingM) continue;
    if (last >= 0 && Math.hypot(x - xs[last], y - ys[last]) < 0.25) continue;
    xs.push(x);
    ys.push(y);
  }
  if (xs.length < 2) return null;
  return { xs: Float64Array.from(xs), ys: Float64Array.from(ys) };
}

function polylineLength(xs: ArrayLike<number>, ys: ArrayLike<number>): number {
  let len = 0;
  for (let i = 1; i < xs.length; i++) len += Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
  return len;
}

const NODE_SNAP_M = 4.0;
const NODE_CELL_M = 4.0;

function cellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

/** Build directed right-hand lanes and junction connectivity from real road centre lines. */
export function buildTrafficLanes(network: VidaNetwork): Lane[] {
  interface WorkRoad {
    roadIndex: number;
    cls: string;
    isBus: boolean;
    xs: Float64Array;
    ys: Float64Array;
    startNode: number;
    endNode: number;
  }

  const nodeX: number[] = [];
  const nodeY: number[] = [];
  const grid = new Map<string, number[]>();

  const nodeFor = (x: number, y: number): number => {
    const cx = Math.floor(x / NODE_CELL_M);
    const cy = Math.floor(y / NODE_CELL_M);
    let best = -1;
    let bestD = NODE_SNAP_M;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(cellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const id = bucket[k];
          const d = Math.hypot(nodeX[id] - x, nodeY[id] - y);
          if (d <= bestD) {
            bestD = d;
            best = id;
          }
        }
      }
    }
    if (best >= 0) return best;
    const id = nodeX.length;
    nodeX.push(x);
    nodeY.push(y);
    const key = cellKey(cx, cy);
    const bucket = grid.get(key);
    if (bucket) bucket.push(id);
    else grid.set(key, [id]);
    return id;
  };

  const work: WorkRoad[] = [];
  for (let r = 0; r < network.roads.length; r++) {
    const road = network.roads[r];
    if (!isVehicleClass(road.cls)) continue;
    const clean = cleanPolyline(road.xs, road.ys);
    if (!clean) continue;
    if (polylineLength(clean.xs, clean.ys) < 8) continue;
    const startNode = nodeFor(clean.xs[0], clean.ys[0]);
    const last = clean.xs.length - 1;
    const endNode = nodeFor(clean.xs[last], clean.ys[last]);
    work.push({
      roadIndex: r,
      cls: road.cls,
      isBus: road.isBus,
      xs: clean.xs,
      ys: clean.ys,
      startNode,
      endNode,
    });
  }

  const lanes: Lane[] = [];
  for (const w of work) {
    const base = lanes.length;
    for (let dirIdx = 0; dirIdx < 2; dirIdx++) {
      const forward = dirIdx === 0;
      const n = w.xs.length;
      const cx = new Float64Array(n);
      const cy = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const src = forward ? i : n - 1 - i;
        cx[i] = w.xs[src];
        cy[i] = w.ys[src];
      }
      // El coche (1.8 m) cabe entero en el asfalto; con menos de 1 m al eje chocaría con el que viene.
      const widthM = network.roads[w.roadIndex].widthM ?? ASPHALT_WIDTH_M[w.cls] ?? 6;
      const laneOffset = Math.min(laneOffsetForClass(w.cls), Math.max(1, widthM / 2 - 1));
      const ox = new Float64Array(n);
      const oy = new Float64Array(n);
      const cum = new Float64Array(n);
      // Segment right normals: travel north (0,1) -> right east (1,0): (ty, -tx).
      const rx: number[] = [];
      const ry: number[] = [];
      for (let i = 0; i < n - 1; i++) {
        const dx = cx[i + 1] - cx[i];
        const dy = cy[i + 1] - cy[i];
        const L = Math.hypot(dx, dy) || 1;
        rx.push(dy / L);
        ry.push(-dx / L);
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < n; i++) {
        if (i === 0) {
          ox[i] = cx[i] + rx[0] * laneOffset;
          oy[i] = cy[i] + ry[0] * laneOffset;
        } else if (i === n - 1) {
          ox[i] = cx[i] + rx[n - 2] * laneOffset;
          oy[i] = cy[i] + ry[n - 2] * laneOffset;
        } else {
          // Exact intersection of adjacent right-offset segment lines (miter join):
          // perpendicular distance to both segment lines is exactly laneOffset.
          const ax = cx[i - 1] + rx[i - 1] * laneOffset;
          const ay = cy[i - 1] + ry[i - 1] * laneOffset;
          const bx = cx[i] + rx[i - 1] * laneOffset;
          const by = cy[i] + ry[i - 1] * laneOffset;
          const cx1 = cx[i] + rx[i] * laneOffset;
          const cy1 = cy[i] + ry[i] * laneOffset;
          const dx1 = bx - ax;
          const dy1 = by - ay;
          const dx2 = (cx[i + 1] + rx[i] * laneOffset) - cx1;
          const dy2 = (cy[i + 1] + ry[i] * laneOffset) - cy1;
          const denom = dx1 * dy2 - dy1 * dx2;
          let px = cx[i] + rx[i] * laneOffset;
          let py = cy[i] + ry[i] * laneOffset;
          if (Math.abs(denom) > 1e-6) {
            const t = ((cx1 - ax) * dy2 - (cy1 - ay) * dx2) / denom;
            px = ax + dx1 * t;
            py = ay + dy1 * t;
            const mx = px - cx[i];
            const my = py - cy[i];
            const ml = Math.hypot(mx, my);
            const maxM = laneOffset * 1.45;
            if (ml > maxM && ml > 1e-6) {
              px = cx[i] + (mx / ml) * maxM;
              py = cy[i] + (my / ml) * maxM;
            }
          }
          ox[i] = px;
          oy[i] = py;
        }
        if (i > 0) cum[i] = cum[i - 1] + Math.hypot(ox[i] - ox[i - 1], oy[i] - oy[i - 1]);
      }
      // Build-time constraint relaxation: on ultra-tight switchbacks where a 2.4 m offset
      // curve can fold across its own centre line, push offset points back to the right side.
      const targetLat = laneOffset * 0.78;
      for (let pass = 0; pass < 5; pass++) {
        for (let i = 0; i < n; i++) {
          const px = ox[i];
          const py = oy[i];
          let bestT2 = Infinity;
          let latSigned = 0;
          let nnx = 0;
          let nny = 0;
          for (let s = 0; s < n - 1; s++) {
            const ax = cx[s], ay = cy[s];
            const dx = cx[s + 1] - ax, dy = cy[s + 1] - ay;
            const l2 = dx * dx + dy * dy;
            if (l2 < 1e-9) continue;
            const l = Math.sqrt(l2);
            const srx = dy / l, sry = -dx / l;
            const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
            const qx = ax + dx * t, qy = ay + dy * t;
            const dist2 = (px - qx) ** 2 + (py - qy) ** 2;
            if (dist2 < bestT2) {
              bestT2 = dist2;
              latSigned = (px - qx) * srx + (py - qy) * sry;
              nnx = srx;
              nny = sry;
            }
          }
          if (latSigned < targetLat) {
            const push = Math.min(targetLat - latSigned, laneOffset * 0.6);
            ox[i] += nnx * push;
            oy[i] += nny * push;
          }
        }
      }
      // En un tramo final muy corto el ajuste puede pasar el extremo al sentido contrario: vuelve a su lado.
      for (const [i, seg] of [[0, 0], [n - 1, n - 2]] as const) {
        if ((ox[i] - cx[i]) * rx[seg] + (oy[i] - cy[i]) * ry[seg] > 0) continue;
        ox[i] = cx[i] + rx[seg] * laneOffset;
        oy[i] = cy[i] + ry[seg] * laneOffset;
      }
      // Recompute cumulative lengths and bounds after relaxation.
      cum[0] = 0;
      minX = Infinity;
      maxX = -Infinity;
      minY = Infinity;
      maxY = -Infinity;
      for (let i = 0; i < n; i++) {
        if (i > 0) cum[i] = cum[i - 1] + Math.hypot(ox[i] - ox[i - 1], oy[i] - oy[i - 1]);
        if (ox[i] < minX) minX = ox[i];
        if (ox[i] > maxX) maxX = ox[i];
        if (oy[i] < minY) minY = oy[i];
        if (oy[i] > maxY) maxY = oy[i];
      }
      const stx = cx[Math.min(1, n - 1)] - cx[0];
      const sty = cy[Math.min(1, n - 1)] - cy[0];
      const stl = Math.hypot(stx, sty) || 1;
      const etx = cx[n - 1] - cx[Math.max(0, n - 2)];
      const ety = cy[n - 1] - cy[Math.max(0, n - 2)];
      const etl = Math.hypot(etx, ety) || 1;

      lanes.push({
        index: lanes.length,
        roadIndex: w.roadIndex,
        reverseIndex: forward ? base + 1 : base,
        cls: w.cls,
        isBus: w.isBus,
        startNode: forward ? w.startNode : w.endNode,
        endNode: forward ? w.endNode : w.startNode,
        cx,
        cy,
        ox,
        oy,
        cum,
        absElev: new Float32Array(n).fill(UNKNOWN_ELEV),
        n,
        length: cum[n - 1],
        laneOffset,
        speedMps: speedMpsForClass(w.cls),
        next: [],
        busNext: [],
        deadEnd: false,
        startTx: stx / stl,
        startTy: sty / stl,
        endTx: etx / etl,
        endTy: ety / etl,
        minX,
        maxX,
        minY,
        maxY,
      });
    }
  }

  const byStartNode = new Map<number, number[]>();
  for (const lane of lanes) {
    const list = byStartNode.get(lane.startNode);
    if (list) list.push(lane.index);
    else byStartNode.set(lane.startNode, [lane.index]);
  }

  for (const lane of lanes) {
    const candidates = byStartNode.get(lane.endNode) ?? [];
    // No U-turn onto the reverse of the same polyline: endpoints without other connecting
    // edges are genuine dead ends where vehicles fade out cleanly.
    const filtered = candidates.filter((c) => c !== lane.index && c !== lane.reverseIndex);
    const scored = filtered.map((c) => {
      const nl = lanes[c];
      return { c, align: lane.endTx * nl.startTx + lane.endTy * nl.startTy };
    });
    scored.sort((a, b) => b.align - a.align || a.c - b.c);
    // Regular vehicles never enter named Tuzobus corridor lanes via lane.next.
    lane.next = scored.map((s) => s.c).filter((c) => !lanes[c].isBus);
    lane.busNext = lane.isBus ? scored.map((s) => s.c).filter((c) => lanes[c].isBus) : [];
    lane.deadEnd = lane.next.length === 0;
  }

  return lanes;
}

/** Linear interpolation of right-offset polyline at arc length s; writes into out. */
export function sampleLaneOffsetPoint(
  lane: Lane,
  s: number,
  out: { x: number; y: number; segIndex?: number; segT?: number },
): void {
  const clamped = Math.max(0, Math.min(lane.length, s));
  let lo = 0;
  let hi = lane.n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (lane.cum[mid] <= clamped) lo = mid;
    else hi = mid;
  }
  const span = lane.cum[hi] - lane.cum[lo];
  const t = span > 1e-6 ? (clamped - lane.cum[lo]) / span : 0;
  out.x = lane.ox[lo] + (lane.ox[hi] - lane.ox[lo]) * t;
  out.y = lane.oy[lo] + (lane.oy[hi] - lane.oy[lo]) * t;
  out.segIndex = lo;
  out.segT = t;
}

function distPointToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = 0;
  if (l2 > 1e-9) t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  const qx = ax + dx * t - px;
  const qy = ay + dy * t - py;
  return qx * qx + qy * qy;
}

/** Shortest distance in metres from point (x,y) to polyline (xs, ys). */
export function distancePointToPolyline(x: number, y: number, xs: ArrayLike<number>, ys: ArrayLike<number>): number {
  let best = Infinity;
  for (let i = 0; i < xs.length - 1; i++) {
    const d2 = distPointToSegmentSq(x, y, xs[i], ys[i], xs[i + 1], ys[i + 1]);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

// ---------------------------------------------------------------------------
// Polygon / footpath helpers for pedestrians
// ---------------------------------------------------------------------------

export function pointInRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** rings[0] = outer ring in [east, north] metres, rings[1..] = holes. */
export function pointInPolygonRings(x: number, y: number, rings: number[][][]): boolean {
  if (rings.length === 0 || !pointInRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(x, y, rings[i])) return false;
  }
  return true;
}

export interface PedestrianPolygon {
  rings: number[][][];
  areaM2: number;
  interior: Array<[number, number]>;
}

export interface FootpathPath {
  /** Clave estable (calle y lado, o paso de plaza): la reconoce al cambiar de zonas. */
  key: number;
  xs: Float64Array;
  ys: Float64Array;
  cum: Float64Array;
  length: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** True for sidewalks (offset outside asphalt from road axis) and plaza walkways. */
  sidewalk?: boolean;
}

function ringAreaAbs(ring: number[][]): number {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) * 0.5;
}

export interface PedestrianAreas {
  polygons: PedestrianPolygon[];
  footpaths: FootpathPath[];
}

/** Extract pedestrian polygons from plaza.geojson and footpaths from vida roads + plaza lines. */
export function parsePedestrianAreas(rawPlaza: unknown, network: VidaNetwork, seed = 1337): PedestrianAreas {
  const origin = network.origin;
  const polygons: PedestrianPolygon[] = [];
  const footpaths: FootpathPath[] = [];

  const pushLocalFootpath = (key: number, inX: ArrayLike<number>, inY: ArrayLike<number>, sidewalk: boolean) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < inX.length; i++) {
      const e = inX[i];
      const n = inY[i];
      if (!Number.isFinite(e) || !Number.isFinite(n)) continue;
      const last = xs.length - 1;
      if (last >= 0 && Math.hypot(e - xs[last], n - ys[last]) < 0.5) continue;
      xs.push(e);
      ys.push(n);
    }
    if (xs.length < 2) return;
    const cum = new Float64Array(xs.length);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      if (i > 0) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
      if (xs[i] < minX) minX = xs[i];
      if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i];
      if (ys[i] > maxY) maxY = ys[i];
    }
    const length = cum[cum.length - 1];
    if (length < 8) return;
    footpaths.push({ key, xs: Float64Array.from(xs), ys: Float64Array.from(ys), cum, length, minX, maxX, minY, maxY, sidewalk });
  };

  const pushFootpath = (coords: Array<ArrayLike<number>>, sidewalk: boolean) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      if (!c || c.length < 2) continue;
      const [e, n] = lngLatToLocalMeters(Number(c[0]), Number(c[1]), origin);
      xs.push(e);
      ys.push(n);
    }
    pushLocalFootpath(-1 - footpaths.length, xs, ys, sidewalk);
  };

  if (rawPlaza && typeof rawPlaza === 'object') {
    const feats = (rawPlaza as { features?: unknown[] }).features;
    if (Array.isArray(feats)) {
      for (const f of feats) {
        if (!f || typeof f !== 'object') continue;
        const feat = f as { properties?: { kind?: string; part?: string }; geometry?: { type?: string; coordinates?: unknown } };
        const kind = feat.properties?.kind;
        const part = feat.properties?.part;
        const geom = feat.geometry;
        if (!geom || !geom.type || !geom.coordinates) continue;
        // Open pedestrian field polygons only (skip duplicate decorative inlays and border bands),
        // including the main Plaza field (kind === 'plaza', part === 'field').
        if ((kind === 'pedestrian' || kind === 'plaza') && geom.type === 'Polygon' && (part === 'field' || !part) && Array.isArray(geom.coordinates)) {
          const rings: number[][][] = [];
          for (const rawRing of geom.coordinates as Array<Array<[number, number]>>) {
            if (!Array.isArray(rawRing) || rawRing.length < 3) continue;
            const ring: number[][] = [];
            for (const pt of rawRing) {
              if (!Array.isArray(pt) || pt.length < 2) continue;
              const [e, n] = lngLatToLocalMeters(Number(pt[0]), Number(pt[1]), origin);
              ring.push([e, n]);
            }
            if (ring.length >= 3) rings.push(ring);
          }
          if (rings.length === 0) continue;
          const interior = sampleInteriorPoints(rings, seed + polygons.length * 97);
          if (interior.length >= 1) polygons.push({ rings, areaM2: ringAreaAbs(rings[0]), interior });
        } else if ((kind === 'pedestrian' || kind === 'plaza') && geom.type === 'LineString' && Array.isArray(geom.coordinates)) {
          pushFootpath(geom.coordinates as Array<[number, number]>, true);
        }
      }
    }
  }

  // Sidewalks offset laterally from real road axes outside the asphalt carriageway
  // (mitad del asfalto dibujado + 0.75 m: en calles angostas un margen mayor los metía a los edificios).
  for (const road of network.roads) {
    if (!isVehicleClass(road.cls) || road.cls === 'service') continue;
    const n = road.xs.length;
    if (n < 2) continue;
    const walkOffset = road.widthM ? road.widthM / 2 + 0.3 : (ASPHALT_WIDTH_M[road.cls] ?? 6) / 2 + 0.75;
    for (let side = -1; side <= 1; side += 2) {
      const sx = new Float64Array(n);
      const sy = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const i0 = Math.max(0, i - 1);
        const i1 = Math.min(n - 2, i);
        let nx = 0;
        let ny = 0;
        for (let k = i0; k <= i1; k++) {
          const dx = road.xs[k + 1] - road.xs[k];
          const dy = road.ys[k + 1] - road.ys[k];
          const L = Math.hypot(dx, dy) || 1;
          nx += dy / L;
          ny += -dx / L;
        }
        const nl = Math.hypot(nx, ny) || 1;
        sx[i] = road.xs[i] + (nx / nl) * walkOffset * side;
        sy[i] = road.ys[i] + (ny / nl) * walkOffset * side;
      }
      pushLocalFootpath(road.id * 2 + (side > 0 ? 1 : 0), sx, sy, true);
    }
  }

  return { polygons, footpaths };
}

function sampleInteriorPoints(rings: number[][][], seed: number): Array<[number, number]> {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of rings[0]) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  const out: Array<[number, number]> = [];
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (spanX < 2 || spanY < 2) return out;
  const steps = Math.max(6, Math.min(44, Math.ceil(Math.max(spanX, spanY) / 2.5)));
  const dx = spanX / steps;
  const dy = spanY / steps;
  const rng = mulberry32(seed);
  for (const margin of [1.0, 0.35, 0.0]) {
    for (let iy = 0; iy < steps; iy++) {
      for (let ix = 0; ix < steps; ix++) {
        const x = minX + (ix + 0.2 + rng() * 0.6) * dx;
        const y = minY + (iy + 0.2 + rng() * 0.6) * dy;
        if (!pointInPolygonRings(x, y, rings)) continue;
        if (margin > 0 && distanceToRing(x, y, rings[0]) < margin) continue;
        out.push([x, y]);
      }
    }
    if (out.length >= 2) break;
  }
  if (out.length === 0) {
    let cx = 0;
    let cy = 0;
    for (const p of rings[0]) {
      cx += p[0];
      cy += p[1];
    }
    cx /= rings[0].length;
    cy /= rings[0].length;
    if (pointInPolygonRings(cx, cy, rings)) out.push([cx, cy]);
  }
  return out;
}

function distanceToRing(x: number, y: number, ring: number[][]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    best = Math.min(best, Math.sqrt(distPointToSegmentSq(x, y, a[0], a[1], b[0], b[1])));
  }
  return best;
}

function sampleFootpathAt(fp: FootpathPath, s: number, out: { x: number; y: number }): void {
  const c = Math.max(0, Math.min(fp.length, s));
  let lo = 0;
  let hi = fp.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (fp.cum[mid] <= c) lo = mid;
    else hi = mid;
  }
  const span = fp.cum[hi] - fp.cum[lo];
  const t = span > 1e-6 ? (c - fp.cum[lo]) / span : 0;
  out.x = fp.xs[lo] + (fp.xs[hi] - fp.xs[lo]) * t;
  out.y = fp.ys[lo] + (fp.ys[hi] - fp.ys[lo]) * t;
}

// ---------------------------------------------------------------------------
// Simulation (deterministic seed, fixed pools, zero allocations in step/updateCamera)
// ---------------------------------------------------------------------------

export interface VehicleState {
  id: number;
  active: boolean;
  type: VehicleType;
  typeIndex: number;
  laneIndex: number;
  s: number;
  speed: number;
  cruiseSpeed: number;
  length: number;
  width: number;
  laneOffset: number;
  fade: number;
  east: number;
  north: number;
  headingRad: number;
  segIndex: number;
  segT: number;
  color: RGB;
}

export interface PedestrianState {
  id: number;
  active: boolean;
  kind: 'poly' | 'path';
  areaIndex: number;
  pathIndex: number;
  targetIndex: number;
  s: number;
  /** Stretch of the sidewalk clear of asphalt where this pedestrian walks; empty until placed. */
  s0: number;
  s1: number;
  dir: number;
  east: number;
  north: number;
  headingRad: number;
  speed: number;
  phase: number;
  bob: number;
  scale: number;
  clothing: RGB;
  skin: RGB;
}

export interface TrafficSimulationOptions {
  seed?: number;
  maxVehicles?: number;
  maxPedestrians?: number;
  radiusM?: number;
}

const GRID_CELL_M = 220;
const BUS_SPAWN_MAX_DIST_M = 420;
const DEAD_END_STOP_S_MARGIN = 0.9;
const JUNCTION_ENTRY_CLEAR_S = 10;

export function pairMinCentreGap(aLen: number, bLen: number): number {
  return (aLen + bLen) * 0.5 + BUMPER_GAP_M;
}

export class TrafficSimulation {
  network!: VidaNetwork;
  lanes!: Lane[];
  pedAreas!: PedestrianAreas;
  readonly vehicles: VehicleState[] = [];
  readonly pedestrians: PedestrianState[] = [];
  readonly maxVehicles: number;
  readonly maxPedestrians: number;
  readonly radiusM: number;
  readonly seed: number;

  vehicleCount = 0;
  pedestrianCount = 0;
  busCount = 0;
  time = 0;
  playing = true;

  lastRecycleEast = 0;
  lastRecycleNorth = 0;

  private rngState: number;
  private camEast = 0;
  private camNorth = 0;
  private camInitialized = false;

  // Preallocated scratch buffers — never allocated per frame.
  private laneMinS!: Float32Array;
  private laneCount!: Int32Array;
  private laneCountStamp!: Int32Array;
  private countStamp = 0;
  private laneHead!: Int32Array;
  private nextInLane: Int32Array;
  private activeLaneList: Int32Array;
  private laneScratch: Int32Array;
  private nearLanesBuf!: Int32Array;
  private seenStamp!: Int32Array;
  private stamp = 0;
  private footpathsNear!: Int32Array;
  private footpathsNearCount = 0;
  private sidewalkPathsNear!: Int32Array;
  private sidewalkPathsNearCount = 0;
  private nearPolygons!: Int32Array;
  private nearPolygonsCount = 0;
  private busLanesBuf!: Int32Array;
  private nearLaneWeights!: Float64Array;
  private desiredBuses = 0;
  private spawnAccum = 0;
  private readonly scratchPt = { x: 0, y: 0, segIndex: 0, segT: 0 };
  private readonly scratchPt2 = { x: 0, y: 0, segIndex: 0, segT: 0 };
  private readonly scratchFp = { x: 0, y: 0 };

  private readonly laneGrid = new Map<string, number[]>();
  private spawnableBusLane!: Uint8Array;

  constructor(
    network: VidaNetwork,
    lanes: Lane[],
    pedAreas: PedestrianAreas,
    options: TrafficSimulationOptions = {},
  ) {
    this.seed = (options.seed ?? 20261224) >>> 0;
    this.rngState = this.seed;
    this.maxVehicles = Math.min(MAX_VEHICLES, Math.max(0, options.maxVehicles ?? MAX_VEHICLES));
    this.maxPedestrians = Math.min(MAX_PEDESTRIANS, Math.max(0, options.maxPedestrians ?? MAX_PEDESTRIANS));
    this.radiusM = options.radiusM ?? SIM_RADIUS_M;

    this.nextInLane = new Int32Array(this.maxVehicles);
    this.activeLaneList = new Int32Array(this.maxVehicles);
    this.laneScratch = new Int32Array(this.maxVehicles);
    this.bindNetwork(network, lanes, pedAreas);

    for (let i = 0; i < this.maxVehicles; i++) {
      this.vehicles.push({
        id: i,
        active: false,
        type: 'car',
        typeIndex: 0,
        laneIndex: 0,
        s: 0,
        speed: 0,
        cruiseSpeed: 8,
        length: VEHICLE_SPECS.car.length,
        width: VEHICLE_SPECS.car.width,
        laneOffset: 2.5,
        fade: 1,
        east: 0,
        north: 0,
        headingRad: 0,
        segIndex: 0,
        segT: 0,
        color: [1, 1, 1],
      });
    }

    for (let i = 0; i < this.maxPedestrians; i++) {
      const clothing = PED_CLOTHING[Math.floor(this.rand() * PED_CLOTHING.length) % PED_CLOTHING.length];
      const skin = PED_SKIN[Math.floor(this.rand() * PED_SKIN.length) % PED_SKIN.length];
      const polyShare = pedAreas.polygons.length > 0 ? 0.6 : 0;
      const usePoly = i < Math.round(this.maxPedestrians * polyShare);
      const ped: PedestrianState = {
        id: i,
        active: true,
        kind: usePoly ? 'poly' : 'path',
        areaIndex: 0,
        pathIndex: 0,
        targetIndex: 0,
        s: 0,
        s0: 0,
        s1: 0,
        dir: this.rand() < 0.5 ? -1 : 1,
        east: 0,
        north: 0,
        headingRad: 0,
        speed: 0.95 + this.rand() * 0.5,
        phase: this.rand() * Math.PI * 2,
        bob: 0,
        scale: 1.05 + this.rand() * 0.14,
        clothing,
        skin,
      };
      if (usePoly) this.initPolyPedestrian(ped, i % pedAreas.polygons.length);
      else this.initPathPedestrian(ped, i % Math.max(1, pedAreas.footpaths.length), true);
      this.pedestrians.push(ped);
      if (ped.active) this.pedestrianCount++;
    }
    this.rebuildFootpathsNear(0, 0, this.radiusM + 40);
  }

  private bindNetwork(network: VidaNetwork, lanes: Lane[], pedAreas: PedestrianAreas): void {
    this.network = network;
    this.lanes = lanes;
    this.pedAreas = pedAreas;
    const nl = lanes.length;
    this.laneMinS = new Float32Array(nl);
    this.laneCount = new Int32Array(nl);
    this.laneCountStamp = new Int32Array(nl);
    this.laneHead = new Int32Array(nl);
    this.nearLanesBuf = new Int32Array(nl);
    this.seenStamp = new Int32Array(nl);
    this.footpathsNear = new Int32Array(pedAreas.footpaths.length);
    this.sidewalkPathsNear = new Int32Array(pedAreas.footpaths.length);
    this.sidewalkPathsNearCount = 0;
    this.nearPolygons = new Int32Array(pedAreas.polygons.length);
    this.nearPolygonsCount = 0;
    this.busLanesBuf = new Int32Array(nl);
    this.nearLaneWeights = new Float64Array(nl);
    this.spawnableBusLane = new Uint8Array(nl);

    this.laneGrid.clear();
    for (const lane of lanes) {
      const c0x = Math.floor((lane.minX - lane.laneOffset) / GRID_CELL_M);
      const c1x = Math.floor((lane.maxX + lane.laneOffset) / GRID_CELL_M);
      const c0y = Math.floor((lane.minY - lane.laneOffset) / GRID_CELL_M);
      const c1y = Math.floor((lane.maxY + lane.laneOffset) / GRID_CELL_M);
      for (let cx = c0x; cx <= c1x; cx++) {
        for (let cy = c0y; cy <= c1y; cy++) {
          const key = cellKey(cx, cy);
          const bucket = this.laneGrid.get(key);
          if (bucket) bucket.push(lane.index);
          else this.laneGrid.set(key, [lane.index]);
        }
      }
      if (lane.isBus && lane.length >= 26) this.spawnableBusLane[lane.index] = 1;
    }
  }

  /** Cambia las calles cargadas sin mover a nadie: quien va por una calle que sigue presente continúa igual. */
  setNetwork(network: VidaNetwork, lanes: Lane[], pedAreas: PedestrianAreas): void {
    const isForward = (lane: Lane): boolean => lane.index < lane.reverseIndex;
    const forwardLane = new Map<number, number>();
    for (const lane of lanes) if (isForward(lane)) forwardLane.set(network.roads[lane.roadIndex].id, lane.index);
    const newLane = this.lanes.map((lane) => {
      const base = forwardLane.get(this.network.roads[lane.roadIndex].id);
      if (base === undefined) return -1;
      const li = isForward(lane) ? base : lanes[base].reverseIndex;
      lanes[li].absElev.set(lane.absElev);
      return li;
    });
    for (const v of this.vehicles) {
      if (!v.active) continue;
      const li = newLane[v.laneIndex];
      if (li < 0) this.deactivateVehicle(v);
      else v.laneIndex = li;
    }
    const pathByKey = new Map(pedAreas.footpaths.map((fp, i) => [fp.key, i]));
    for (const p of this.pedestrians) {
      if (p.kind !== 'path') continue;
      const pi = pathByKey.get(this.pedAreas.footpaths[p.pathIndex]?.key ?? NaN);
      if (pi === undefined) p.active = false; // updateCamera lo reubica cerca de la cámara.
      p.pathIndex = pi ?? 0;
    }
    this.bindNetwork(network, lanes, pedAreas);
  }

  setPlaying(playing: boolean): void {
    this.playing = Boolean(playing);
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private rand(): number {
    const r = nextRng(this.rngState);
    this.rngState = r.state;
    return r.value;
  }

  private incLaneCount(li: number): void {
    if (this.laneCountStamp[li] !== this.countStamp) {
      this.laneCountStamp[li] = this.countStamp;
      this.laneCount[li] = 0;
    }
    this.laneCount[li]++;
  }

  private initPolyPedestrian(ped: PedestrianState, areaIndex: number): void {
    if (this.pedAreas.polygons.length === 0) {
      ped.active = false;
      return;
    }
    const ai = ((areaIndex % this.pedAreas.polygons.length) + this.pedAreas.polygons.length) % this.pedAreas.polygons.length;
    const poly = this.pedAreas.polygons[ai];
    ped.active = true;
    ped.kind = 'poly';
    ped.areaIndex = ai;
    const start = Math.floor(this.rand() * poly.interior.length) % poly.interior.length;
    ped.east = poly.interior[start][0];
    ped.north = poly.interior[start][1];
    ped.targetIndex = poly.interior.length > 1
      ? (start + 1 + Math.floor(this.rand() * (poly.interior.length - 1))) % poly.interior.length
      : 0;
    const t = poly.interior[ped.targetIndex];
    ped.headingRad = Math.atan2(t[0] - ped.east, t[1] - ped.north);
  }

  /** True on the asphalt of any street, as drawn. */
  private onAsphalt(x: number, y: number): boolean {
    const pad = 6;
    for (let gx = Math.floor((x - pad) / GRID_CELL_M); gx <= Math.floor((x + pad) / GRID_CELL_M); gx++) {
      for (let gy = Math.floor((y - pad) / GRID_CELL_M); gy <= Math.floor((y + pad) / GRID_CELL_M); gy++) {
        for (const li of this.laneGrid.get(cellKey(gx, gy)) ?? []) {
          const lane = this.lanes[li];
          if (x < lane.minX - pad || x > lane.maxX + pad || y < lane.minY - pad || y > lane.maxY + pad) continue;
          const half = (this.network.roads[lane.roadIndex].widthM ?? ASPHALT_WIDTH_M[lane.cls] ?? 6) / 2 - 0.1;
          for (let i = 0; i < lane.n - 1; i++) {
            if (distPointToSegmentSq(x, y, lane.cx[i], lane.cy[i], lane.cx[i + 1], lane.cy[i + 1]) < half * half) return true;
          }
        }
      }
    }
    return false;
  }

  /** Limits the walk to the block: from the current spot until the sidewalk meets asphalt. */
  private findClearStretch(ped: PedestrianState, fp: FootpathPath): boolean {
    if (this.onAsphalt(ped.east, ped.north)) return false;
    const reach = (dir: number): number => {
      let s = ped.s;
      while (Math.abs(s - ped.s) < 45) {
        const next = s + dir * 1.5;
        if (next < 0 || next > fp.length) break;
        sampleFootpathAt(fp, next, this.scratchFp);
        if (this.onAsphalt(this.scratchFp.x, this.scratchFp.y)) break;
        s = next;
      }
      return s;
    };
    ped.s0 = reach(-1);
    ped.s1 = reach(1);
    return ped.s1 - ped.s0 >= 4;
  }

  private initPathPedestrian(ped: PedestrianState, pathIndex: number, randomS: boolean): void {
    const paths = this.pedAreas.footpaths;
    if (paths.length === 0) {
      if (this.pedAreas.polygons.length > 0) this.initPolyPedestrian(ped, ped.id % this.pedAreas.polygons.length);
      else ped.active = false;
      return;
    }
    const pi = ((pathIndex % paths.length) + paths.length) % paths.length;
    const fp = paths[pi];
    ped.active = true;
    ped.kind = 'path';
    ped.pathIndex = pi;
    ped.s0 = 0;
    ped.s1 = 0;
    ped.s = randomS ? 0.5 + this.rand() * (fp.length - 1) : this.rand() < 0.5 ? 0.5 : fp.length - 0.5;
    ped.dir = this.rand() < 0.5 ? -1 : 1;
    sampleFootpathAt(fp, ped.s, this.scratchFp);
    ped.east = this.scratchFp.x;
    ped.north = this.scratchFp.y;
  }

  private rebuildFootpathsNear(cx: number, cy: number, radius: number): void {
    const paths = this.pedAreas.footpaths;
    this.footpathsNearCount = 0;
    const r2 = radius * radius;
    for (let i = 0; i < paths.length; i++) {
      const fp = paths[i];
      const dx = cx < fp.minX ? fp.minX - cx : cx > fp.maxX ? cx - fp.maxX : 0;
      const dy = cy < fp.minY ? fp.minY - cy : cy > fp.maxY ? cy - fp.maxY : 0;
      if (dx * dx + dy * dy <= r2) this.footpathsNear[this.footpathsNearCount++] = i;
    }
  }

  private laneDistSqToPoint(lane: Lane, x: number, y: number): number {
    let best = Infinity;
    for (let i = 0; i < lane.n - 1; i++) {
      const d2 = distPointToSegmentSq(x, y, lane.ox[i], lane.oy[i], lane.ox[i + 1], lane.oy[i + 1]);
      if (d2 < best) best = d2;
    }
    return best;
  }

  private queryNearLanes(cx: number, cy: number, radius: number, outBuf?: Int32Array): number {
    const pad = radius + 30;
    const c0x = Math.floor((cx - pad) / GRID_CELL_M);
    const c1x = Math.floor((cx + pad) / GRID_CELL_M);
    const c0y = Math.floor((cy - pad) / GRID_CELL_M);
    const c1y = Math.floor((cy + pad) / GRID_CELL_M);
    this.stamp++;
    const stamp = this.stamp;
    const r2 = radius * radius;
    let count = 0;
    for (let gx = c0x; gx <= c1x; gx++) {
      for (let gy = c0y; gy <= c1y; gy++) {
        const bucket = this.laneGrid.get(cellKey(gx, gy));
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const li = bucket[k];
          if (this.seenStamp[li] === stamp) continue;
          this.seenStamp[li] = stamp;
          const lane = this.lanes[li];
          const bx = cx < lane.minX ? lane.minX - cx : cx > lane.maxX ? cx - lane.maxX : 0;
          const by = cy < lane.minY ? lane.minY - cy : cy > lane.maxY ? cy - lane.maxY : 0;
          if (bx * bx + by * by > r2) continue;
          const d2 = this.laneDistSqToPoint(lane, cx, cy);
          const buf = outBuf ?? this.nearLanesBuf;
          if (d2 <= r2 && count < buf.length) buf[count++] = li;
        }
      }
    }
    return count;
  }

  private placeVehicleTransform(v: VehicleState): void {
    const lane = this.lanes[v.laneIndex];
    sampleLaneOffsetPoint(lane, v.s, this.scratchPt);
    const x = this.scratchPt.x;
    const y = this.scratchPt.y;
    v.east = x;
    v.north = y;
    v.segIndex = this.scratchPt.segIndex ?? 0;
    v.segT = this.scratchPt.segT ?? 0;

    // Pure-pursuit lookahead: smooth turning at vertices and through junctions.
    const look = v.typeIndex === 3 ? Math.max(7, v.speed * 0.75) : Math.max(4.2, v.speed * 0.55);
    const aheadS = v.s + look;
    let tx = 0;
    let ty = 0;
    if (aheadS <= lane.length) {
      sampleLaneOffsetPoint(lane, aheadS, this.scratchPt2);
      tx = this.scratchPt2.x - x;
      ty = this.scratchPt2.y - y;
    } else if ((v.typeIndex === 3 ? lane.busNext.length : lane.next.length) > 0) {
      sampleLaneOffsetPoint(lane, lane.length, this.scratchPt2);
      const endX = this.scratchPt2.x;
      const endY = this.scratchPt2.y;
      const nl = this.lanes[v.typeIndex === 3 ? lane.busNext[0] : lane.next[0]];
      sampleLaneOffsetPoint(nl, Math.min(nl.length, aheadS - lane.length), this.scratchPt2);
      tx = endX - x + (this.scratchPt2.x - endX);
      ty = endY - y + (this.scratchPt2.y - endY);
    } else {
      sampleLaneOffsetPoint(lane, Math.max(0, v.s - 2), this.scratchPt2);
      tx = x - this.scratchPt2.x;
      ty = y - this.scratchPt2.y;
      if (Math.hypot(tx, ty) < 1e-4) {
        tx = lane.endTx;
        ty = lane.endTy;
      }
    }
    if (Math.hypot(tx, ty) > 1e-5) v.headingRad = Math.atan2(tx, ty);
  }

  private hasSpawnRoomOnLane(laneIdx: number, s: number, length: number): boolean {
    for (let i = 0; i < this.vehicles.length; i++) {
      const u = this.vehicles[i];
      if (!u.active || u.laneIndex !== laneIdx) continue;
      const need = pairMinCentreGap(length, u.length) + 1.5;
      if (Math.abs(u.s - s) < need) return false;
    }
    return true;
  }

  private chooseVehicleTypeIndex(lane: Lane): number {
    if (lane.isBus) return 3;
    const r = this.rand();
    if (lane.cls === 'primary' || lane.cls === 'secondary' || lane.cls === 'tertiary' || lane.cls === 'trunk') {
      if (r < 0.14) return 1;
      if (r < 0.30) return 2;
      return 0;
    }
    if (r < 0.12) return 1;
    if (r < 0.26) return 2;
    return 0;
  }

  private spawnVehicleInSlot(
    slot: number,
    lane: Lane,
    s: number,
    fullFadeIn: boolean,
    forcedTypeIndex?: number,
  ): void {
    const v = this.vehicles[slot];
    const ti = forcedTypeIndex !== undefined ? forcedTypeIndex : this.chooseVehicleTypeIndex(lane);
    const type: VehicleType = ti === 3 ? 'bus' : ti === 1 ? 'combi' : ti === 2 ? 'taxi' : 'car';
    const spec = VEHICLE_SPECS[type];
    v.active = true;
    v.type = type;
    v.typeIndex = ti;
    v.laneIndex = lane.index;
    v.length = spec.length;
    v.width = spec.width;
    v.laneOffset = lane.laneOffset;
    v.s = Math.max(0.5, Math.min(lane.length - 0.5, s));
    const baseSpeed = ti === 3
      ? Math.min(lane.speedMps, 10.5)
      : ti === 1
        ? Math.min(lane.speedMps, 10)
        : lane.speedMps;
    v.cruiseSpeed = baseSpeed * (0.88 + this.rand() * 0.24);
    v.speed = v.cruiseSpeed * 0.85;
    v.fade = fullFadeIn ? 1 : 0;
    const palette = ti === 0 ? CAR_COLORS : ti === 1 ? COMBI_COLORS : TAXI_COLORS;
    v.color = palette[Math.floor(this.rand() * palette.length) % palette.length];
    this.placeVehicleTransform(v);
    this.vehicleCount++;
    if (ti === 3) this.busCount++;
  }

  private has2DClearance(x: number, y: number, length: number): boolean {
    for (let i = 0; i < this.vehicles.length; i++) {
      const u = this.vehicles[i];
      if (!u.active) continue;
      const minD = (length + u.length) * 0.5 + 1.8;
      const dx = u.east - x;
      const dy = u.north - y;
      if (dx * dx + dy * dy < minD * minD) return false;
    }
    return true;
  }

  private findFreeVehicleSlot(): number {
    for (let i = 0; i < this.vehicles.length; i++) {
      if (!this.vehicles[i].active) return i;
    }
    return -1;
  }

  private deactivateVehicle(v: VehicleState): void {
    if (!v.active) return;
    v.active = false;
    this.vehicleCount--;
    if (v.typeIndex === 3) this.busCount--;
  }

  /** Keep 3-6 (target 5) articulated buses on nearby Tuzobus corridor lanes within 900 m. */
  private maintainBuses(first: boolean): void {
    const desired = this.desiredBuses;
    if (this.maxVehicles <= 0 || desired <= 0) {
      if (this.busCount > 0) {
        for (let i = 0; i < this.vehicles.length; i++) {
          const v = this.vehicles[i];
          if (v.active && v.typeIndex === 3) this.deactivateVehicle(v);
        }
      }
      return;
    }
    // Remove buses that left corridors or strayed far from camera, and trim excess.
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active || v.typeIndex !== 3) continue;
      const lane = this.lanes[v.laneIndex];
      const dx = v.east - this.camEast;
      const dy = v.north - this.camNorth;
      if (!lane.isBus || dx * dx + dy * dy > SIM_DESPAWN_RADIUS_M * SIM_DESPAWN_RADIUS_M) {
        this.deactivateVehicle(v);
      }
    }
    if (this.busCount > desired) {
      for (let i = this.vehicles.length - 1; i >= 0 && this.busCount > desired; i--) {
        const v = this.vehicles[i];
        if (v.active && v.typeIndex === 3) this.deactivateVehicle(v);
      }
    }
    if (this.busCount >= desired || this.vehicleCount >= this.maxVehicles) return;

    const rawBusCount = this.queryNearLanes(this.camEast, this.camNorth, CORRIDOR_BUS_RADIUS_M, this.busLanesBuf);
    let nBusNear = 0;
    for (let k = 0; k < rawBusCount; k++) {
      const li = this.busLanesBuf[k];
      if (this.lanes[li].isBus && this.spawnableBusLane[li] === 1 && this.lanes[li].length >= 26) {
        this.busLanesBuf[nBusNear++] = li;
      }
    }
    if (nBusNear === 0) return;
    const minCamD2 = first ? 0 : MIN_SPAWN_DIST_FROM_CAM_M * MIN_SPAWN_DIST_FROM_CAM_M;
    const busLen = VEHICLE_SPECS.bus.length;
    let guard = 0;
    const maxGuard = 320;
    while (this.busCount < desired && this.vehicleCount < this.maxVehicles && guard++ < maxGuard) {
      const li = this.busLanesBuf[Math.floor(this.rand() * nBusNear) % nBusNear];
      const lane = this.lanes[li];
      // Prefer bus lanes passing near the camera so corridor buses show in the close view.
      if (this.laneDistSqToPoint(lane, this.camEast, this.camNorth) > (BUS_SPAWN_MAX_DIST_M + 80) ** 2) continue;
      for (let attempt = 0; attempt < 8; attempt++) {
        const sPos = 2 + this.rand() * (lane.length - 4);
        sampleLaneOffsetPoint(lane, sPos, this.scratchPt);
        const x = this.scratchPt.x;
        const y = this.scratchPt.y;
        const dx = x - this.camEast;
        const dy = y - this.camNorth;
        const d2 = dx * dx + dy * dy;
        if (d2 < minCamD2 || d2 > BUS_SPAWN_MAX_DIST_M * BUS_SPAWN_MAX_DIST_M) continue;
        if (!this.hasSpawnRoomOnLane(li, sPos, busLen)) continue;
        if (!this.has2DClearance(x, y, busLen)) continue;
        const slot = this.findFreeVehicleSlot();
        if (slot < 0) return;
        this.spawnVehicleInSlot(slot, lane, sPos, true, 3);
        break;
      }
    }
  }

  private rebuildPedestrianSourcesNear(cx: number, cy: number): void {
    this.sidewalkPathsNearCount = 0;
    const r2 = 268 * 268;
    const paths = this.pedAreas.footpaths;
    for (let i = 0; i < paths.length; i++) {
      const fp = paths[i];
      if (!fp.sidewalk) continue;
      const dx = cx < fp.minX ? fp.minX - cx : cx > fp.maxX ? cx - fp.maxX : 0;
      const dy = cy < fp.minY ? fp.minY - cy : cy > fp.maxY ? cy - fp.maxY : 0;
      if (dx * dx + dy * dy <= r2) this.sidewalkPathsNear[this.sidewalkPathsNearCount++] = i;
    }
    this.nearPolygonsCount = 0;
    for (let i = 0; i < this.pedAreas.polygons.length; i++) {
      const poly = this.pedAreas.polygons[i];
      if (poly.interior.length === 0 || poly.areaM2 < 25) continue;
      let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
      for (const pt of poly.rings[0]) {
        if (pt[0] < bx0) bx0 = pt[0];
        if (pt[0] > bx1) bx1 = pt[0];
        if (pt[1] < by0) by0 = pt[1];
        if (pt[1] > by1) by1 = pt[1];
      }
      const dx = cx < bx0 ? bx0 - cx : cx > bx1 ? cx - bx1 : 0;
      const dy = cy < by0 ? by0 - cy : cy > by1 ? cy - by1 : 0;
      if (dx * dx + dy * dy <= 285 * 285) this.nearPolygons[this.nearPolygonsCount++] = i;
    }
  }

  private placePedestrianNear(ped: PedestrianState, cx: number, cy: number, first: boolean): void {
    const minD2 = first ? 0 : MIN_SPAWN_DIST_FROM_CAM_M * MIN_SPAWN_DIST_FROM_CAM_M;
    const maxD2 = 270 * 270;
    const prevX = ped.east;
    const prevY = ped.north;
    const prevS = ped.s;
    const prevS0 = ped.s0;
    const prevS1 = ped.s1;
    const prevKind = ped.kind;
    const prevArea = ped.areaIndex;
    const prevPath = ped.pathIndex;
    const prevTarget = ped.targetIndex;
    const prevDir = ped.dir;
    const prevHeading = ped.headingRad;
    const prevActive = ped.active;

    for (let attempt = 0; attempt < 14; attempt++) {
      const tryPoly = this.nearPolygonsCount > 0 && (this.sidewalkPathsNearCount === 0 || this.rand() < 0.45);
      if (tryPoly) {
        // Area-weighted polygon choice so large plaza fields receive most plaza pedestrians.
        let totalW = 0;
        for (let k = 0; k < this.nearPolygonsCount; k++) totalW += this.pedAreas.polygons[this.nearPolygons[k]].areaM2;
        let pick = this.rand() * totalW;
        let ai = this.nearPolygons[0];
        for (let k = 0; k < this.nearPolygonsCount; k++) {
          const idx = this.nearPolygons[k];
          pick -= this.pedAreas.polygons[idx].areaM2;
          if (pick <= 0) { ai = idx; break; }
        }
        this.initPolyPedestrian(ped, ai);
        const dx = ped.east - cx;
        const dy = ped.north - cy;
        const d2 = dx * dx + dy * dy;
        if (ped.active && d2 >= minD2 && d2 <= maxD2) {
          ped.bob = 0;
          return;
        }
      } else if (this.sidewalkPathsNearCount > 0) {
        const fpIdx = this.sidewalkPathsNear[Math.floor(this.rand() * this.sidewalkPathsNearCount) % this.sidewalkPathsNearCount];
        const fp = this.pedAreas.footpaths[fpIdx];
        let onPath = 0;
        for (const other of this.pedestrians) {
          if (other !== ped && other.active && other.kind === 'path' && other.pathIndex === fpIdx) onPath++;
        }
        if (onPath >= Math.max(1, Math.round(fp.length / METRES_PER_PEDESTRIAN))) continue;
        this.initPathPedestrian(ped, fpIdx, true);
        for (let sTry = 0; sTry < 6; sTry++) {
          ped.s = 0.5 + this.rand() * Math.max(0.5, fp.length - 1);
          sampleFootpathAt(fp, ped.s, this.scratchFp);
          ped.east = this.scratchFp.x;
          ped.north = this.scratchFp.y;
          const dx = ped.east - cx;
          const dy = ped.north - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 >= minD2 && d2 <= maxD2 && this.findClearStretch(ped, fp)) {
            ped.bob = 0;
            return;
          }
        }
      } else {
        break;
      }
    }
    // Restore previous placement if no compliant nearby spot found.
    ped.east = prevX;
    ped.north = prevY;
    ped.s = prevS;
    ped.s0 = prevS0;
    ped.s1 = prevS1;
    ped.kind = prevKind;
    ped.areaIndex = prevArea;
    ped.pathIndex = prevPath;
    ped.targetIndex = prevTarget;
    ped.dir = prevDir;
    ped.headingRad = prevHeading;
    ped.active = prevActive;
  }

  /** Weighted (lane length x class density) non-bus spawn top-up concentrated ~60% within 350 m. */
  private populateVehiclesAroundCamera(maxSpawns: number, allowClose: boolean): void {
    const cx = this.camEast;
    const cy = this.camNorth;
    // Despawn vehicles beyond simulation radius or regular cars on corridor lanes.
    const outR2 = SIM_DESPAWN_RADIUS_M * SIM_DESPAWN_RADIUS_M;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active) continue;
      const dx = v.east - cx;
      const dy = v.north - cy;
      if (dx * dx + dy * dy > outR2 || (v.typeIndex !== 3 && this.lanes[v.laneIndex].isBus)) {
        this.deactivateVehicle(v);
      }
    }

    const nearCount = this.queryNearLanes(cx, cy, this.radiusM);
    // Few streets nearby (hillsides, outskirts): fewer cars, never the full fleet on one street.
    let capacity = 0;
    for (let k = 0; k < nearCount; k++) {
      const lane = this.lanes[this.nearLanesBuf[k]];
      if (!lane.isBus && lane.length >= 12) capacity += (lane.length / 1000) * densityPerKmForClass(lane.cls);
    }
    const activeVehicleTarget = Math.min(Math.round(this.maxVehicles * 0.8), Math.round(capacity * VEHICLE_DENSITY_BOOST));
    const targetNear350 = Math.round(activeVehicleTarget * 0.6);
    const targetOuter = Math.max(0, activeVehicleTarget - targetNear350);
    let near350Count = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active) continue;
      const dx = v.east - cx;
      const dy = v.north - cy;
      if (dx * dx + dy * dy <= NEAR_VEHICLE_RADIUS_M * NEAR_VEHICLE_RADIUS_M) near350Count++;
    }
    // Trim excess outer-ring vehicles (>350 m, farthest first) so the inner share stays near 60%.
    let outerCount = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active) continue;
      const dx = v.east - cx;
      const dy = v.north - cy;
      if (dx * dx + dy * dy > NEAR_VEHICLE_RADIUS_M * NEAR_VEHICLE_RADIUS_M) outerCount++;
    }
    if (outerCount > targetOuter && targetOuter >= 0) {
      // Remove farthest outer vehicles in up to 3 distance-ordered passes without allocating arrays.
      for (let pass = 0; pass < 12 && outerCount > targetOuter; pass++) {
        let farIdx = -1;
        let farD2 = NEAR_VEHICLE_RADIUS_M * NEAR_VEHICLE_RADIUS_M;
        for (let i = this.vehicles.length - 1; i >= 0; i--) {
          const v = this.vehicles[i];
          if (!v.active) continue;
          const dx = v.east - cx;
          const dy = v.north - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 > farD2) { farD2 = d2; farIdx = i; }
        }
        if (farIdx < 0) break;
        this.deactivateVehicle(this.vehicles[farIdx]);
        outerCount--;
      }
    }

    const rNear2 = NEAR_VEHICLE_RADIUS_M * NEAR_VEHICLE_RADIUS_M;
    const rSim2 = this.radiusM * this.radiusM;
    const minCamD2 = allowClose ? 0 : MIN_SPAWN_DIST_FROM_CAM_M * MIN_SPAWN_DIST_FROM_CAM_M;
    let spawned = 0;
    let attempts = 0;
    const maxAttempts = Math.max(maxSpawns * 16, 600);

    // Precompute candidate weights once per top-up: lane length x class density x near-camera focus.
    let baseTotalW = 0;
    for (let k = 0; k < nearCount; k++) {
      const lane = this.lanes[this.nearLanesBuf[k]];
      if (lane.isBus || lane.length < 12) {
        this.nearLaneWeights[k] = 0;
        continue;
      }
      const bx = cx < lane.minX ? lane.minX - cx : cx > lane.maxX ? cx - lane.maxX : 0;
      const by = cy < lane.minY ? lane.minY - cy : cy > lane.maxY ? cy - lane.maxY : 0;
      const focus = bx * bx + by * by < 195 * 195 ? 1.75 : 1.0;
      const w = lane.length * densityPerKmForClass(lane.cls) * focus;
      this.nearLaneWeights[k] = w;
      baseTotalW += w;
    }

    while (this.vehicleCount < activeVehicleTarget && spawned < maxSpawns && attempts++ < maxAttempts && nearCount > 0) {
      const wantInner = near350Count < targetNear350;
      if (baseTotalW <= 0) break;

      for (let pickTry = 0; pickTry < 4; pickTry++) {
        let pick = this.rand() * baseTotalW;
        let li = -1;
        for (let k = 0; k < nearCount; k++) {
          const w = this.nearLaneWeights[k];
          if (w <= 0) continue;
          pick -= w;
          if (pick <= 0) { li = this.nearLanesBuf[k]; break; }
        }
        if (li < 0) break;
        const lane = this.lanes[li];
        const laneCap = Math.max(1, Math.ceil((lane.length / 1000) * densityPerKmForClass(lane.cls) * 1.1));
        let laneActive = 0;
        for (let u = 0; u < this.vehicles.length; u++) {
          if (this.vehicles[u].active && this.vehicles[u].laneIndex === li) laneActive++;
        }
        if (laneActive >= laneCap) continue;

        let didSpawn = false;
        for (let sTry = 0; sTry < 8; sTry++) {
          const sPos = 1.5 + this.rand() * (lane.length - 3);
          sampleLaneOffsetPoint(lane, sPos, this.scratchPt);
          const x = this.scratchPt.x;
          const y = this.scratchPt.y;
          const dx = x - cx;
          const dy = y - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 > rSim2 || d2 < minCamD2) continue;
          if (wantInner && d2 > rNear2) continue;
          if (!wantInner && d2 <= rNear2) continue;

          const typeIdx = this.chooseVehicleTypeIndex(lane);
          const tName: VehicleType = typeIdx === 1 ? 'combi' : typeIdx === 2 ? 'taxi' : 'car';
          const spec = VEHICLE_SPECS[tName];
          if (!this.hasSpawnRoomOnLane(li, sPos, spec.length)) continue;
          if (!this.has2DClearance(x, y, spec.length)) continue;

          const freeSlot = this.findFreeVehicleSlot();
          if (freeSlot < 0) break;
          this.spawnVehicleInSlot(freeSlot, lane, sPos, true, typeIdx);
          if (d2 <= rNear2) near350Count++;
          spawned++;
          didSpawn = true;
          break;
        }
        if (didSpawn) break;
      }
    }
  }

  /** Recycle vehicles outside radius and top up nearby lanes deterministically. */
  updateCamera(cx: number, cy: number): void {
    const first = !this.camInitialized;
    const jump = Math.hypot(cx - this.camEast, cy - this.camNorth);
    const initialLike = first || jump > 140;
    // Llegada a otra zona (vuelo o búsqueda): se puebla completa, también junto al centro de la vista.
    const arrival = first || jump > 600;
    this.camEast = cx;
    this.camNorth = cy;
    this.camInitialized = true;
    this.countStamp++;

    // Corridor presence within 900 m (exact segment distance via queryNearLanes).
    const corridorCheckCount = this.queryNearLanes(cx, cy, CORRIDOR_BUS_RADIUS_M, this.busLanesBuf);
    let corridorNear = false;
    for (let k = 0; k < corridorCheckCount; k++) {
      if (this.lanes[this.busLanesBuf[k]].isBus) { corridorNear = true; break; }
    }
    const baseDesired = Math.max(3, Math.min(5, Math.round(this.maxVehicles * 0.02)));
    this.desiredBuses = corridorNear && this.maxVehicles > 0 ? Math.min(this.maxVehicles, baseDesired, MAX_BUSES) : 0;

    // 1. Recycle vehicles outside radius, off-corridor regular cars, or stale distant fleet on camera jumps.
    const outR = Math.max(this.radiusM + 45, SIM_DESPAWN_RADIUS_M);
    const outR2 = outR * outR;
    const jumpDropR2 = 390 * 390;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active) continue;
      const lane = this.lanes[v.laneIndex];
      const dx = v.east - cx;
      const dy = v.north - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > outR2 || (v.typeIndex !== 3 && (lane.isBus || (initialLike && d2 > jumpDropR2)))) {
        this.deactivateVehicle(v);
      } else {
        this.incLaneCount(v.laneIndex);
      }
    }

    // 2a. Corridor buses (3-6 articulated red/white buses whenever corridor within 900 m).
    this.maintainBuses(arrival);

    // 2b. Concentrate ~60% of vehicles within 350 m on first fill or camera jumps.
    // Steady-state top-up runs from step() on a fixed 0.35 s timer so population does not depend on call frequency.
    if (first || initialLike) {
      this.populateVehiclesAroundCamera(this.maxVehicles, arrival);
      this.spawnAccum = 0;
    }
    this.lastRecycleEast = cx;
    this.lastRecycleNorth = cy;

    // 3. Pedestrians on plaza field polygons and sidewalks outside asphalt, clustered within 300 m.
    if (first || jump > 25 || this.sidewalkPathsNearCount === 0) {
      this.rebuildPedestrianSourcesNear(cx, cy);
    }
    const pedKeepR2 = 276 * 276;
    for (let i = 0; i < this.pedestrians.length; i++) {
      const p = this.pedestrians[i];
      const dx = p.east - cx;
      const dy = p.north - cy;
      const offSidewalk = p.kind === 'path' && this.pedAreas.footpaths[p.pathIndex] && !this.pedAreas.footpaths[p.pathIndex].sidewalk;
      if (first || !p.active || dx * dx + dy * dy > pedKeepR2 || offSidewalk || (p.kind === 'path' && p.s1 <= p.s0)) {
        this.placePedestrianNear(p, cx, cy, arrival);
      }
    }
  }

  private topUpPedestriansNearCamera(): void {
    let nearCount = 0;
    const r2 = PEDESTRIAN_CLUSTER_RADIUS_M * PEDESTRIAN_CLUSTER_RADIUS_M;
    for (let i = 0; i < this.pedestrians.length; i++) {
      const p = this.pedestrians[i];
      if (!p.active) continue;
      const dx = p.east - this.camEast;
      const dy = p.north - this.camNorth;
      if (dx * dx + dy * dy <= r2) nearCount++;
    }
    if (nearCount >= Math.min(this.maxPedestrians, Math.round(MAX_PEDESTRIANS * 0.88))) return;
    if (this.sidewalkPathsNearCount === 0) this.rebuildPedestrianSourcesNear(this.camEast, this.camNorth);
    for (let i = 0; i < this.pedestrians.length && nearCount < this.maxPedestrians; i++) {
      const p = this.pedestrians[i];
      if (!p.active) continue;
      const dx = p.east - this.camEast;
      const dy = p.north - this.camNorth;
      if (dx * dx + dy * dy <= r2) continue;
      this.placePedestrianNear(p, this.camEast, this.camNorth, false);
      const nx = p.east - this.camEast;
      const ny = p.north - this.camNorth;
      if (nx * nx + ny * ny <= r2) nearCount++;
    }
  }

  /** Advance simulation by dt seconds. Deterministic; no-op when paused. */
  step(dtSeconds: number): void {
    if (!this.playing || !Number.isFinite(dtSeconds) || dtSeconds <= 0) return;
    const dt = Math.min(0.12, dtSeconds);
    this.time += dt;
    if (this.desiredBuses > 0 && this.busCount < this.desiredBuses) this.maintainBuses(false);
    if (this.camInitialized) {
      this.spawnAccum += dt;
      if (this.spawnAccum >= 0.35) {
        this.spawnAccum = 0;
        this.populateVehiclesAroundCamera(40, false);
      }
    }

    // 1. Build per-lane linked lists of active vehicles using stamp counters (O(active)).
    this.countStamp++;
    let activeLaneCount = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.active) continue;
      const li = v.laneIndex;
      if (this.laneCountStamp[li] !== this.countStamp) {
        this.laneCountStamp[li] = this.countStamp;
        this.laneCount[li] = 0;
        this.laneMinS[li] = Infinity;
        this.laneHead[li] = -1;
        this.activeLaneList[activeLaneCount++] = li;
      }
      this.laneCount[li]++;
      this.nextInLane[i] = this.laneHead[li];
      this.laneHead[li] = i;
      if (v.s < this.laneMinS[li]) this.laneMinS[li] = v.s;
    }

    // 2. Advance front-to-back on each lane (sorted by old s desc) -> provably no overlap.
    for (let g = 0; g < activeLaneCount; g++) {
      const li = this.activeLaneList[g];
      const lane = this.lanes[li];
      let count = 0;
      for (let slot = this.laneHead[li]; slot !== -1 && count < this.maxVehicles; slot = this.nextInLane[slot]) {
        this.laneScratch[count++] = slot;
      }
      // Insertion sort by old s descending (ties by slot id ascending -> deterministic).
      for (let k = 1; k < count; k++) {
        const item = this.laneScratch[k];
        const vs = this.vehicles[item].s;
        const vid = this.vehicles[item].id;
        let j = k - 1;
        while (j >= 0) {
          const other = this.laneScratch[j];
          const os = this.vehicles[other].s;
          const oid = this.vehicles[other].id;
          if (os > vs || (os === vs && oid < vid)) break;
          this.laneScratch[j + 1] = other;
          j--;
        }
        this.laneScratch[j + 1] = item;
      }

      let lastStayS = Infinity;
      let lastStayLen = 0;

      for (let k = 0; k < count; k++) {
        const v = this.vehicles[this.laneScratch[k]];
        if (!v.active) continue;
        const oldS = v.s;
        v.fade = Math.min(1, v.fade + dt * 1.15);

        const dv = v.cruiseSpeed - v.speed;
        const maxDelta = (dv >= 0 ? 4.2 : 11) * dt;
        v.speed += Math.max(-maxDelta, Math.min(maxDelta, dv));
        const stepDist = Math.max(0, v.speed) * dt;
        let newS = v.s + stepDist;
        let transferred = false;

        const outs = v.typeIndex === 3 ? lane.busNext : lane.next;
        if (outs.length === 0) {
          // Dead end (or end of bus corridor): smooth fade over final stretch, then recycle.
          let targetS = Math.min(newS, lane.length - DEAD_END_STOP_S_MARGIN);
          if (lastStayS < Infinity) {
            targetS = Math.min(targetS, lastStayS - pairMinCentreGap(v.length, lastStayLen));
          }
          targetS = Math.max(0, targetS);
          const fadeSpan = Math.min(DEAD_END_FADE_M, lane.length * 0.45);
          v.s = targetS;
          v.fade = Math.min(v.fade, Math.max(0, (lane.length - v.s) / Math.max(1, fadeSpan)));
          v.speed = dt > 0 ? Math.max(0, (v.s - oldS) / dt) : 0;
          if (v.fade < 0.04) {
            v.active = false;
            this.vehicleCount--;
            if (v.typeIndex === 3) this.busCount--;
            continue;
          }
          lastStayS = v.s;
          lastStayLen = v.length;
          if (v.s < this.laneMinS[li]) this.laneMinS[li] = v.s;
          this.placeVehicleTransform(v);
          continue;
        }

        if (newS >= lane.length - 1.5) {
          const pickIdx = outs.length > 1 && this.rand() < 0.3
            ? Math.floor(this.rand() * outs.length) % outs.length
            : 0;
          const target = this.lanes[outs[pickIdx]];
          if (target.length > 3 && this.laneMinS[target.index] >= JUNCTION_ENTRY_CLEAR_S) {
            // Verify directly against all vehicles currently on target lane (never reverse).
            let room = true;
            for (let u = 0; u < this.vehicles.length; u++) {
              const tu = this.vehicles[u];
              if (!tu.active || tu.laneIndex !== target.index) continue;
              // Los autobuses necesitan más espacio que el despeje mínimo (entrada en s <= 1.5).
              if (tu.s < Math.max(JUNCTION_ENTRY_CLEAR_S, pairMinCentreGap(v.length, tu.length) + 1.5)) {
                room = false;
                break;
              }
            }
            if (room) {
              const landingS = Math.max(0, Math.min(1.5, newS - lane.length));
              v.laneIndex = target.index;
              v.s = landingS;
              if (landingS < this.laneMinS[target.index]) this.laneMinS[target.index] = landingS;
              transferred = true;
            }
          }
          if (!transferred) newS = Math.min(newS, lane.length - 1.5);
        }

        if (transferred) {
          const totalMoved = lane.length - oldS + v.s;
          v.speed = dt > 0 ? Math.max(0.3, totalMoved / dt) : v.speed;
          this.placeVehicleTransform(v);
        } else {
          if (lastStayS < Infinity) {
            newS = Math.min(newS, lastStayS - pairMinCentreGap(v.length, lastStayLen));
          }
          newS = Math.max(0, newS);
          v.s = newS;
          v.speed = dt > 0 ? Math.max(0, (v.s - oldS) / dt) : 0;
          lastStayS = v.s;
          lastStayLen = v.length;
          if (v.s < this.laneMinS[li]) this.laneMinS[li] = v.s;
          this.placeVehicleTransform(v);
        }
      }
    }

    // 3. Pedestrians: gentle walking inside polygons and along footpaths with bobbing.
    for (let i = 0; i < this.pedestrians.length; i++) {
      const p = this.pedestrians[i];
      if (!p.active) continue;
      const stepLen = p.speed * dt;
      if (p.kind === 'poly') {
        const poly = this.pedAreas.polygons[p.areaIndex];
        if (!poly || poly.interior.length === 0) continue;
        if (poly.interior.length === 1) {
          // Single-point pocket polygon: gentle verified local stroll around anchor.
          const anchor = poly.interior[0];
          const a = p.phase + p.id;
          const nx = anchor[0] + Math.cos(a) * 0.9;
          const ny = anchor[1] + Math.sin(a * 0.7) * 0.9;
          if (pointInPolygonRings(nx, ny, poly.rings)) {
            const ox = p.east;
            const oy = p.north;
            p.east = nx;
            p.north = ny;
            if (Math.hypot(nx - ox, ny - oy) > 1e-5) p.headingRad = Math.atan2(nx - ox, ny - oy);
          }
          p.phase += stepLen * 0.9;
          p.bob = Math.sin(p.phase * 4.4) * 0.018;
          continue;
        }
        const t = poly.interior[p.targetIndex % poly.interior.length];
        const dx = t[0] - p.east;
        const dy = t[1] - p.north;
        const d = Math.hypot(dx, dy);
        if (d < 0.6) {
          p.targetIndex = poly.interior.length > 1
            ? (p.targetIndex + 1 + Math.floor(this.rand() * (poly.interior.length - 1))) % poly.interior.length
            : 0;
        } else {
          const ux = dx / d;
          const uy = dy / d;
          const nx = p.east + ux * Math.min(stepLen, d);
          const ny = p.north + uy * Math.min(stepLen, d);
          if (pointInPolygonRings(nx, ny, poly.rings)) {
            p.east = nx;
            p.north = ny;
            p.headingRad = Math.atan2(ux, uy);
          } else {
            p.targetIndex = (p.targetIndex + 1) % poly.interior.length;
          }
        }
      } else {
        const paths = this.pedAreas.footpaths;
        if (paths.length === 0) continue;
        const fp = paths[p.pathIndex % paths.length];
        if (p.s1 <= p.s0) continue;
        let ns = p.s + p.dir * stepLen;
        if (ns > p.s1) {
          ns = p.s1;
          p.dir = -1;
        } else if (ns < p.s0) {
          ns = p.s0;
          p.dir = 1;
        }
        p.s = ns;
        const prevX = p.east;
        const prevY = p.north;
        sampleFootpathAt(fp, ns, this.scratchFp);
        p.east = this.scratchFp.x;
        p.north = this.scratchFp.y;
        const mdx = p.east - prevX;
        const mdy = p.north - prevY;
        if (Math.hypot(mdx, mdy) > 1e-5) p.headingRad = Math.atan2(mdx, mdy);
      }
      p.phase += stepLen * 4.4;
      p.bob = Math.sin(p.phase) * 0.032;
    }
    if (this.camInitialized) this.topUpPedestriansNearCamera();
  }
}

// ---------------------------------------------------------------------------
// Original stylised low-poly geometry (plain typed arrays, zero `three` import)
// ---------------------------------------------------------------------------

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  colorItemSize: 3 | 4;
  triangles: number;
}

type V3 = [number, number, number];

class MeshBuilder {
  private pos: number[] = [];
  private norm: number[] = [];
  private col: number[] = [];
  triangles = 0;

  tri(a: V3, b: V3, c: V3, color: RGB, explicitNormal?: V3): void {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    if (explicitNormal) {
      nx = explicitNormal[0];
      ny = explicitNormal[1];
      nz = explicitNormal[2];
    } else {
      const ux = b[0] - a[0];
      const uy = b[1] - a[1];
      const uz = b[2] - a[2];
      const vx = c[0] - a[0];
      const vy = c[1] - a[1];
      const vz = c[2] - a[2];
      nx = uy * vz - uz * vy;
      ny = uz * vx - ux * vz;
      nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
    }
    this.pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    for (let i = 0; i < 3; i++) {
      this.norm.push(nx, ny, nz);
      this.col.push(color[0], color[1], color[2]);
    }
    this.triangles++;
  }

  /** Emit triangle with outward normal pointing away from interior reference point `ref`. */
  triOut(a: V3, b: V3, c: V3, color: RGB, ref: V3): void {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const fx = (a[0] + b[0] + c[0]) / 3 - ref[0];
    const fy = (a[1] + b[1] + c[1]) / 3 - ref[1];
    const fz = (a[2] + b[2] + c[2]) / 3 - ref[2];
    const l = Math.hypot(nx, ny, nz) || 1;
    if (nx * fx + ny * fy + nz * fz < 0) {
      this.tri(a, c, b, color, [-nx / l, -ny / l, -nz / l]);
    } else {
      this.tri(a, b, c, color, [nx / l, ny / l, nz / l]);
    }
  }

  quadOut(a: V3, b: V3, c: V3, d: V3, color: RGB, ref: V3): void {
    this.triOut(a, b, c, color, ref);
    this.triOut(a, c, d, color, ref);
  }

  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, color: RGB, skipBottom = false): void {
    const ref: V3 = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    this.quadOut([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], color, ref);
    this.quadOut([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], color, ref);
    this.quadOut([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], color, ref);
    if (!skipBottom) this.quadOut([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], color, ref);
    this.quadOut([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], color, ref);
    this.quadOut([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], color, ref);
  }

  /** Convex profile of [z, y] pairs extruded along X from x0 to x1. */
  extrudeX(profile: Array<[number, number]>, x0: number, x1: number, edgeColors: RGB[], capColor: RGB): void {
    const n = profile.length;
    let my = 0;
    let mz = 0;
    for (const p of profile) {
      mz += p[0];
      my += p[1];
    }
    const ref: V3 = [(x0 + x1) / 2, my / n, mz / n];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a0: V3 = [x0, profile[i][1], profile[i][0]];
      const a1: V3 = [x0, profile[j][1], profile[j][0]];
      const b1: V3 = [x1, profile[j][1], profile[j][0]];
      const b0: V3 = [x1, profile[i][1], profile[i][0]];
      this.quadOut(a0, a1, b1, b0, edgeColors[i] ?? capColor, ref);
    }
    // End caps: fan from vertex 0 (convex polygon).
    for (let i = 1; i < n - 1; i++) {
      this.triOut(
        [x0, profile[0][1], profile[0][0]],
        [x0, profile[i][1], profile[i][0]],
        [x0, profile[i + 1][1], profile[i + 1][0]],
        capColor,
        ref,
      );
      this.triOut(
        [x1, profile[0][1], profile[0][0]],
        [x1, profile[i][1], profile[i][0]],
        [x1, profile[i + 1][1], profile[i + 1][0]],
        capColor,
        ref,
      );
    }
  }

  /** Hexagonal wheel along X with outer cap (16 tris). xa = inner x, xb = outer x. */
  wheelHex(xa: number, xb: number, yc: number, zc: number, radius: number, color: RGB): void {
    const ref: V3 = [(xa + xb) / 2, yc, zc];
    const ring: V3[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      ring.push([xb, yc + Math.sin(a) * radius, zc + Math.cos(a) * radius]);
    }
    for (let i = 0; i < 6; i++) {
      const j = (i + 1) % 6;
      const a = ring[i];
      const b = ring[j];
      this.quadOut(
        [xa, a[1], a[2]],
        [xa, b[1], b[2]],
        [xb, b[1], b[2]],
        [xb, a[1], a[2]],
        color,
        ref,
      );
    }
    for (let i = 1; i < 5; i++) {
      this.triOut(ring[0], ring[i], ring[i + 1], color, ref);
    }
  }

  /** Hexagonal wheel disc on side plane x = xCap (4 tris), outward along sideSign. */
  wheelDisc(xCap: number, sideSign: number, yc: number, zc: number, radius: number, color: RGB): void {
    const ref: V3 = [xCap - sideSign * 0.5, yc, zc];
    const ring: V3[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      ring.push([xCap, yc + Math.sin(a) * radius, zc + Math.cos(a) * radius]);
    }
    for (let i = 1; i < 5; i++) this.triOut(ring[0], ring[i], ring[i + 1], color, ref);
  }

  /** Sloped front/rear quad spanning x in [x0, x1], y in [y0, y1], z interpolated za->zb. */
  slopedQuad(x0: number, x1: number, y0: number, y1: number, za: number, zb: number, color: RGB, front: boolean): void {
    const ref: V3 = [(x0 + x1) / 2, (y0 + y1) / 2, za + (front ? 0.4 : -0.4)];
    const a: V3 = [x0, y0, za];
    const b: V3 = [x1, y0, za];
    const c: V3 = [x1, y1, zb];
    const d: V3 = [x0, y1, zb];
    this.quadOut(a, b, c, d, color, ref);
  }

  build(): MeshData {
    return {
      positions: Float32Array.from(this.pos),
      normals: Float32Array.from(this.norm),
      colors: Float32Array.from(this.col),
      colorItemSize: 3,
      triangles: this.triangles,
    };
  }
}

function buildCarMesh(): MeshData {
  const m = new MeshBuilder();
  // Lower body hull (8-gon, 28 tris).
  m.extrudeX(
    [
      [-2.0, 0.32], [-2.15, 0.44], [-2.08, 0.82], [-1.52, 0.92],
      [1.68, 0.92], [2.1, 0.84], [2.15, 0.44], [2.0, 0.32],
    ],
    -0.9,
    0.9,
    [BUMPER_RGB, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, BUMPER_RGB, BUMPER_RGB],
    WHITE_PAINT,
  );
  // Cabin greenhouse: dark glass sides/windshield, painted roof (20 tris).
  m.extrudeX(
    [
      [-1.38, 0.9], [-0.72, 1.41], [-0.62, 1.46], [0.74, 1.46], [0.84, 1.41], [1.38, 0.9],
    ],
    -0.76,
    0.76,
    [GLASS_RGB, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, GLASS_RGB, WHITE_PAINT],
    GLASS_RGB,
  );
  // Headlights & taillights (8 tris).
  m.slopedQuad(0.48, 0.78, 0.56, 0.72, -2.147, -2.11, HEADLIGHT_RGB, true);
  m.slopedQuad(-0.78, -0.48, 0.56, 0.72, -2.147, -2.11, HEADLIGHT_RGB, true);
  m.slopedQuad(0.5, 0.8, 0.56, 0.72, 2.142, 2.105, TAILLIGHT_RGB, false);
  m.slopedQuad(-0.8, -0.5, 0.56, 0.72, 2.142, 2.105, TAILLIGHT_RGB, false);
  // 4 hex wheels (64 tris).
  m.wheelHex(0.76, 0.95, 0.31, -1.38, 0.31, TYRE_RGB);
  m.wheelHex(-0.95, -0.76, 0.31, -1.38, 0.31, TYRE_RGB);
  m.wheelHex(0.76, 0.95, 0.31, 1.38, 0.31, TYRE_RGB);
  m.wheelHex(-0.95, -0.76, 0.31, 1.38, 0.31, TYRE_RGB);
  return m.build();
}

function buildCombiMesh(): MeshData {
  const m = new MeshBuilder();
  // Classic Mexican white van silhouette (9-gon, 32 tris).
  m.extrudeX(
    [
      [-2.05, 0.34], [-2.32, 0.48], [-2.3, 1.08], [-2.02, 1.66], [-1.82, 1.98],
      [2.08, 2.02], [2.3, 1.86], [2.32, 0.48], [2.12, 0.34],
    ],
    -0.92,
    0.92,
    [BUMPER_RGB, WHITE_PAINT, GLASS_RGB, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, BUMPER_RGB, BUMPER_RGB],
    WHITE_PAINT,
  );
  // Side window bands on both sides (8 tris).
  for (const sx of [0.928, -0.928]) {
    const ref: V3 = [0, 1.4, 0];
    m.quadOut([sx, 1.12, -1.88], [sx, 1.12, -0.25], [sx, 1.68, -0.25], [sx, 1.68, -1.88], GLASS_RGB, ref);
    m.quadOut([sx, 1.12, -0.1], [sx, 1.12, 1.98], [sx, 1.68, 1.98], [sx, 1.68, -0.1], GLASS_RGB, ref);
  }
  // Headlights & tall van taillights (8 tris).
  m.slopedQuad(0.52, 0.82, 0.58, 0.78, -2.327, -2.312, HEADLIGHT_RGB, true);
  m.slopedQuad(-0.82, -0.52, 0.58, 0.78, -2.327, -2.312, HEADLIGHT_RGB, true);
  m.slopedQuad(0.7, 0.86, 0.62, 1.15, 2.322, 2.31, TAILLIGHT_RGB, false);
  m.slopedQuad(-0.86, -0.7, 0.62, 1.15, 2.322, 2.31, TAILLIGHT_RGB, false);
  // 4 hex wheels (64 tris).
  m.wheelHex(0.78, 0.98, 0.33, -1.45, 0.33, TYRE_RGB);
  m.wheelHex(-0.98, -0.78, 0.33, -1.45, 0.33, TYRE_RGB);
  m.wheelHex(0.78, 0.98, 0.33, 1.48, 0.33, TYRE_RGB);
  m.wheelHex(-0.98, -0.78, 0.33, 1.48, 0.33, TYRE_RGB);
  return m.build();
}

function buildTaxiMesh(): MeshData {
  const m = new MeshBuilder();
  m.extrudeX(
    [
      [-1.92, 0.32], [-2.05, 0.44], [-1.98, 0.82], [-1.45, 0.92],
      [1.6, 0.92], [2.0, 0.84], [2.05, 0.44], [1.92, 0.32],
    ],
    -0.88,
    0.88,
    [BUMPER_RGB, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, BUMPER_RGB, BUMPER_RGB],
    WHITE_PAINT,
  );
  m.extrudeX(
    [
      [-1.3, 0.9], [-0.68, 1.39], [-0.58, 1.44], [0.7, 1.44], [0.8, 1.39], [1.3, 0.9],
    ],
    -0.74,
    0.74,
    [GLASS_RGB, WHITE_PAINT, WHITE_PAINT, WHITE_PAINT, GLASS_RGB, WHITE_PAINT],
    GLASS_RGB,
  );
  // Roof taxi sign (12 tris).
  m.box(-0.32, 1.43, -0.12, 0.32, 1.63, 0.14, TAXI_SIGN_RGB);
  m.slopedQuad(0.46, 0.75, 0.56, 0.72, -2.045, -2.012, HEADLIGHT_RGB, true);
  m.slopedQuad(-0.75, -0.46, 0.56, 0.72, -2.045, -2.012, HEADLIGHT_RGB, true);
  m.slopedQuad(0.48, 0.76, 0.56, 0.72, 2.043, 2.01, TAILLIGHT_RGB, false);
  m.slopedQuad(-0.76, -0.48, 0.56, 0.72, 2.043, 2.01, TAILLIGHT_RGB, false);
  m.wheelHex(0.75, 0.94, 0.3, -1.3, 0.3, TYRE_RGB);
  m.wheelHex(-0.94, -0.75, 0.3, -1.3, 0.3, TYRE_RGB);
  m.wheelHex(0.75, 0.94, 0.3, 1.3, 0.3, TYRE_RGB);
  m.wheelHex(-0.94, -0.75, 0.3, 1.3, 0.3, TYRE_RGB);
  return m.build();
}

/** Articulated Tuzobús bus: red/white livery, front + accordion bellows + rear (only on bus corridors). */
function buildBusMesh(): MeshData {
  const m = new MeshBuilder();
  // Front cabin (7-gon, 24 tris).
  m.extrudeX(
    [
      [-6.35, 0.34], [-6.62, 0.5], [-6.6, 2.05], [-6.42, 2.88], [-6.2, 3.04], [-0.55, 3.04], [-0.55, 0.34],
    ],
    -1.24,
    1.24,
    [BUMPER_RGB, BUS_RED, GLASS_RGB, BUS_WHITE, BUS_WHITE, BUS_RED, BUMPER_RGB],
    BUS_RED,
  );
  // Rear cabin (7-gon, 24 tris).
  m.extrudeX(
    [
      [0.55, 0.34], [6.35, 0.34], [6.62, 0.5], [6.6, 2.05], [6.42, 2.88], [6.2, 3.04], [0.55, 3.04],
    ],
    -1.24,
    1.24,
    [BUMPER_RGB, BUMPER_RGB, BUS_RED, GLASS_RGB, BUS_WHITE, BUS_WHITE, BUS_RED],
    BUS_RED,
  );
  // Accordion bellows (12 tris).
  m.box(-1.1, 0.4, -0.55, 1.1, 2.86, 0.55, BUS_BELLOWS);

  // Side window bands on front and rear cabins (16 tris total).
  for (const sx of [1.248, -1.248]) {
    const ref: V3 = [0, 2.0, 0];
    m.quadOut([sx, 1.5, -6.12], [sx, 1.5, -3.4], [sx, 2.55, -3.4], [sx, 2.55, -6.12], GLASS_RGB, ref);
    m.quadOut([sx, 1.5, -3.25], [sx, 1.5, -0.75], [sx, 2.55, -0.75], [sx, 2.55, -3.25], GLASS_RGB, ref);
    m.quadOut([sx, 1.5, 0.75], [sx, 1.5, 3.1], [sx, 2.55, 3.1], [sx, 2.55, 0.75], GLASS_RGB, ref);
    m.quadOut([sx, 1.5, 3.25], [sx, 1.5, 6.05], [sx, 2.55, 6.05], [sx, 2.55, 3.25], GLASS_RGB, ref);
  }

  // Headlights & taillights (8 tris).
  m.slopedQuad(0.62, 1.02, 0.72, 0.96, -6.627, -6.602, HEADLIGHT_RGB, true);
  m.slopedQuad(-1.02, -0.62, 0.72, 0.96, -6.627, -6.602, HEADLIGHT_RGB, true);
  m.slopedQuad(0.82, 1.08, 0.85, 1.55, 6.617, 6.602, TAILLIGHT_RGB, false);
  m.slopedQuad(-1.08, -0.82, 0.85, 1.55, 6.617, 6.602, TAILLIGHT_RGB, false);

  // 6 axle wheel discs (24 tris).
  for (const wz of [-4.85, -0.95, 4.85]) {
    m.wheelDisc(1.255, 1, 0.46, wz, 0.45, TYRE_RGB);
    m.wheelDisc(-1.255, -1, 0.46, wz, 0.45, TYRE_RGB);
  }
  return m.build();
}

export function buildVehicleMeshData(type: VehicleType): MeshData {
  switch (type) {
    case 'car':
      return buildCarMesh();
    case 'combi':
      return buildCombiMesh();
    case 'taxi':
      return buildTaxiMesh();
    case 'bus':
      return buildBusMesh();
  }
}

/** Tiny pedestrian body: torso in white (tinted by clothing instanceColor) + dark trousers. */
export function buildPedestrianBodyMeshData(): MeshData {
  const m = new MeshBuilder();
  m.box(-0.21, 0.56, -0.13, 0.21, 1.24, 0.13, WHITE_PAINT, true); // 10 tris
  m.box(-0.19, 0.0, -0.1, -0.03, 0.58, 0.1, PANTS_RGB, false); // 12 tris
  m.box(0.03, 0.0, -0.1, 0.19, 0.58, 0.1, PANTS_RGB, false); // 12 tris
  return m.build();
}

/** Tiny pedestrian head (tinted by skin-tone instanceColor); positioned above body. */
export function buildPedestrianHeadMeshData(): MeshData {
  const m = new MeshBuilder();
  m.box(-0.12, 1.26, -0.12, 0.12, 1.52, 0.12, WHITE_PAINT, false); // 12 tris
  return m.build();
}

export const SHADOW_ALPHA_CENTER = 0.34;

/** Soft radial contact shadow disc on XZ plane with RGBA vertex alpha (transparent rim). */
export function buildContactShadowMeshData(): MeshData {
  const segments = 16;
  const pos: number[] = [];
  const norm: number[] = [];
  const col: number[] = [];
  const shade = 0.05;

  const pushV = (x: number, y: number, z: number, alpha: number) => {
    pos.push(x, y, z);
    norm.push(0, 1, 0);
    col.push(shade, shade * 0.85, shade * 0.75, alpha);
  };
  const pt = (r: number, i: number): [number, number] => {
    const a = (i / segments) * Math.PI * 2;
    return [Math.cos(a) * r, Math.sin(a) * r];
  };

  for (let s = 0; s < segments; s++) {
    const next = (s + 1) % segments;
    const [c0x, c0z] = pt(0.46, s);
    const [c1x, c1z] = pt(0.46, next);
    const [o0x, o0z] = pt(1.0, s);
    const [o1x, o1z] = pt(1.0, next);
    // Centre fan (+Y normal with CCW winding in XZ -> reverse order).
    pushV(0, 0, 0, SHADOW_ALPHA_CENTER);
    pushV(c1x, 0, c1z, SHADOW_ALPHA_CENTER * 0.62);
    pushV(c0x, 0, c0z, SHADOW_ALPHA_CENTER * 0.62);
    // Outer ring quads.
    pushV(c0x, 0, c0z, SHADOW_ALPHA_CENTER * 0.62);
    pushV(c1x, 0, c1z, SHADOW_ALPHA_CENTER * 0.62);
    pushV(o1x, 0, o1z, 0);
    pushV(c0x, 0, c0z, SHADOW_ALPHA_CENTER * 0.62);
    pushV(o1x, 0, o1z, 0);
    pushV(o0x, 0, o0z, 0);
  }

  return {
    positions: Float32Array.from(pos),
    normals: Float32Array.from(norm),
    colors: Float32Array.from(col),
    colorItemSize: 4,
    triangles: segments * 3,
  };
}

/**
 * Compose instance matrix directly into preallocated Float32Array (no Matrix4 allocations).
 * Scene local model convention: position (east, up, -north), Ry(rotY) around +Y, scale (sx, sy, sz).
 */
export function writeInstanceMatrix(
  target: Float32Array,
  offset: number,
  east: number,
  up: number,
  north: number,
  rotY: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  target[offset] = c * sx;
  target[offset + 1] = 0;
  target[offset + 2] = -s * sx;
  target[offset + 3] = 0;
  target[offset + 4] = 0;
  target[offset + 5] = sy;
  target[offset + 6] = 0;
  target[offset + 7] = 0;
  target[offset + 8] = s * sz;
  target[offset + 9] = 0;
  target[offset + 10] = c * sz;
  target[offset + 11] = 0;
  target[offset + 12] = east;
  target[offset + 13] = up;
  target[offset + 14] = -north;
  target[offset + 15] = 1;
}
