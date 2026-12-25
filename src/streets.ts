import type {
  ExpressionSpecification,
  GeoJSONSource,
  LayerSpecification,
  Map as MaplibreMap,
} from 'maplibre-gl';
import { PILOT_CENTER } from './data';

export const STREETS_DETAIL_ZOOM = 15.5;
export const CROSSWALK_SOURCE = 'atlas-crosswalks';
export const CROSSWALK_LAYER_ID = 'roads-crosswalks';
export const ATLAS_LIFE_EVENT = 'atlas-life';

export const STREET_COLORS = {
  asphalt: '#99958f', // Uno solo: con un gris por clase, la punta de cada calle se veía encima de la avenida.
  sidewalk: '#d9d2c6',
  sidewalkHierarchy: '#f1ebdf',
  kerb: '#a69c8c',
  pedestrianPaving: '#dcc6a3',
  pedestrianKerb: '#b7a58a',
  path: '#b2a38c',
  busLane: '#b8523a',
  busKerb: '#cfc4b2',
  laneDash: '#f2ece0',
  medianYellow: '#d6ae45',
  avenueGold: '#c48d24',
  secondaryPeach: '#e8ad87',
  localWhite: '#ffffff',
  crosswalk: '#f6f3ec',
} as const;

export const CROSSWALK_COLOR = STREET_COLORS.crosswalk;

const EARTH_RADIUS_M = 6378137;
const DEG2RAD = Math.PI / 180;
export const PX_PER_MERC_M_Z0 = 512 / (2 * Math.PI * EARTH_RADIUS_M);

/** CSS pixels per real ground metre at zoom z (exact match with fill-extrusion-height scale). */
export function groundPxPerMeter(zoom: number, latitudeDeg: number = PILOT_CENTER[1]): number {
  const cosLat = Math.cos((latitudeDeg * Math.PI) / 180);
  return (PX_PER_MERC_M_Z0 * 2 ** zoom) / cosLat;
}

/** Real carriageway asphalt widths in metres by OSM highway class. */
export const ASPHALT_WIDTH_M: Record<string, number> = {
  motorway: 13,
  trunk: 11.5,
  primary: 10.5,
  motorway_link: 7,
  trunk_link: 7,
  primary_link: 7,
  secondary: 8.5,
  tertiary: 7.5,
  secondary_link: 6.5,
  tertiary_link: 6.5,
  residential: 6.2,
  unclassified: 6.5,
  living_street: 5.5,
  service: 4.5,
  road: 6.2,
  busway: 7.4,
  pedestrian: 5.5,
};

const MAJOR_ASPHALT_TABLE: Record<string, number> = {
  motorway: 13,
  trunk: 11.5,
  primary: 10.5,
  motorway_link: 7,
  trunk_link: 7,
  primary_link: 7,
};

const MAJOR_CASING_TABLE: Record<string, number> = {
  motorway: 17.8,
  trunk: 16.3,
  primary: 15.3,
  motorway_link: 9,
  trunk_link: 9,
  primary_link: 9.5,
};

const SECONDARY_ASPHALT_TABLE: Record<string, number> = {
  secondary: 8.5,
  tertiary: 7.5,
  secondary_link: 6.5,
  tertiary_link: 6.5,
};

const SECONDARY_CASING_TABLE: Record<string, number> = {
  secondary: 12.5,
  tertiary: 11.5,
  secondary_link: 9.5,
  tertiary_link: 9.5,
};

const LOCAL_ASPHALT_TABLE: Record<string, number> = {
  residential: 6.2,
  unclassified: 6.5,
  living_street: 5.5,
  service: 4.5,
  road: 6.2,
};

const LOCAL_CASING_TABLE: Record<string, number> = {
  residential: 9.2,
  unclassified: 9.5,
  living_street: 8.2,
  service: 6.5,
  road: 9.2,
};

const PATH_WIDTH_TABLE: Record<string, number> = {
  track: 2.2,
  steps: 1.2,
  footway: 1.5,
  path: 1.5,
  cycleway: 2,
  bridleway: 2,
  corridor: 1.6,
};

