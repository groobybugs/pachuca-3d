import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GROUND_ASPHALT_IMAGE,
  GROUND_LAYER_IDS,
  GROUND_PAVING_IMAGE,
  GROUND_RUBBER_IMAGE,
  GROUND_SOURCE,
  GROUND_SOURCE_ATTRIBUTION,
  GROUND_STALL_MINZOOM,
  GROUND_TEXTURE_PIXEL_RATIO,
  ensureGroundLayerOrder,
  groundLayerDefinitions,
  installGround,
} from '../src/ground';
import { cityLayerDefinitions } from '../src/style';
import type { LayerSpecification } from 'maplibre-gl';

// Node APIs are accessed at runtime with local typing (tsconfig only includes vite/client).
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as {
  gzipSync: (b: Uint8Array, opts?: { level?: number }) => Uint8Array;
  gunzipSync: (b: Uint8Array) => Uint8Array;
};
type NodeRequire = ((id: string) => unknown) & { resolve: (id: string) => string };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as { createRequire: (url: string) => NodeRequire };
const mlRequire = moduleMod.createRequire(moduleMod.createRequire(import.meta.url).resolve('maplibre-gl/package.json'));
const pmtilesMod = (await import('pmtiles')) as {
  PMTiles: new (source: { getKey(): string; getBytes(off: number, len: number): Promise<{ data: ArrayBuffer }> }, cache?: unknown, decompress?: unknown) => {
    getZxy(z: number, x: number, y: number): Promise<{ data: Uint8Array } | undefined>;
  };
};
const vtMod = mlRequire('@mapbox/vector-tile') as {
  VectorTile: new (pbf: unknown) => {
    layers: Record<string, { length: number; feature: (i: number) => { toGeoJSON: (x: number, y: number, z: number) => GeoJSONFeature } }>;
  };
};
const PbfMod = (mlRequire('pbf') as { default: new (buf: Uint8Array) => unknown }).default;
const styleSpec = mlRequire('@maplibre/maplibre-gl-style-spec') as {
  createExpression: (expr: unknown, spec?: Record<string, unknown>) => { result: string };
};

interface GeoJSONFeature {
  type: string;
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: unknown };
}
interface SuelosCollection {
  type: string;
  attribution?: string;
  license?: string;
  metadata?: {
    timestamp_osm_base?: string;
    counts?: Record<string, number>;
    representative?: Record<string, string>;
  };
  features: GeoJSONFeature[];
}

const leerBytes = (p: string | URL): Uint8Array => fs.readFileSync(p);
const leerTexto = (p: string | URL): string => new TextDecoder().decode(fs.readFileSync(p));
const suelosUrl = new URL('../pipeline/data/suelos.geojson', import.meta.url);
const suelos = JSON.parse(leerTexto(suelosUrl)) as SuelosCollection;
const osm = JSON.parse(leerTexto(new URL('../pipeline/source/osm_lugares.json', import.meta.url))) as {
  osm3s?: { timestamp_osm_base?: string };
  elements: Array<{ type: string; id: number; geometry?: Array<{ lon: number; lat: number }>; tags?: Record<string, string> }>;
};

const BBOX = [-98.795, 20.05, -98.71, 20.155] as const;
const DATA_BBOX = (() => {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const e of osm.elements) {
    for (const pt of e.geometry ?? []) {
      if (pt.lon < minLon) minLon = pt.lon;
      if (pt.lon > maxLon) maxLon = pt.lon;
      if (pt.lat < minLat) minLat = pt.lat;
      if (pt.lat > maxLat) maxLat = pt.lat;
    }
  }
  return Number.isFinite(minLon) ? ([minLon, minLat, maxLon, maxLat] as const) : BBOX;
})();
const LAT0 = 20.1175;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110540;
const POLY_KINDS = ['parking', 'square', 'playground', 'water', 'pool', 'track'] as const;

function toLocal(lon: number, lat: number): [number, number] {
  return [(lon - (-98.7525)) * KX, (lat - LAT0) * KY];
}

function decimals(v: number): number {
  const s = String(v);
  if (!s.includes('.')) return 0;
  const frac = s.split('.')[1].replace(/0+$/, '');
  return frac.length;
}

function ringClosed(ring: number[][]): boolean {
  return ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(lon: number, lat: number, rings: number[][][]): boolean {
  if (!pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(ax: number, ay: number, bx: number, by: number, px: number, py: number): boolean {
  return (
    px >= Math.min(ax, bx) - 1e-7 && px <= Math.max(ax, bx) + 1e-7 &&
    py >= Math.min(ay, by) - 1e-7 && py <= Math.max(ay, by) + 1e-7
  );
}

function segmentsIntersectMeters(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): boolean {
  const o1 = orient(a[0], a[1], b[0], b[1], c[0], c[1]);
  const o2 = orient(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient(c[0], c[1], d[0], d[1], a[0], a[1]);
  const o4 = orient(c[0], c[1], d[0], d[1], b[0], b[1]);
  if (o1 * o2 < 0 && o3 * o4 < 0) return true;
  if (Math.abs(o1) <= 1e-7 && onSegment(a[0], a[1], b[0], b[1], c[0], c[1])) return true;
  if (Math.abs(o2) <= 1e-7 && onSegment(a[0], a[1], b[0], b[1], d[0], d[1])) return true;
  if (Math.abs(o3) <= 1e-7 && onSegment(c[0], c[1], d[0], d[1], a[0], a[1])) return true;
  if (Math.abs(o4) <= 1e-7 && onSegment(c[0], c[1], d[0], d[1], b[0], b[1])) return true;
  return false;
}

function ringLocal(ring: number[][]): Array<[number, number]> {
  return ring.map(([lon, lat]) => toLocal(lon, lat));
}

function segTouchesRing(a: [number, number], b: [number, number], ringLocalCoords: Array<[number, number]>): boolean {
  for (let i = 0; i < ringLocalCoords.length - 1; i++) {
    if (segmentsIntersectMeters(a, b, ringLocalCoords[i], ringLocalCoords[i + 1])) return true;
  }
  return false;
}

function distPointToRingMeters(p: [number, number], ringLocalCoords: Array<[number, number]>): number {
  let best = Infinity;
  for (let i = 0; i < ringLocalCoords.length - 1; i++) {
    const [ax, ay] = ringLocalCoords[i];
    const [bx, by] = ringLocalCoords[i + 1];
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best, Math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy)));
  }
  return best;
}

function ringAreaM2(localRing: Array<[number, number]>): number {
  let a = 0;
  for (let i = 0; i < localRing.length - 1; i++) {
    a += localRing[i][0] * localRing[i + 1][1] - localRing[i + 1][0] * localRing[i][1];
  }
  return Math.abs(a) / 2;
}

function polyAreaM2(rings: number[][][]): number {
  const ext = ringAreaM2(ringLocal(rings[0]));
  let holes = 0;
  for (let i = 1; i < rings.length; i++) holes += ringAreaM2(ringLocal(rings[i]));
  return ext - holes;
}

/** Simple polygon exterior: non-adjacent edges never intersect (in local meters). */
function ringIsSimple(localRing: Array<[number, number]>): boolean {
  const n = localRing.length - 1;
  for (let i = 0; i < n; i++) {
    const a = localRing[i], b = localRing[i + 1];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = localRing[j], d = localRing[j + 1];
      if (segmentsIntersectMeters(a, b, c, d)) return false;
    }
  }
  return true;
}