export function classMetersExpr(defaultM: number, table: Record<string, number>): ExpressionSpecification {
  const byVal = new Map<number, string[]>();
  for (const [cls, m] of Object.entries(table)) {
    const list = byVal.get(m) ?? [];
    list.push(cls);
    byVal.set(m, list);
  }
  const expr: unknown[] = ['match', ['get', 'class']];
  for (const [m, classes] of byVal) {
    expr.push(classes.length === 1 ? classes[0] : classes, m);
  }
  expr.push(defaultM);
  return expr as ExpressionSpecification;
}

/**
 * Line width in CSS px for real ground metres using exact exponential base 2 interpolation:
 * W_px(z) = metres * groundPxPerMeter(z), doubling exactly every zoom level.
 */
export function meterWidthExpr(
  widthM: number | ExpressionSpecification,
  z0 = 12,
  z1 = 21,
): ExpressionSpecification {
  const k0 = groundPxPerMeter(z0);
  const k1 = groundPxPerMeter(z1);
  if (typeof widthM === 'number') {
    return [
      'interpolate',
      ['exponential', 2],
      ['zoom'],
      z0,
      widthM * k0,
      z1,
      widthM * k1,
    ] as unknown as ExpressionSpecification;
  }
  return [
    'interpolate',
    ['exponential', 2],
    ['zoom'],
    z0,
    ['*', widthM, k0],
    z1,
    ['*', widthM, k1],
  ] as unknown as ExpressionSpecification;
}

/** Hueco medido entre fachadas (`w`, solo teselas z16); sin él, ancho por clase. */
const measuredOr = (fallback: number | ExpressionSpecification): ExpressionSpecification =>
  ['coalesce', ['get', 'w'], fallback] as unknown as ExpressionSpecification;

export const majorAsphaltMExpr = measuredOr(classMetersExpr(10.5, MAJOR_ASPHALT_TABLE));
export const majorCasingMExpr = classMetersExpr(15.3, MAJOR_CASING_TABLE);
export const secondaryAsphaltMExpr = measuredOr(classMetersExpr(8.5, SECONDARY_ASPHALT_TABLE));
export const secondaryCasingMExpr = classMetersExpr(11.5, SECONDARY_CASING_TABLE);
export const localAsphaltMExpr = measuredOr(classMetersExpr(6.2, LOCAL_ASPHALT_TABLE));
export const localCasingMExpr = classMetersExpr(9.2, LOCAL_CASING_TABLE);
export const pathWidthMExpr = classMetersExpr(1.5, PATH_WIDTH_TABLE);

const MAJOR_SECONDARY_CASING_TABLE: Record<string, number> = {
  ...MAJOR_CASING_TABLE,
  ...SECONDARY_CASING_TABLE,
};

const addTable = (table: Record<string, number>, delta: number): Record<string, number> =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [k, Number((v + delta).toFixed(3))]));

export const majorSecondaryCasingMExpr = classMetersExpr(12.5, MAJOR_SECONDARY_CASING_TABLE);
export const majorSecondaryKerbMExpr = classMetersExpr(13.3, addTable(MAJOR_SECONDARY_CASING_TABLE, 0.8));
export const localKerbMExpr = classMetersExpr(10, addTable(LOCAL_CASING_TABLE, 0.8));

export const BUS_LANE_WIDTH_M = 7.4;
export const busLaneMExpr = ['min', BUS_LANE_WIDTH_M, measuredOr(BUS_LANE_WIDTH_M)] as unknown as ExpressionSpecification;
export const BUS_CASING_WIDTH_M = 9;
export const PEDESTRIAN_WIDTH_M = 3;
export const PEDESTRIAN_KERB_WIDTH_M = 3.6;

export const majorWidthMeters = meterWidthExpr(majorAsphaltMExpr);
export const secondaryWidthMeters = meterWidthExpr(secondaryAsphaltMExpr);
export const localWidthMeters = meterWidthExpr(localAsphaltMExpr);

/** Name-based Tuzobús filter (matches 'Tuzobús Ruta troncal' and accent-less variants). */
const nameLowerExpr = ['downcase', ['coalesce', ['get', 'name'], '']] as unknown as ExpressionSpecification;