type Pt = [number, number];
function cross(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function convexHull(points: Pt[]): Pt[] {
  const pts = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (pts.length <= 2) return pts;
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

/** Unit vector of the longest edge of the minimum-area oriented bounding box (local meters). */
function longestOBBEdgeVector(localRing: Array<[number, number]>): Pt {
  const hull = convexHull(localRing);
  let bestArea = Infinity;
  let bestU: Pt = [1, 0];
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const len = Math.hypot(ex, ey);
    if (len < 1e-6) continue;
    const ux = ex / len, uy = ey / len;
    const vx = -uy, vy = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [x, y] of hull) {
      const pu = x * ux + y * uy;
      const pv = x * vx + y * vy;
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    const su = maxU - minU, sv = maxV - minV;
    const area = su * sv;
    if (area < bestArea - 1e-6) {
      bestArea = area;
      if (su >= sv) {
        bestU = [ux, uy];
      } else {
        bestU = [vx, vy];
      }
    }
  }
  return bestU;
}

interface BuildingEntry { bbox: [number, number, number, number]; rings: number[][][] }
const CELL = 0.002;
const buildingGrid = new Map<string, BuildingEntry[]>();
const cellKey = (x: number, y: number) => `${x},${y}`;
function addBuilding(b: BuildingEntry): void {
  for (let gx = Math.floor(b.bbox[0] / CELL); gx <= Math.floor(b.bbox[2] / CELL); gx++) {
    for (let gy = Math.floor(b.bbox[1] / CELL); gy <= Math.floor(b.bbox[3] / CELL); gy++) {
      const k = cellKey(gx, gy);
      const arr = buildingGrid.get(k);
      if (arr) arr.push(b);
      else buildingGrid.set(k, [b]);
    }
  }
}
const buildingLocalCache = new WeakMap<BuildingEntry, Array<Array<[number, number]>>>();
function buildingLocalRings(b: BuildingEntry): Array<Array<[number, number]>> {
  const cached = buildingLocalCache.get(b);
  if (cached) return cached;
  const r = b.rings.map((ring) => ringLocal(ring));
  buildingLocalCache.set(b, r);
  return r;
}

let tilesLoaded = false;
async function loadCityBuildings(): Promise<void> {
  if (tilesLoaded) return;
  const raw = leerBytes(new URL('../public/data/city.pmtiles', import.meta.url));
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const source = {
    getKey: () => 'city.pmtiles-ground-test',
    getBytes: async (off: number, len: number) => ({ data: data.slice(off, off + len) }),
  };
  const decompress = async (buf: ArrayBuffer) => {
    const gz = zlib.gunzipSync(new Uint8Array(buf));
    return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer;
  };
  const archive = new pmtilesMod.PMTiles(source, undefined, decompress);
  const z = 16;
  const n = 2 ** z;
  const tx = (lon: number) => Math.floor(((lon + 180) / 360) * n);
  const ty = (lat: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n);
  };
  for (let x = tx(DATA_BBOX[0]); x <= tx(DATA_BBOX[2]); x++) {
    for (let y = ty(DATA_BBOX[3]); y <= ty(DATA_BBOX[1]); y++) {
      const tile = await archive.getZxy(z, x, y);
      if (!tile) continue;
      const vt = new vtMod.VectorTile(new PbfMod(tile.data));
      const buildings = vt.layers['buildings'];
      if (!buildings) continue;
      for (let fi = 0; fi < buildings.length; fi++) {
        const gj = buildings.feature(fi).toGeoJSON(x, y, z);
        const geom = gj.geometry;
        let polygons: number[][][][] = [];
        if (geom.type === 'Polygon') polygons = [geom.coordinates as number[][][]];
        else if (geom.type === 'MultiPolygon') polygons = geom.coordinates as number[][][][];
        for (const rings of polygons) {
          const first = rings[0];
          if (!first || first.length < 4) continue;
          let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
          for (const [lon, lat] of first) {
            if (lon < minx) minx = lon; if (lon > maxx) maxx = lon;
            if (lat < miny) miny = lat; if (lat > maxy) maxy = lat;
          }
          addBuilding({ bbox: [minx, miny, maxx, maxy], rings });
        }
      }
    }
  }
  tilesLoaded = true;
}

beforeAll(async () => {
  await loadCityBuildings();
}, 60000);

afterAll(() => {
  buildingGrid.clear();
});

const polygonFeatures = suelos.features.filter((f) => f.geometry.type === 'Polygon');
const parkingFeatures = polygonFeatures.filter((f) => f.properties.kind === 'parking');
const parkingByOsmId = new Map<number, number[][][]>(
  parkingFeatures.map((f) => [Number(f.properties.osm_id), f.geometry.coordinates as number[][][]]),
);

describe('suelos.geojson · datos reales OSM y geometría válida', () => {
  it('FeatureCollection válido con atribución ODbL, timestamp OSM y tamaño bajo 150 KB gzip', () => {
    expect(suelos.type).toBe('FeatureCollection');
    expect(suelos.license).toBe('ODbL-1.0');
    expect(suelos.attribution).toContain('OpenStreetMap');
    expect(suelos.attribution).toContain('ODbL');
    expect(suelos.metadata?.timestamp_osm_base).toBe('2026-12-25T02:54:49Z');
    expect(suelos.metadata?.timestamp_osm_base).toBe(osm.osm3s?.timestamp_osm_base);
    expect(String(suelos.metadata?.representative?.stall)).toContain('representativ');
    const gz = zlib.gzipSync(leerBytes(suelosUrl), { level: 9 });
    expect(gz.byteLength).toBeLessThan(150 * 1000);
  });

  it('conteos por kind coinciden con metadata.counts y con ways cerrados reales de osm_lugares.json', () => {
    const counts = suelos.metadata?.counts ?? {};
    const actual: Record<string, number> = {};
    for (const f of suelos.features) {
      const k = String(f.properties.kind);
      actual[k] = (actual[k] ?? 0) + (f.geometry.type === 'MultiLineString' ? (f.geometry.coordinates as unknown[]).length : 1);
    }
    for (const k of [...POLY_KINDS, 'stall', 'track_lane']) {
      expect(actual[k], k).toBeGreaterThan(0);
      expect(counts[k]).toBe(actual[k]);
    }
    for (const k of Object.keys(actual)) {
      expect([...POLY_KINDS, 'stall', 'track_lane']).toContain(k);
    }

    // Exact source cross-check against closed OSM ways in the input Overpass extract.
    const closedWays = osm.elements.filter((e) => {
      if (e.type !== 'way' || !e.geometry || e.geometry.length < 4) return false;
      const g = e.geometry;
      return g[0].lon === g[g.length - 1].lon && g[0].lat === g[g.length - 1].lat;
    });
    const expectedFromOsm = {
      water: closedWays.filter((e) => e.tags?.natural === 'water' && e.tags?.leisure !== 'swimming_pool' && e.tags?.amenity !== 'swimming_pool').length,
      pool: closedWays.filter((e) => e.tags?.leisure === 'swimming_pool' || e.tags?.amenity === 'swimming_pool').length,
      square: closedWays.filter((e) => e.tags?.place === 'square').length,
      playground: closedWays.filter((e) => e.tags?.leisure === 'playground').length,
      parking: closedWays.filter((e) => e.tags?.amenity === 'parking' && e.tags?.parking !== 'underground').length,
      track: closedWays.filter((e) => {
        if (e.tags?.leisure !== 'track') return false;
        const parts = String(e.tags?.sport ?? '').split(';').map((s) => s.trim()).filter(Boolean);
        return parts.length === 0 || parts.includes('running') || parts.includes('athletics');
      }).length,
    };
    for (const k of POLY_KINDS) {
      expect(actual[k]).toBe(expectedFromOsm[k]);
    }

    // Unique osm_id on polygon features.
    const ids = new Set<number>();
    for (const f of polygonFeatures) {
      const id = Number(f.properties.osm_id);
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }
  });

  it('todos los polígonos son válidos, simples, cerrados, en BBOX y con máximo 6 decimales', () => {
    for (const f of polygonFeatures) {
      expect(POLY_KINDS).toContain(f.properties.kind as (typeof POLY_KINDS)[number]);
      const rings = f.geometry.coordinates as number[][][];
      expect(rings.length).toBeGreaterThanOrEqual(1);
      const extLoc = ringLocal(rings[0]);
      expect(ringClosed(rings[0])).toBe(true);
      for (const ring of rings) {
        expect(ringClosed(ring)).toBe(true);
        for (const [lon, lat] of ring) {
          expect(Number.isFinite(lon) && Number.isFinite(lat)).toBe(true);
          expect(lon).toBeGreaterThanOrEqual(DATA_BBOX[0] - 0.001);
          expect(lon).toBeLessThanOrEqual(DATA_BBOX[2] + 0.001);
          expect(lat).toBeGreaterThanOrEqual(DATA_BBOX[1] - 0.001);
          expect(lat).toBeLessThanOrEqual(DATA_BBOX[3] + 0.001);
          expect(lon).toBeGreaterThan(-119);
          expect(lon).toBeLessThan(-86);
          expect(lat).toBeGreaterThan(14);
          expect(lat).toBeLessThan(33);
          expect(decimals(lon)).toBeLessThanOrEqual(6);
          expect(decimals(lat)).toBeLessThanOrEqual(6);
        }
      }
      expect(ringAreaM2(extLoc)).toBeGreaterThan(0.5);
      expect(polyAreaM2(rings)).toBeGreaterThan(0.5);
      expect(ringIsSimple(extLoc)).toBe(true);
    }
  });
});

/** Cada estacionamiento guarda sus cajones en un MultiLineString; las pruebas revisan segmento por segmento. */
const stallSegments = () =>
  suelos.features
    .filter((f) => f.properties.kind === 'stall')
    .flatMap((f) => (f.geometry.coordinates as number[][][]).map((coordinates) => ({ ...f, geometry: { type: 'LineString', coordinates } })));