export const busCorridorFilterExpr: ExpressionSpecification = [
  'any',
  ['in', 'tuzobús', nameLowerExpr],
  ['in', 'tuzobus', nameLowerExpr],
  ['==', ['get', 'class'], 'busway'],
] as unknown as ExpressionSpecification;

export const notBusCorridorExpr = ['!', busCorridorFilterExpr] as unknown as ExpressionSpecification;

/** Median tint only when explicit tile attributes prove a two-way multi-lane avenue. */
export const twoWayAvenueFilterExpr = [
  'all',
  ['==', ['get', 'oneway'], 'no'],
  ['>=', ['to-number', ['coalesce', ['get', 'lanes'], 0], 0], 2],
  ['in', ['get', 'class'], ['literal', ['primary', 'secondary', 'trunk']]],
  notBusCorridorExpr,
] as unknown as ExpressionSpecification;

export function defaultLifeEnabled(prefersReducedMotion: boolean): boolean {
  return !prefersReducedMotion;
}

export function createAtlasLifeEvent(enabled: boolean): CustomEvent<boolean> {
  return new CustomEvent<boolean>(ATLAS_LIFE_EVENT, { detail: Boolean(enabled) });
}

// ---------------------------------------------------------------------------
// Crosswalks: real junction geometry of major roads, in local ground metres.
// ---------------------------------------------------------------------------

export const CROSSWALK_ROAD_CLASSES = ['primary', 'secondary', 'trunk'] as const;

const STRIPE_COUNT = 4;
const STRIPE_THICKNESS_M = 0.5;
const STRIPE_GAP_M = 0.42;
const STRIPE_PITCH_M = STRIPE_THICKNESS_M + STRIPE_GAP_M; // 0.92 m
const BAND_LENGTH_M = (STRIPE_COUNT - 1) * STRIPE_PITCH_M + STRIPE_THICKNESS_M; // 3.26 m
const KERB_CLEARANCE_M = 1.2;
const SIDEWALK_KERB_MARGIN_M = 0.7;
const MIN_ANGLE_SIN = 0.5; // 30 degrees
const CORRIDOR_ON_LINE_M = 2.5;
const JUNCTION_DEDUPE_M = 18;

export interface CrosswalkRoadInput {
  id?: string | number;
  className: string;
  name?: string;
  coordinates: number[][];
  /** Ancho de asfalto medido entre fachadas, si es menor al de la clase. */
  widthM?: number;
}

export interface CrosswalkComputeOptions {
  origin?: [number, number];
  maxDistanceM?: number;
  maxJunctions?: number;
}

interface CrosswalkPolygonFeature {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
}

export interface CrosswalkFeatureCollection {
  type: 'FeatureCollection';
  features: CrosswalkPolygonFeature[];
}

interface Segment2D {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dx: number;
  dy: number;
  len: number;
}

interface PreparedRoad {
  className: string;
  name: string;
  widthM: number;
  segments: Segment2D[];
  corridorSegments: Segment2D[];
}

interface JunctionCandidate {
  x: number;
  y: number;
  ux: number;
  uy: number;
  vx: number;
  vy: number;
  roadA: PreparedRoad;
  roadB: PreparedRoad;
  perpSin: number;
  dist: number;
}

export function localMetersFromLngLat(lng: number, lat: number, origin: [number, number]): [number, number] {
  const x = (lng - origin[0]) * DEG2RAD * EARTH_RADIUS_M * Math.cos(origin[1] * DEG2RAD);
  const y = (lat - origin[1]) * DEG2RAD * EARTH_RADIUS_M;
  return [x, y];
}

export function lngLatFromLocalMeters(x: number, y: number, origin: [number, number]): [number, number] {
  const lng = origin[0] + x / (DEG2RAD * EARTH_RADIUS_M * Math.cos(origin[1] * DEG2RAD));
  const lat = origin[1] + y / (DEG2RAD * EARTH_RADIUS_M);
  return [Number(lng.toFixed(7)), Number(lat.toFixed(7))];
}