describe('stalls · líneas representativas 2.5x5 m dentro de estacionamientos y fuera de edificios', () => {
  it('máximo 12000 segmentos kind=stall LineString, dentro de lotes >300 m2 y alineados a arista más larga', () => {
    const stalls = stallSegments();
    expect(stalls.length).toBeGreaterThan(0);
    expect(stalls.length).toBeLessThanOrEqual(12000);
    const lotsWithStalls = new Set<number>();
    const cachedLots = new Map<number, { ringsLoc: Array<Array<[number, number]>>; longVec: Pt; area: number }>();

    for (const s of stalls) {
      expect(s.geometry.type).toBe('LineString');
      const coords = s.geometry.coordinates as number[][];
      expect(coords).toHaveLength(2);
      for (const [lon, lat] of coords) {
        expect(decimals(lon)).toBeLessThanOrEqual(6);
        expect(decimals(lat)).toBeLessThanOrEqual(6);
      }
      const lotId = Number(s.properties.osm_id);
      const rings = parkingByOsmId.get(lotId);
      expect(rings, `lote OSM ${lotId} debe existir como parking`).toBeTruthy();
      if (!rings) continue;
      lotsWithStalls.add(lotId);

      let lotCache = cachedLots.get(lotId);
      if (!lotCache) {
        lotCache = {
          ringsLoc: rings.map((r) => ringLocal(r)),
          longVec: longestOBBEdgeVector(ringLocal(rings[0])),
          area: polyAreaM2(rings),
        };
        cachedLots.set(lotId, lotCache);
      }
      expect(lotCache.area).toBeGreaterThan(299);

      // Strictly inside lot polygon: both endpoints inside, away from boundary, and segment never touches any ring edge.
      const a = toLocal(coords[0][0], coords[0][1]);
      const b = toLocal(coords[1][0], coords[1][1]);
      for (const [idx, pt] of [a, b].entries()) {
        expect(pointInPolygonRings(coords[idx][0], coords[idx][1], rings)).toBe(true);
        for (const rl of lotCache.ringsLoc) {
          expect(distPointToRingMeters(pt, rl)).toBeGreaterThan(0.05);
        }
      }
      for (const rl of lotCache.ringsLoc) {
        expect(segTouchesRing(a, b, rl)).toBe(false);
      }

      // Length ~5 m (6-decimal lon/lat quantization is ~0.11 m per axis).
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      expect(len).toBeGreaterThan(4.6);
      expect(len).toBeLessThan(5.4);

      // Aligned parallel to lot's longest edge.
      const lv = lotCache.longVec;
      const cosA = Math.abs(((b[0] - a[0]) * lv[0] + (b[1] - a[1]) * lv[1]) / (len * Math.hypot(lv[0], lv[1])));
      const angleDeg = (Math.acos(Math.min(1, cosA)) * 180) / Math.PI;
      expect(angleDeg).toBeLessThan(5);
    }
    expect(lotsWithStalls.size).toBeGreaterThan(20);
  });

  it('ningún stall toca ni cruza huellas de edificios de city.pmtiles', () => {
    expect(buildingGrid.size).toBeGreaterThan(100);
    const stalls = stallSegments();
    let checkedBuildings = 0;
    for (const s of stalls) {
      const coords = s.geometry.coordinates as number[][];
      const [lon1, lat1] = coords[0];
      const [lon2, lat2] = coords[1];
      const minx = Math.min(lon1, lon2) - 0.00003, maxx = Math.max(lon1, lon2) + 0.00003;
      const miny = Math.min(lat1, lat2) - 0.00003, maxy = Math.max(lat1, lat2) + 0.00003;
      const candidates = new Set<BuildingEntry>();
      for (let gx = Math.floor(minx / CELL); gx <= Math.floor(maxx / CELL); gx++) {
        for (let gy = Math.floor(miny / CELL); gy <= Math.floor(maxy / CELL); gy++) {
          for (const b of buildingGrid.get(cellKey(gx, gy)) ?? []) candidates.add(b);
        }
      }
      const a = toLocal(lon1, lat1), bPt = toLocal(lon2, lat2);
      const midLon = (lon1 + lon2) / 2, midLat = (lat1 + lat2) / 2;
      for (const b of candidates) {
        if (maxx < b.bbox[0] || minx > b.bbox[2] || maxy < b.bbox[1] || miny > b.bbox[3]) continue;
        checkedBuildings++;
        const lr = buildingLocalRings(b);
        for (const ringLoc of lr) {
          expect(segTouchesRing(a, bPt, ringLoc)).toBe(false);
        }
        expect(pointInPolygonRings(midLon, midLat, b.rings)).toBe(false);
      }
    }
    expect(checkedBuildings).toBeGreaterThan(1000);
  });

  it('líneas de carril track_lane son LineString dentro de polígonos track y tienen separación documentada', () => {
    const lanes = suelos.features.filter((f) => f.properties.kind === 'track_lane');
    expect(lanes.length).toBeGreaterThan(0);
    expect(String(suelos.metadata?.representative?.track)).toContain('representativ');
    for (const l of lanes) {
      expect(l.geometry.type).toBe('LineString');
      const coords = l.geometry.coordinates as number[][];
      expect(coords.length).toBeGreaterThanOrEqual(2);
      const fullInside = (() => {
        for (const f of polygonFeatures) {
          if (f.properties.kind !== 'track') continue;
          const rings = f.geometry.coordinates as number[][][];
          let ok = true;
          for (let i = 0; i < coords.length; i++) {
            if (!pointInPolygonRings(coords[i][0], coords[i][1], rings)) { ok = false; break; }
            if (i + 1 < coords.length) {
              const a = toLocal(coords[i][0], coords[i][1]);
              const b = toLocal(coords[i + 1][0], coords[i + 1][1]);
              for (const ring of rings) {
                if (segTouchesRing(a, b, ringLocal(ring))) { ok = false; break; }
              }
            }
            if (!ok) break;
          }
          if (ok) return true;
        }
        return false;
      })();
      expect(fullInside).toBe(true);
    }
  });
});