function cross(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

function makeSegments(points: Array<[number, number]>): Segment2D[] {
  const out: Segment2D[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len >= 1.5) out.push({ ax, ay, bx, by, dx, dy, len });
  }
  return out;
}

function pointSegmentDistanceM(px: number, py: number, s: Segment2D): number {
  const l2 = s.dx * s.dx + s.dy * s.dy;
  let t = ((px - s.ax) * s.dx + (py - s.ay) * s.dy) / l2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (s.ax + t * s.dx), py - (s.ay + t * s.dy));
}

function distanceToSegmentsM(px: number, py: number, segments: Segment2D[]): number {
  let best = Infinity;
  for (const s of segments) {
    const d = pointSegmentDistanceM(px, py, s);
    if (d < best) best = d;
  }
  return best;
}

function segmentIntersection(a: Segment2D, b: Segment2D): { x: number; y: number } | null {
  const denom = cross(a.dx, a.dy, b.dx, b.dy);
  if (Math.abs(denom) < 1e-9) return null;
  const qx = b.ax - a.ax;
  const qy = b.ay - a.ay;
  const t = cross(qx, qy, b.dx, b.dy) / denom;
  const u = cross(qx, qy, a.dx, a.dy) / denom;
  if (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6) return null;
  const tc = Math.min(1, Math.max(0, t));
  return { x: a.ax + tc * a.dx, y: a.ay + tc * a.dy };
}

function crosswalkAsphaltWidthM(className: string): number {
  return ASPHALT_WIDTH_M[className] ?? 9;
}

function buildCrosswalkPolygonsAt(
  cx: number,
  cy: number,
  ux: number,
  uy: number,
  widthM: number,
  origin: [number, number],
): number[][][][] {
  const nx = -uy;
  const ny = ux;
  const spanHalf = Math.max(3, widthM - 2 * SIDEWALK_KERB_MARGIN_M) / 2;
  const polys: number[][][][] = [];
  for (let k = 0; k < STRIPE_COUNT; k++) {
    const along = (k - (STRIPE_COUNT - 1) / 2) * STRIPE_PITCH_M;
    const bx = cx + ux * along;
    const by = cy + uy * along;
    const hx = ux * (STRIPE_THICKNESS_M / 2);
    const hy = uy * (STRIPE_THICKNESS_M / 2);
    const lx = nx * spanHalf;
    const ly = ny * spanHalf;
    const corners: Array<[number, number]> = [
      [bx - hx - lx, by - hy - ly],
      [bx + hx - lx, by + hy - ly],
      [bx + hx + lx, by + hy + ly],
      [bx - hx + lx, by - hy + ly],
    ];
    const ring = corners.map(([px, py]) => lngLatFromLocalMeters(px, py, origin));
    ring.push([ring[0][0], ring[0][1]]);
    polys.push([ring]);
  }
  return polys;
}

function buildApproachCrosswalks(
  j: JunctionCandidate,
  origin: [number, number],
): number[][][][] {
  const out: number[][][][] = [];
  const uAx = j.ux;
  const uAy = j.uy;
  const uBx = j.vx;
  const uBy = j.vy;

  // Crosswalks across road A (placed along A beyond road B's carriageway edge).
  const offsetA = j.roadB.widthM / 2 + KERB_CLEARANCE_M + BAND_LENGTH_M / 2;
  for (const side of [1, -1]) {
    const cx = j.x + uAx * side * offsetA;
    const cy = j.y + uAy * side * offsetA;
    if (distanceToSegmentsM(cx, cy, j.roadA.corridorSegments) <= CORRIDOR_ON_LINE_M) {
      out.push(...buildCrosswalkPolygonsAt(cx, cy, uAx, uAy, j.roadA.widthM, origin));
    }
  }

  // Crosswalks across road B (placed along B beyond road A's carriageway edge).
  const offsetB = j.roadA.widthM / 2 + KERB_CLEARANCE_M + BAND_LENGTH_M / 2;
  for (const side of [1, -1]) {
    const cx = j.x + uBx * side * offsetB;
    const cy = j.y + uBy * side * offsetB;
    if (distanceToSegmentsM(cx, cy, j.roadB.corridorSegments) <= CORRIDOR_ON_LINE_M) {
      out.push(...buildCrosswalkPolygonsAt(cx, cy, uBx, uBy, j.roadB.widthM, origin));
    }
  }

  return out;
}