function hexLuminance(hex: string): number {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('src/ground.ts · capas, colores, orden y texturas', () => {
  it('define 12 capas para parking, square, water, pool, playground y track con estilos solicitados', () => {
    const layers = groundLayerDefinitions();
    expect(layers.map((l) => l.id)).toEqual([...GROUND_LAYER_IDS]);
    const byId = new Map(layers.map((l) => [l.id, l as LayerSpecification]));

    for (const layer of layers) {
      expect('source' in layer && layer.source).toBe(GROUND_SOURCE);
      expect(GROUND_SOURCE).toBe('superficies');
      expect('source-layer' in layer && layer['source-layer']).toBe('suelos');
      if ('filter' in layer && layer.filter) {
        expect(styleSpec.createExpression(layer.filter as unknown, { type: 'boolean' }).result).toBe('success');
      }
      if (layer.type === 'fill' && layer.paint) {
        if (layer.paint['fill-color']) {
          expect(styleSpec.createExpression(layer.paint['fill-color'], { type: 'color' }).result).toBe('success');
        }
        if (layer.paint['fill-opacity'] !== undefined) {
          expect(styleSpec.createExpression(layer.paint['fill-opacity'], { type: 'number' }).result).toBe('success');
        }
      }
      if (layer.type === 'line' && layer.paint) {
        expect(styleSpec.createExpression(layer.paint['line-color'] as unknown, { type: 'color' }).result).toBe('success');
        expect(styleSpec.createExpression(layer.paint['line-width'] as unknown, { type: 'number' }).result).toBe('success');
      }
    }

    // Parking asphalt + stall lines from zoom 17.
    expect(byId.get('ground-parking-fill')?.type).toBe('fill');
    const parkingPattern = byId.get('ground-parking-pattern');
    expect(parkingPattern?.type).toBe('fill');
    if (parkingPattern?.type === 'fill') {
      expect(parkingPattern.paint?.['fill-pattern']).toBe(GROUND_ASPHALT_IMAGE);
    }
    const stallsLayer = byId.get('ground-stall-lines');
    expect(stallsLayer?.type).toBe('line');
    expect(stallsLayer?.minzoom).toBe(17);
    expect(GROUND_STALL_MINZOOM).toBe(17);
    if (stallsLayer && 'filter' in stallsLayer) {
      expect(JSON.stringify(stallsLayer.filter)).toContain('stall');
    }

    // Squares warm stone paving pattern.
    const squarePattern = byId.get('ground-square-pattern');
    expect(squarePattern?.type).toBe('fill');
    if (squarePattern?.type === 'fill') {
      expect(squarePattern.paint?.['fill-pattern']).toBe(GROUND_PAVING_IMAGE);
    }

    // Water natural blue-green + lighter edge.
    const waterLayer = byId.get('ground-water-fill');
    const waterEdge = byId.get('ground-water-edge');
    expect(waterLayer?.type).toBe('fill');
    expect(waterEdge?.type).toBe('line');
    if (waterLayer?.type === 'fill' && waterEdge?.type === 'line') {
      const wc = String(waterLayer.paint?.['fill-color']);
      const ec = String(waterEdge.paint?.['line-color']);
      const wn = parseInt(wc.slice(1), 16);
      const r = (wn >> 16) & 255, g = (wn >> 8) & 255, b = wn & 255;
      expect(g).toBeGreaterThan(r);
      expect(b).toBeGreaterThan(r);
      expect(hexLuminance(ec)).toBeGreaterThan(hexLuminance(wc));
    }

    // Pools turquoise, playgrounds soft rubber terracotta with dots pattern, tracks brick red with lanes.
    const poolLayer = byId.get('ground-pool-fill');
    expect(poolLayer?.type).toBe('fill');
    if (poolLayer?.type === 'fill') {
      const pc = String(poolLayer.paint?.['fill-color']);
      const pn = parseInt(pc.slice(1), 16);
      expect((pn >> 16) & 255).toBeLessThan(100);
      expect((pn >> 8) & 255).toBeGreaterThan(170);
      expect(pn & 255).toBeGreaterThan(170);
    }
    const playgroundPattern = byId.get('ground-playground-pattern');
    expect(playgroundPattern?.type).toBe('fill');
    if (playgroundPattern?.type === 'fill') {
      expect(playgroundPattern.paint?.['fill-pattern']).toBe(GROUND_RUBBER_IMAGE);
    }
    expect(byId.get('ground-track-fill')?.type).toBe('fill');
    const trackLanesLayer = byId.get('ground-track-lane-lines');
    expect(trackLanesLayer?.type).toBe('line');
    if (trackLanesLayer && 'filter' in trackLanesLayer) {
      expect(JSON.stringify(trackLanesLayer.filter)).toContain('track_lane');
    }
  });

  it('archivos de textura ground_*.png existen y miden 256x256 PNG', () => {
    const names = ['ground_asphalt.png', 'ground_paving.png', 'ground_rubber.png'];
    const seen = new Set<string>();
    for (const name of names) {
      const bytes = leerBytes(new URL(`../pipeline/textures/${name}`, import.meta.url));
      expect(bytes.length).toBeGreaterThan(1000);
      const sig = [137, 80, 78, 71, 13, 10, 26, 10];
      for (let i = 0; i < 8; i++) expect(bytes[i]).toBe(sig[i]);
      const view = new DataView(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      expect(view.getUint32(16)).toBe(256);
      expect(view.getUint32(20)).toBe(256);
      seen.add(Array.from(bytes).join(','));
    }
    expect(seen.size).toBe(3);
    expect(GROUND_TEXTURE_PIXEL_RATIO).toBeGreaterThanOrEqual(1);
  });

  it('ensureGroundLayerOrder coloca capas sobre parks y bajo todas las roads y buildings-3d en estilo real', () => {
    const baseOrder = cityLayerDefinitions().map((l) => l.id);
    expect(baseOrder.indexOf('parks-outline')).toBeLessThan(baseOrder.indexOf('roads-path'));

    const sources: Record<string, unknown> = { [GROUND_SOURCE]: { type: 'geojson' } };
    let orderArr: string[] = [...baseOrder, ...[...GROUND_LAYER_IDS].reverse()];
    const mockMap = {
      getSource: (id: string) => sources[id],
      getLayer: (id: string) => (orderArr.includes(id) ? { id } : undefined),
      getStyle: () => ({ layers: orderArr.map((id) => ({ id })) }),
      moveLayer: (id: string, before?: string) => {
        const arr = orderArr.filter((x) => x !== id);
        const idx = before ? arr.indexOf(before) : -1;
        if (idx >= 0) arr.splice(idx, 0, id);
        else arr.push(id);
        orderArr = arr;
      },
    };
    ensureGroundLayerOrder(mockMap as unknown as Parameters<typeof ensureGroundLayerOrder>[0]);

    const parksIdx = orderArr.indexOf('parks-outline');
    const firstRoadIdx = Math.min(
      ...orderArr.map((id, i) => (id.startsWith('roads-') && !id.endsWith('label-major') && !id.endsWith('label-local') ? i : Infinity)),
    );
    const buildingsIdx = orderArr.indexOf('buildings-3d');
    expect(firstRoadIdx).toBeLessThan(buildingsIdx);
    for (const id of GROUND_LAYER_IDS) {
      const idx = orderArr.indexOf(id);
      expect(idx).toBeGreaterThan(parksIdx);
      expect(idx).toBeLessThan(firstRoadIdx);
      expect(idx).toBeLessThan(buildingsIdx);
    }
    const positions = GROUND_LAYER_IDS.map((id) => orderArr.indexOf(id));
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i]).toBe(positions[i - 1] + 1);
    }

    // Fallback anchor when roads-path absent: still above parks and below roads-casing and buildings.
    let order2 = ['paper', 'parks-fill', 'roads-casing', 'buildings-3d', ...GROUND_LAYER_IDS];
    const mockMap2 = {
      getSource: (id: string) => sources[id],
      getLayer: (id: string) => (order2.includes(id) ? { id } : undefined),
      getStyle: () => ({ layers: order2.map((id) => ({ id })) }),
      moveLayer: (id: string, before?: string) => {
        const arr = order2.filter((x) => x !== id);
        const idx = before ? arr.indexOf(before) : -1;
        if (idx >= 0) arr.splice(idx, 0, id);
        else arr.push(id);
        order2 = arr;
      },
    };
    ensureGroundLayerOrder(mockMap2 as unknown as Parameters<typeof ensureGroundLayerOrder>[0]);
    for (const id of GROUND_LAYER_IDS) {
      expect(order2.indexOf(id)).toBeGreaterThan(order2.indexOf('parks-fill'));
      expect(order2.indexOf(id)).toBeLessThan(order2.indexOf('roads-casing'));
      expect(order2.indexOf(id)).toBeLessThan(order2.indexOf('buildings-3d'));
    }
  });

  it('installGround es idempotente, usa URLs relativas sin force-cache y mantiene orden', async () => {
    const styleOrder = cityLayerDefinitions().map((l) => l.id);
    const state = {
      order: [...styleOrder],
      sources: new Map<string, Record<string, unknown>>(),
      images: new Map<string, unknown>(),
      addCalls: { source: 0, image: 0, layer: 0 },
      handlers: [] as Array<() => void>,
    };
    const mockMap = {
      getSource: (id: string) => state.sources.get(id),
      hasImage: (id: string) => state.images.has(id),
      addImage: (id: string, img: unknown) => {
        state.addCalls.image++;
        state.images.set(id, img);
      },
      addSource: (id: string, spec: Record<string, unknown>) => {
        state.addCalls.source++;
        state.sources.set(id, spec);
      },
      getLayer: (id: string) => (state.order.includes(id) ? { id } : undefined),
      addLayer: (layer: { id: string }, before?: string) => {
        state.addCalls.layer++;
        const idx = before ? state.order.indexOf(before) : -1;
        if (idx >= 0) state.order.splice(idx, 0, layer.id);
        else state.order.push(layer.id);
      },
      moveLayer: (id: string, before?: string) => {
        state.order = state.order.filter((x) => x !== id);
        const idx = before ? state.order.indexOf(before) : -1;
        if (idx >= 0) state.order.splice(idx, 0, id);
        else state.order.push(id);
      },
      getStyle: () => ({ layers: state.order.map((id) => ({ id })) }),
      on: (ev: string, cb: () => void) => {
        if (ev === 'styledata') state.handlers.push(cb);
      },
    };
    const previousFetch = globalThis.fetch;
    const previousBitmap = (globalThis as unknown as Record<string, unknown>).createImageBitmap;
    const fetchCalls: Array<{ url: string; init: unknown }> = [];
    globalThis.fetch = (async (url: string | URL, init?: unknown) => {
      fetchCalls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => suelos,
        blob: async () => ({}),
      };
    }) as unknown as typeof fetch;
    (globalThis as unknown as Record<string, unknown>).createImageBitmap = async () => ({ width: 256, height: 256 });
    try {
      const p1 = installGround(mockMap as unknown as Parameters<typeof installGround>[0]);
      const p2 = installGround(mockMap as unknown as Parameters<typeof installGround>[0]);
      expect(p1).toBe(p2);
      await p1;
      await installGround(mockMap as unknown as Parameters<typeof installGround>[0]);

      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.image).toBe(3);
      expect(state.addCalls.layer).toBe(GROUND_LAYER_IDS.length);
      const src = state.sources.get(GROUND_SOURCE);
      expect(src?.type).toBe('vector');
      expect(String(src?.url).startsWith('pmtiles://')).toBe(true);
      expect(String(src?.url)).toContain('data/superficies.pmtiles');
      expect(String(src?.url)).not.toContain('suelos.geojson');
      expect(src?.maxzoom).toBe(16);
      expect(src?.attribution).toBe(GROUND_SOURCE_ATTRIBUTION);
      expect(String(src?.attribution)).toContain('OpenStreetMap');
      for (const id of [GROUND_ASPHALT_IMAGE, GROUND_PAVING_IMAGE, GROUND_RUBBER_IMAGE]) {
        expect(state.images.has(id)).toBe(true);
      }
      expect(fetchCalls).toHaveLength(3); // solo 3 texturas; sin fetch de GeoJSON
      for (const call of fetchCalls) {
        expect(call.url.startsWith('textures/ground_')).toBe(true);
        expect(call.url.startsWith('http')).toBe(false);
        expect(call.url.startsWith('/')).toBe(false);
        expect(call.init === undefined || (call.init as { cache?: string }).cache !== 'force-cache').toBe(true);
      }

      const checkOrder = (order: string[]) => {
        const parksIdx = order.indexOf('parks-outline');
        const roadsPathIdx = order.indexOf('roads-path');
        const bIdx = order.indexOf('buildings-3d');
        for (const id of GROUND_LAYER_IDS) {
          expect(order.indexOf(id)).toBeGreaterThan(parksIdx);
          expect(order.indexOf(id)).toBeLessThan(roadsPathIdx);
          expect(order.indexOf(id)).toBeLessThan(bIdx);
        }
      };
      checkOrder(state.order);

      // Simulated styledata re-order trigger keeps layers above parks and below roads.
      state.order = [...state.order.filter((id) => !GROUND_LAYER_IDS.includes(id as (typeof GROUND_LAYER_IDS)[number])), ...GROUND_LAYER_IDS];
      for (const h of state.handlers) h();
      await new Promise((resolve) => setTimeout(resolve, 0));
      checkOrder(state.order);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousBitmap === undefined) delete (globalThis as unknown as Record<string, unknown>).createImageBitmap;
      else (globalThis as unknown as Record<string, unknown>).createImageBitmap = previousBitmap;
    }
  });
});