export function emptyCrosswalkCollection(): CrosswalkFeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

/**
 * Computes zebra crossings strictly from real intersections of major road polylines
 * (including shared OSM way endpoints), never extrapolating segments or inventing streets.
 * Returns one MultiPolygon feature per deduplicated junction near `origin`.
 */
export function computeCrosswalks(
  roads: CrosswalkRoadInput[],
  options: CrosswalkComputeOptions = {},
): CrosswalkFeatureCollection {
  const firstCoord = roads.find((r) => r.coordinates?.length)?.coordinates[0];
  const origin = options.origin ?? [firstCoord?.[0] ?? PILOT_CENTER[0], firstCoord?.[1] ?? PILOT_CENTER[1]];
  const maxDistanceM = options.maxDistanceM ?? 850;
  const maxJunctions = options.maxJunctions ?? 16;

  const localRoads: PreparedRoad[] = [];
  const classSet = new Set<string>(CROSSWALK_ROAD_CLASSES);
  const maxBound = maxDistanceM + 80;

  for (const r of roads) {
    if (!classSet.has(r.className)) continue;
    if (!Array.isArray(r.coordinates) || r.coordinates.length < 2) continue;
    const pts: Array<[number, number]> = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of r.coordinates) {
      if (!Array.isArray(c) || c.length < 2 || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
      const [x, y] = localMetersFromLngLat(c[0], c[1], origin);
      pts.push([x, y]);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (pts.length < 2) continue;
    // Spatial prefilter: skip polylines whose bbox is entirely outside the camera neighbourhood.
    if (minX > maxBound || maxX < -maxBound || minY > maxBound || maxY < -maxBound) continue;
    const segments = makeSegments(pts);
    if (segments.length === 0) continue;
    localRoads.push({
      className: r.className,
      name: typeof r.name === 'string' ? r.name.trim() : '',
      widthM: r.widthM ?? crosswalkAsphaltWidthM(r.className),
      segments,
      corridorSegments: [],
    });
  }

  for (let i = 0; i < localRoads.length; i++) {
    const r = localRoads[i];
    if (r.name.length === 0) {
      r.corridorSegments = r.segments;
      continue;
    }
    const merged: Segment2D[] = [];
    for (const other of localRoads) {
      if (other.name === r.name) merged.push(...other.segments);
    }
    r.corridorSegments = merged;
  }

  const candidates: JunctionCandidate[] = [];
  for (let i = 0; i < localRoads.length; i++) {
    const a = localRoads[i];
    for (let j = i + 1; j < localRoads.length; j++) {
      const b = localRoads[j];
      // Same physical street split into consecutive OSM ways is not a cross junction.
      if (a.name !== '' && a.name === b.name) continue;
      for (const sa of a.segments) {
        for (const sb of b.segments) {
          const sinAngle = Math.abs(cross(sa.dx / sa.len, sa.dy / sa.len, sb.dx / sb.len, sb.dy / sb.len));
          if (sinAngle < MIN_ANGLE_SIN) continue;
          const hit = segmentIntersection(sa, sb);
          if (!hit) continue;
          const dist = Math.hypot(hit.x, hit.y);
          if (dist > maxDistanceM) continue;
          candidates.push({
            x: hit.x,
            y: hit.y,
            ux: sa.dx / sa.len,
            uy: sa.dy / sa.len,
            vx: sb.dx / sb.len,
            vy: sb.dy / sb.len,
            roadA: a,
            roadB: b,
            perpSin: sinAngle,
            dist,
          });
        }
      }
    }
  }

  candidates.sort((p, q) => q.perpSin - p.perpSin || p.dist - q.dist);
  const kept: JunctionCandidate[] = [];
  for (const c of candidates) {
    const tooClose = kept.some((k) => Math.hypot(k.x - c.x, k.y - c.y) < JUNCTION_DEDUPE_M);
    if (!tooClose) kept.push(c);
  }

  kept.sort((p, q) => p.dist - q.dist);
  const features: CrosswalkPolygonFeature[] = [];
  for (const j of kept) {
    if (features.length >= maxJunctions) break;
    const polygons = buildApproachCrosswalks(j, origin);
    if (polygons.length === 0) continue;
    const label = [j.roadA.name, j.roadB.name].filter(Boolean).join(' / ');
    features.push({
      type: 'Feature',
      properties: label ? { kind: 'crosswalk', streets: label } : { kind: 'crosswalk' },
      geometry: { type: 'MultiPolygon', coordinates: polygons },
    });
  }

  return { type: 'FeatureCollection', features };
}

export function crosswalkLayerDefinition(): LayerSpecification {
  return {
    id: CROSSWALK_LAYER_ID,
    type: 'fill',
    source: CROSSWALK_SOURCE,
    minzoom: STREETS_DETAIL_ZOOM,
    paint: {
      'fill-color': CROSSWALK_COLOR,
      'fill-opacity': ['interpolate', ['linear'], ['zoom'], STREETS_DETAIL_ZOOM, 0, 16.4, 0.94],
    },
  } as LayerSpecification;
}

const ROAD_LINE_LAYER_IDS = [
  'roads-kerb',
  'roads-casing',
  'roads-local-kerb',
  'roads-local-casing',
  'roads-major',
  'roads-secondary',
  'roads-local',
  'roads-pedestrian-kerb',
  'roads-pedestrian',
  'roads-bus-casing',
  'roads-bus-corridor',
  'roads-centerline-major',
  'roads-median-two-way',
  'roads-path',
];

const CROSSWALK_ANCHORS = [
  'buildings-3d',
  'parks-label',
  'roads-label-major',
  'landmarks-halo',
  'landmarks-label',
];

const handles = new WeakMap<MaplibreMap, CrosswalkHandle>();

export interface CrosswalkHandle {
  update: () => void;
  destroy: () => void;
}

export interface CrosswalkInstallOptions {
  citySourceId?: string;
}

function pickAnchorId(map: MaplibreMap): string | undefined {
  for (const id of CROSSWALK_ANCHORS) {
    if (id !== CROSSWALK_LAYER_ID && map.getLayer(id)) return id;
  }
  return undefined;
}

/**
 * Installs real-junction zebra crosswalks on the map (idempotent per map instance).
 * Recomputes from loaded vector road geometry near the camera on move/zoom/style changes.
 */
export function installCrosswalks(map: MaplibreMap, options: CrosswalkInstallOptions = {}): CrosswalkHandle {
  const existing = handles.get(map);
  if (existing) return existing;

  const citySourceId = options.citySourceId ?? 'city';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let movingLayer = false;
  let lastSig = '';

  const ensureOrder = () => {
    if (movingLayer || !map.getLayer(CROSSWALK_LAYER_ID)) return;
    try {
      const ids = map.getStyle().layers.map((l) => l.id);
      const myIdx = ids.indexOf(CROSSWALK_LAYER_ID);
      const anchorId = pickAnchorId(map);
      const anchorIdx = anchorId ? ids.indexOf(anchorId) : ids.length;
      let maxRoadIdx = -1;
      for (const rid of ROAD_LINE_LAYER_IDS) {
        const idx = ids.indexOf(rid);
        if (idx > maxRoadIdx) maxRoadIdx = idx;
      }
      const belowAnchorOk = anchorIdx === -1 || myIdx < anchorIdx;
      const aboveRoadsOk = maxRoadIdx === -1 || myIdx > maxRoadIdx;
      const anchorBelowRoads = anchorIdx > maxRoadIdx;
      if ((!belowAnchorOk || !aboveRoadsOk) && (!anchorId || anchorBelowRoads || maxRoadIdx === -1)) {
        movingLayer = true;
        try {
          map.moveLayer(CROSSWALK_LAYER_ID, anchorId);
        } finally {
          setTimeout(() => {
            movingLayer = false;
          }, 0);
        }
      }
    } catch {
      // Style mid-transition: retry on next styledata.
    }
  };

  const ensureMounted = (): void => {
    type GeoJSONData = Parameters<GeoJSONSource['setData']>[0];
    try {
      if (!map.getSource(CROSSWALK_SOURCE)) {
        map.addSource(CROSSWALK_SOURCE, {
          type: 'geojson',
          data: emptyCrosswalkCollection() as unknown as GeoJSONData,
        });
      }
    } catch {
      return;
    }
    try {
      if (!map.getLayer(CROSSWALK_LAYER_ID)) {
        map.addLayer(crosswalkLayerDefinition(), pickAnchorId(map));
      }
      ensureOrder();
    } catch {
      // Ignore transient style swaps; next event retries.
    }
  };

  const setSourceData = (fc: CrosswalkFeatureCollection, sig: string) => {
    const src = map.getSource(CROSSWALK_SOURCE) as GeoJSONSource | undefined;
    if (!src || sig === lastSig) return;
    lastSig = sig;
    type GeoJSONData = Parameters<GeoJSONSource['setData']>[0];
    try {
      src.setData(fc as unknown as GeoJSONData);
    } catch {
      lastSig = '';
    }
  };

  const update = () => {
    if (destroyed) return;
    ensureMounted();
    try {
      if (!map.getSource(citySourceId) || map.getZoom() < STREETS_DETAIL_ZOOM - 0.35) {
        setSourceData(emptyCrosswalkCollection(), '');
        return;
      }
      const center = map.getCenter();
      const origin: [number, number] = [center.lng, center.lat];
      const renderedOrSource = map.querySourceFeatures(citySourceId, { sourceLayer: 'roads' });
      const seen = new Set<string>();
      const roads: CrosswalkRoadInput[] = [];
      for (const f of renderedOrSource) {
        const cls = String(f.properties?.class ?? '');
        if (!(CROSSWALK_ROAD_CLASSES as readonly string[]).includes(cls)) continue;
        const geom = f.geometry;
        if (!geom) continue;
        const lines: number[][][] =
          geom.type === 'LineString'
            ? [geom.coordinates]
            : geom.type === 'MultiLineString'
              ? geom.coordinates
              : [];
        for (const coords of lines) {
          if (!coords || coords.length < 2) continue;
          const a = coords[0];
          const b = coords[coords.length - 1];
          const key = `${cls}|${coords.length}|${a[0].toFixed(5)},${a[1].toFixed(5)}|${b[0].toFixed(5)},${b[1].toFixed(5)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          roads.push({
            className: cls,
            name: typeof f.properties?.name === 'string' ? f.properties.name : '',
            coordinates: coords,
            widthM: typeof f.properties?.w === 'number' ? f.properties.w : undefined,
          });
        }
      }
      const fc = computeCrosswalks(roads, { origin, maxDistanceM: 850, maxJunctions: 16 });
      const sig = JSON.stringify(fc.features.map((ft) => ft.geometry.coordinates));
      setSourceData(fc, sig);
    } catch {
      // Map or source tearing down; keep last valid data.
    }
  };

  const schedule = (delay = 100) => {
    if (destroyed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      update();
    }, delay);
  };

  const onMoveEnd = () => schedule(90);
  // En idle ya cargaron las teselas: con la misma cámara el resultado sería idéntico.
  let idleKey = '';
  const onIdle = () => {
    const c = map.getCenter();
    const key = [c.lng.toFixed(4), c.lat.toFixed(4), map.getZoom().toFixed(1)].join();
    if (key === idleKey) return;
    idleKey = key;
    update();
  };
  const onStyleData = () => schedule(120);
  const onLoad = () => schedule(0);

  ensureMounted();
  map.on('load', onLoad);
  map.on('moveend', onMoveEnd);
  map.on('zoomend', onMoveEnd);
  map.on('idle', onIdle);
  map.on('styledata', onStyleData);
  schedule(0);

  const handle: CrosswalkHandle = {
    update,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (timer !== null) clearTimeout(timer);
      map.off('load', onLoad);
      map.off('moveend', onMoveEnd);
      map.off('zoomend', onMoveEnd);
      map.off('idle', onIdle);
      map.off('styledata', onStyleData);
      handles.delete(map);
    },
  };
  handles.set(map, handle);
  return handle;
}
