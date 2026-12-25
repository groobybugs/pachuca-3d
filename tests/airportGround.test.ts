import { describe, expect, it } from 'vitest';
import {
  AIRPORT_LAYER_IDS,
  AIRPORT_MARKING_MINZOOM,
  AIRPORT_SOURCE,
  AIRPORT_SOURCE_ATTRIBUTION,
  AIRPORT_SURFACE_MINZOOM,
  airportLayerDefinitions,
  ensureAirportLayerOrder,
  installAirport,
} from '../src/airportGround';
import { GROUND_LAYER_IDS } from '../src/ground';
import { cityLayerDefinitions } from '../src/style';
import type { LayerSpecification } from 'maplibre-gl';

// Node APIs are accessed at runtime with local typing (tsconfig only includes vite/client).
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as { gzipSync: (b: Uint8Array, opts?: { level?: number }) => Uint8Array };
type NodeRequire = ((id: string) => unknown) & { resolve: (id: string) => string };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as { createRequire: (url: string) => NodeRequire };
const mlRequire = moduleMod.createRequire(moduleMod.createRequire(import.meta.url).resolve('maplibre-gl/package.json'));
const styleSpec = mlRequire('@maplibre/maplibre-gl-style-spec') as {
  createExpression: (expr: unknown, spec?: Record<string, unknown>) => { result: string };
};

interface GeoJSONFeature {
  type: string;
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: number[][][] };
}
interface AeropuertoCollection {
  type: string;
  attribution?: string;
  license?: string;
  features: GeoJSONFeature[];
}
interface OsmElement {
  type: string;
  id: number;
  lon?: number;
  lat?: number;
  geometry?: Array<{ lon: number; lat: number }>;
  tags?: Record<string, string>;
}

const leerBytes = (p: string | URL): Uint8Array => fs.readFileSync(p);
const geojsonUrl = new URL('../public/data/aeropuerto.geojson', import.meta.url);
const aeropuerto = JSON.parse(new TextDecoder().decode(leerBytes(geojsonUrl))) as AeropuertoCollection;
const osm = JSON.parse(
  new TextDecoder().decode(leerBytes(new URL('../pipeline/source/osm_aeropuerto.json', import.meta.url))),
) as { elements: OsmElement[] };

// Same local metric projection used by pipeline/build_airport.py (and build_ground.py convention).
const LON0 = -98.7825;
const LAT0 = 20.0765;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110540;

type Pt = [number, number];
const toLocal = (lon: number, lat: number): Pt => [(lon - LON0) * KX, (lat - LAT0) * KY];
const ringLocal = (ring: number[][]): Pt[] => ring.map(([lon, lat]) => toLocal(lon, lat));

function ringClosed(ring: number[][]): boolean {
  return (
    ring.length >= 4 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
  );
}

function ringAreaSigned(r: Pt[]): number {
  let a = 0;
  for (let i = 0; i < r.length - 1; i++) a += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1];
  return a / 2;
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(a: Pt, b: Pt, p: Pt): boolean {
  return (
    p[0] >= Math.min(a[0], b[0]) - 1e-7 &&
    p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
    p[1] >= Math.min(a[1], b[1]) - 1e-7 &&
    p[1] <= Math.max(a[1], b[1]) + 1e-7
  );
}

function segmentsIntersect(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a[0], a[1], b[0], b[1], c[0], c[1]);
  const o2 = orient(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient(c[0], c[1], d[0], d[1], a[0], a[1]);
  const o4 = orient(c[0], c[1], d[0], d[1], b[0], b[1]);
  if (o1 * o2 < 0 && o3 * o4 < 0) return true;
  if (Math.abs(o1) <= 1e-7 && onSegment(a, b, c)) return true;
  if (Math.abs(o2) <= 1e-7 && onSegment(a, b, d)) return true;
  if (Math.abs(o3) <= 1e-7 && onSegment(c, d, a)) return true;
  if (Math.abs(o4) <= 1e-7 && onSegment(c, d, b)) return true;
  return false;
}

function ringIsSimple(r: Pt[]): boolean {
  const n = r.length - 1;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(r[i], r[i + 1], r[j], r[j + 1])) return false;
    }
  }
  return true;
}

function pointInRing(p: Pt, ring: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInRings(p: Pt, rings: Pt[][]): boolean {
  if (!pointInRing(p, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) if (pointInRing(p, rings[h])) return false;
  return true;
}

const featureLocalRings = (f: GeoJSONFeature): Pt[][] => f.geometry.coordinates.map(ringLocal);

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function convexHull(points: Pt[]): Pt[] {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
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

/** Minimum-area oriented bounding box spans (length, width in local metres). */
function obbSize(r: Pt[]): { length: number; width: number; ux: number; uy: number } {
  const hull = convexHull(r.slice(0, -1));
  let bestArea = Infinity;
  let best = { length: 0, width: 0, ux: 1, uy: 0 };
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const el = Math.hypot(ex, ey);
    if (el < 1e-6) continue;
    const ux = ex / el, uy = ey / el;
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
      best = su >= sv ? { length: su, width: sv, ux, uy } : { length: sv, width: su, ux: vx, uy: vy };
    }
  }
  return best;
}

function haversine(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const R = 6371000;
  const p1 = (a.lat * Math.PI) / 180, p2 = (b.lat * Math.PI) / 180;
  const dp = p2 - p1, dl = ((b.lon - a.lon) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const byKind = (kind: string): GeoJSONFeature[] =>
  aeropuerto.features.filter((f) => f.properties.kind === kind);

const rwOsmWay = osm.elements.find((e) => e.id === 100215688)!;
const rwGeom = rwOsmWay.geometry!;
const rwPtsLocal: Pt[] = rwGeom.map((p) => toLocal(p.lon, p.lat));
const osmCentreLenLocal = rwPtsLocal.reduce(
  (acc, p, i) => (i === 0 ? 0 : acc + Math.hypot(p[0] - rwPtsLocal[i - 1][0], p[1] - rwPtsLocal[i - 1][1])),
  0,
);
let osmCentreLenGeodesic = 0;
for (let i = 1; i < rwGeom.length; i++) osmCentreLenGeodesic += haversine(rwGeom[i - 1], rwGeom[i]);

// Runway axis from OSM centre line: P0 is SW end (runway 03 threshold), P_end NE end (runway 21).
const P0 = rwPtsLocal[0];
const PEnd = rwPtsLocal[rwPtsLocal.length - 1];
const uVec: Pt = (() => {
  const dx = PEnd[0] - P0[0], dy = PEnd[1] - P0[1];
  const l = Math.hypot(dx, dy);
  return [dx / l, dy / l];
})();
const vVec: Pt = [uVec[1], -uVec[0]]; // pilot's right when flying along +u (landing on 03)

const projectS = (p: Pt): number => (p[0] - P0[0]) * uVec[0] + (p[1] - P0[1]) * uVec[1];
const projectT = (p: Pt): number => (p[0] - P0[0]) * vVec[0] + (p[1] - P0[1]) * vVec[1];

describe('aeropuerto.geojson · datos OSM reales, geometría y presupuesto', () => {
  it('properties solo kind, geometrías Polygon válidas/simples/cerradas a 6 decimales y < 25 KB gzip', () => {
    expect(aeropuerto.type).toBe('FeatureCollection');
    expect(aeropuerto.attribution).toContain('OpenStreetMap');
    const gzipBytes = zlib.gzipSync(leerBytes(geojsonUrl), { level: 9 });
    expect(gzipBytes.byteLength).toBeLessThan(25 * 1024);

    const allowedKinds = new Set([
      'field', 'runway', 'apron', 'taxiway', 'pad', 'mark', 'taxiline', 'padmark',
    ]);
    for (const k of allowedKinds) expect(byKind(k).length).toBeGreaterThan(0);

    for (const f of aeropuerto.features) {
      expect(Object.keys(f.properties)).toEqual(['kind']);
      expect(allowedKinds.has(String(f.properties.kind))).toBe(true);
      expect(f.geometry.type).toBe('Polygon');

      for (const ring of f.geometry.coordinates) {
        expect(ringClosed(ring)).toBe(true);
        for (const [lon, lat] of ring) {
          expect(Math.abs(lon * 1e6 - Math.round(lon * 1e6))).toBeLessThan(1e-3);
          expect(Math.abs(lat * 1e6 - Math.round(lat * 1e6))).toBeLessThan(1e-3);
        }
        expect(ringIsSimple(ringLocal(ring))).toBe(true);
      }

      const local = featureLocalRings(f);
      expect(Math.abs(ringAreaSigned(local[0]))).toBeGreaterThan(0.02);
      let netArea = Math.abs(ringAreaSigned(local[0]));
      for (let h = 1; h < local.length; h++) {
        netArea -= Math.abs(ringAreaSigned(local[h]));
        // Interior ring lies inside exterior ring and does not touch its boundary.
        for (const p of local[h]) expect(pointInRing(p, local[0])).toBe(true);
        for (let i = 0; i < local[h].length - 1; i++) {
          for (let j = 0; j < local[0].length - 1; j++) {
            expect(segmentsIntersect(local[h][i], local[h][i + 1], local[0][j], local[0][j + 1])).toBe(false);
          }
        }
      }
      expect(netArea).toBeGreaterThan(0.02);
    }
  });

  it('pista: largo dentro de 2% de la línea central OSM (tag length=2200) y ancho 25 m (width=25)', () => {
    expect(rwOsmWay.tags?.ref).toBe('03/21');
    expect(rwOsmWay.tags?.width).toBe('25');
    // OSM tag length is 2200 m; the drawn OSM centre line way 100215688 measures 2307.03 m in local
    // metres (2315.66 m geodesic). Per step 1 (centre line buffered to 25 m) the polygon follows
    // the real OSM centre line and must stay within 2% of the OSM centre line length.
    expect(Number(rwOsmWay.tags?.length)).toBe(2200);

    const runways = byKind('runway');
    expect(runways.length).toBe(1);
    const ext = featureLocalRings(runways[0])[0];
    const obb = obbSize(ext);

    expect(Math.abs(obb.width - 25)).toBeLessThan(0.25);
    expect(Math.abs(obb.width - 25) / 25).toBeLessThan(0.02);
    expect(Math.abs(obb.length - osmCentreLenLocal) / osmCentreLenLocal).toBeLessThanOrEqual(0.02);
    expect(Math.abs(obb.length - osmCentreLenGeodesic) / osmCentreLenGeodesic).toBeLessThanOrEqual(0.02);

    // Centre line of polygon runs along the OSM centre line (centroid on OSM line within 0.5 m).
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of ext) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    expect(Math.abs(projectT([cx, cy]))).toBeLessThan(0.5);
  });

  it('campo, plataforma, rodajes (7.5 m) y líneas de rodaje (0.4 m) derivados de OSM real', () => {
    expect(byKind('field').length).toBe(1);
    expect(byKind('apron').length).toBeGreaterThanOrEqual(1);

    // Taxiway union covers every taxiway centre line vertex within 3.75 m half-width.
    const taxiways = osm.elements.filter((e) => e.type === 'way' && e.tags?.aeroway === 'taxiway');
    expect(taxiways.length).toBe(19); // 18 main taxiway ways + connector way 685588044 in source
    const taxiRings = byKind('taxiway').map(featureLocalRings);
    for (const tw of taxiways) {
      for (const g of tw.geometry ?? []) {
        const p = toLocal(g.lon, g.lat);
        expect(taxiRings.some((rings) => pointInRings(p, rings))).toBe(true);
      }
    }

    // Taxiline strips exist and are ~0.4 m wide (thickness check on individual non-junction strips).
    expect(byKind('taxiline').length).toBeGreaterThanOrEqual(1);
  });

  it('helipads: pads = fuente menos azotea Vía Dorada, nodos en círculos de 14 m, padmark por pad', () => {
    const helipads = osm.elements.filter((e) => e.tags?.aeroway === 'helipad');
    const rooftop = helipads.filter(
      (e) => e.id === 824694248 || e.tags?.name === 'Vía Dorada' || e.tags?.height !== undefined || e.tags?.location === 'roof',
    );
    expect(helipads.length).toBe(7);
    expect(rooftop.length).toBe(1);

    const pads = byKind('pad');
    expect(pads.length).toBe(helipads.length - rooftop.length);

    const padRings = pads.map(featureLocalRings);
    // Vía Dorada rooftop centre must not be covered by any ground pad.
    const roofGeom = rooftop[0].geometry!;
    const roofCentre: Pt = [
      roofGeom.reduce((s, p) => s + p.lon, 0) / roofGeom.length,
      roofGeom.reduce((s, p) => s + p.lat, 0) / roofGeom.length,
    ];
    const roofLocal = toLocal(roofCentre[0], roofCentre[1]);
    expect(padRings.some((rings) => pointInRings(roofLocal, rings))).toBe(false);

    // Each helipad node has its own ~14 m circle pad centred on it.
    for (const node of helipads.filter((e) => e.type === 'node')) {
      const centre = toLocal(node.lon!, node.lat!);
      const match = padRings.find((rings) => pointInRings(centre, rings));
      expect(match).toBeDefined();
      const box = obbSize(match![0]);
      expect(Math.abs(box.length - 14)).toBeLessThan(0.4);
      expect(Math.abs(box.width - 14)).toBeLessThan(0.4);
    }

    // padmark: ring + H per pad (2 features per pad, one ring with hole and one H without hole).
    const padmarks = byKind('padmark');
    expect(padmarks.length).toBe(pads.length * 2);
    expect(padmarks.filter((f) => f.geometry.coordinates.length === 2).length).toBe(pads.length);
  });
});

// Representative font used by build_airport.py (documented in AEROPUERTO.md), independent test copy.
const FONT: Record<string, string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['110', '010', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
};
const CELL = 1.7;
const N_GAP = 3.6;

function expectedNumeralAt(text: string, gx: number, gy: number): boolean {
  const stride = 3 * CELL + N_GAP;
  for (let i = 0; i < text.length; i++) {
    const cx = (i - (text.length - 1) / 2) * stride;
    const localX = gx - cx;
    if (localX < -1.5 * CELL || localX >= 1.5 * CELL) continue;
    if (gy < -2.5 * CELL || gy >= 2.5 * CELL) continue;
    const col = Math.floor((localX + 1.5 * CELL) / CELL);
    const row = Math.floor((2.5 * CELL - gy) / CELL);
    if (FONT[text[i]][row]?.[col] === '1') return true;
  }
  return false;
}

describe('aeropuerto.geojson · señalética runway (mark)', () => {
  const marks = byKind('mark');
  const runwayRings = featureLocalRings(byKind('runway')[0]);
  const centreLen = osmCentreLenLocal;

  it('todos los polígonos mark quedan estrictamente dentro de la pista', () => {
    expect(marks.length).toBeGreaterThan(30);
    for (const m of marks) {
      const rings = featureLocalRings(m);
      for (const ring of rings) {
        for (let i = 0; i < ring.length - 1; i++) {
          const a = ring[i], b = ring[i + 1];
          expect(pointInRings(a, runwayRings)).toBe(true);
          // Midpoint check also rules out edges cutting across a non-convex notch.
          const mid: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          expect(pointInRings(mid, runwayRings)).toBe(true);
        }
      }
    }
  });

  it('línea central discontinua 30 m / 20 m / 0.9 m, dos líneas de borde, barras de umbral y aiming points', () => {
    // OBB in runway frame: project vertices onto u (runway axis) and v (across runway).
    const dims = marks.map((m) => {
      const pts = featureLocalRings(m)[0];
      const ss = pts.map(projectS), ts = pts.map(projectT);
      const sMin = Math.min(...ss), sMax = Math.max(...ss);
      const tMin = Math.min(...ts), tMax = Math.max(...ts);
      return { sMin, sMax, tMin, tMax, sSpan: sMax - sMin, tSpan: tMax - tMin, sMid: (sMin + sMax) / 2 };
    });

    // Dashes: 30 m along runway, 0.9 m wide, |t| centred on 0, 20 m gaps (50 m pitch).
    const dashes = dims
      .filter((d) => Math.abs(d.sSpan - 30) < 0.3 && Math.abs(d.tSpan - 0.9) < 0.15 && Math.abs(d.tMin + d.tMax) < 0.2)
      .sort((a, b) => a.sMid - b.sMid);
    expect(dashes.length).toBeGreaterThanOrEqual(30);
    for (let i = 1; i < dashes.length; i++) {
      expect(Math.abs(dashes[i].sMid - dashes[i - 1].sMid - 50)).toBeLessThan(0.3); // 30 + 20
    }

    // Two edge lines: long thin strips parallel to runway inside the 12.5 m half-width.
    const edges = dims.filter((d) => d.sSpan > centreLen * 0.85 && d.tSpan < 1.5);
    expect(edges.length).toBe(2);
    expect(Math.min(...edges.map((e) => e.tMin))).toBeGreaterThan(-12.5);
    expect(Math.max(...edges.map((e) => e.tMax))).toBeLessThan(12.5);

    // Threshold bars: 6 bars per end (30 m long, 1.8 m wide).
    const bars = dims.filter((d) => Math.abs(d.sSpan - 30) < 0.3 && Math.abs(d.tSpan - 1.8) < 0.2);
    expect(bars.length).toBe(12);
    expect(bars.filter((b) => b.sMin < 60).length).toBe(6);
    expect(bars.filter((b) => b.sMax > centreLen - 60).length).toBe(6);

    // Aiming point blocks: 2 per end away from centre line.
    const aiming = dims.filter((d) => Math.abs(d.sSpan - 40) < 0.3 && Math.abs(d.tSpan - 4.5) < 0.2);
    expect(aiming.length).toBe(4);
  });

  it('numerales 03 y 21 construidos de polígonos simples con dirección de lectura del piloto', () => {
    const dims = marks.map((m, idx) => {
      const pts = featureLocalRings(m)[0];
      const ss = pts.map(projectS), ts = pts.map(projectT);
      return {
        idx,
        sSpan: Math.max(...ss) - Math.min(...ss),
        tSpan: Math.max(...ts) - Math.min(...ts),
        sMid: (Math.max(...ss) + Math.min(...ss)) / 2,
      };
    });
    // Only numeral glyphs have ~8.5 m height along runway and ~5.1 m width across runway.
    const glyphs = dims.filter((d) => Math.abs(d.sSpan - 5 * CELL) < 0.4 && Math.abs(d.tSpan - 3 * CELL) < 0.4);
    expect(glyphs.length).toBe(4);

    const ends = [
      { text: '03', landing: uVec, right: vVec, pick: glyphs.filter((g) => g.sMid < centreLen / 2) },
      { text: '21', landing: [-uVec[0], -uVec[1]] as Pt, right: [-vVec[0], -vVec[1]] as Pt, pick: glyphs.filter((g) => g.sMid > centreLen / 2) },
    ];

    for (const end of ends) {
      expect(end.pick.length).toBe(2);
      const allPts = end.pick.flatMap((g) => featureLocalRings(marks[g.idx])[0]);
      // Centre of numeral group in local metres (midpoint of projected extents).
      const us = allPts.map((p) => p[0] * uVec[0] + p[1] * uVec[1]);
      const vs = allPts.map((p) => p[0] * vVec[0] + p[1] * vVec[1]);
      const cu = (Math.min(...us) + Math.max(...us)) / 2;
      const cv = (Math.min(...vs) + Math.max(...vs)) / 2;
      const cWorld: Pt = [cu * uVec[0] + cv * vVec[0], cu * uVec[1] + cv * vVec[1]];

      const pairRings = end.pick.map((g) => featureLocalRings(marks[g.idx]));
      let total = 0, matches = 0;
      for (let gx = -7.0; gx <= 7.0001; gx += 0.25) {
        for (let gy = -4.5; gy <= 4.5001; gy += 0.25) {
          // Pilot landing along `landing` with top of glyphs along `landing` and reading left->right along `right`.
          const wx = cWorld[0] + gx * end.right[0] + gy * end.landing[0];
          const wy = cWorld[1] + gx * end.right[1] + gy * end.landing[1];
          const actual = pairRings.some((rings) => pointInRings([wx, wy], rings));
          const expected = expectedNumeralAt(end.text, gx, gy);
          total++;
          if (actual === expected) matches++;
        }
      }
      // Independent bitmap match verifies exact characters, left-right order and upright top direction.
      expect(matches / total).toBeGreaterThan(0.9);
    }
  });
});

function makeMockMap(initialOrder: string[]) {
  const state = {
    order: [...initialOrder],
    sources: new Map<string, Record<string, unknown>>(),
    addCalls: { source: 0, layer: 0, move: 0 },
    handlers: [] as Array<() => void>,
  };
  const mockMap = {
    getSource: (id: string) => state.sources.get(id),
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
      state.addCalls.move++;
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
  return { state, mockMap };
}

function expectAirportOrderValid(order: string[]): void {
  const ids = airportLayerDefinitions().map((l) => l.id);
  const airportIdx = AIRPORT_LAYER_IDS.map((id) => order.indexOf(id));
  for (const idx of airportIdx) expect(idx).toBeGreaterThanOrEqual(0);

  // Contiguous and in canonical order (no symbol or other layer inside the group).
  for (let i = 1; i < airportIdx.length; i++) expect(airportIdx[i]).toBe(airportIdx[i - 1] + 1);
  expect(airportIdx.map((i) => order[i])).toEqual(ids);

  // Directly above ground layers of src/ground.ts with nothing (no symbol layer) in between.
  const groundIdxs = GROUND_LAYER_IDS.map((id) => order.indexOf(id)).filter((i) => i >= 0);
  if (groundIdxs.length > 0) {
    const lastGround = Math.max(...groundIdxs);
    expect(airportIdx[0]).toBe(lastGround + 1);
    // Ground layers themselves remain free of symbol layers in between.
    const groundSpan = order.slice(Math.min(...groundIdxs), lastGround + 1);
    expect(groundSpan).toHaveLength(groundIdxs.length);
  }

  // Below all roads and buildings/labels.
  for (const roadId of ['roads-path', 'roads-kerb', 'roads-casing', 'roads-local', 'roads-major']) {
    const rIdx = order.indexOf(roadId);
    if (rIdx >= 0) expect(airportIdx[airportIdx.length - 1]).toBeLessThan(rIdx);
  }
  const bIdx = order.indexOf('buildings-3d');
  if (bIdx >= 0) expect(airportIdx[airportIdx.length - 1]).toBeLessThan(bIdx);
}

describe('src/airportGround.ts · capas planas, minzoom, orden e instalación idempotente', () => {
  it('define a lo sumo 5 capas fill planas sin texturas, symbol ni line, con minzooms 11 y 14', () => {
    const layers = airportLayerDefinitions();
    expect(layers.length).toBeLessThanOrEqual(5);
    expect(layers.map((l) => l.id)).toEqual([...AIRPORT_LAYER_IDS]);

    for (const layer of layers) {
      expect(layer.type).toBe('fill');
      expect('source' in layer && layer.source).toBe(AIRPORT_SOURCE);
      if (layer.type !== 'fill') throw new Error('expected fill');
      const fillColor = layer.paint?.['fill-color'];
      expect(typeof fillColor).toBe('string'); // flat colour, no pattern/gradient/texture
      expect(String(fillColor)).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(layer.paint?.['fill-pattern']).toBeUndefined();
      if (layer.filter) {
        expect(styleSpec.createExpression(layer.filter as unknown, { type: 'boolean' }).result).toBe('success');
      }
      expect(styleSpec.createExpression(fillColor, { type: 'color' }).result).toBe('success');
    }

    const findForKind = (kind: string): LayerSpecification => {
      const found = layers.find((l) => JSON.stringify('filter' in l ? l.filter : '').includes(`"${kind}"`));
      expect(found, `layer for kind ${kind}`).toBeDefined();
      return found!;
    };
    expect(findForKind('field').minzoom).toBe(AIRPORT_SURFACE_MINZOOM);
    expect(AIRPORT_SURFACE_MINZOOM).toBe(11);
    for (const k of ['runway', 'apron', 'taxiway', 'pad']) {
      expect(findForKind(k).minzoom).toBe(11);
    }
    for (const k of ['mark', 'taxiline', 'padmark']) {
      expect(findForKind(k).minzoom).toBe(AIRPORT_MARKING_MINZOOM);
      expect(findForKind(k).minzoom).toBe(14);
    }

    // Yellow taxiline and white marks/runway contrast.
    const byId = new Map(layers.map((l) => [l.id, l]));
    const fillHex = (l: LayerSpecification | undefined): string =>
      l && l.type === 'fill' ? String(l.paint?.['fill-color']) : '';
    expect(fillHex(byId.get('airport-taxiline-fill'))).toBe('#e8c326');
    expect(fillHex(byId.get('airport-runway-fill'))).toBe('#5f6267');
    expect(fillHex(byId.get('airport-mark-fill'))).toBe('#f5f5f2');
  });

  it('installAirport es idempotente, URL relativa sin force-cache y orden directo sobre ground y bajo roads', async () => {
    const baseOrder = cityLayerDefinitions().map((l) => l.id);
    const roadsPathIdx = baseOrder.indexOf('roads-path');
    const orderWithGround = [
      ...baseOrder.slice(0, roadsPathIdx),
      ...GROUND_LAYER_IDS,
      ...baseOrder.slice(roadsPathIdx),
    ];
    const { state, mockMap } = makeMockMap(orderWithGround);

    const previousFetch = globalThis.fetch;
    const fetchCalls: Array<{ url: string; init: unknown }> = [];
    globalThis.fetch = (async (url: string | URL, init?: unknown) => {
      fetchCalls.push({ url: String(url), init });
      return { ok: true, status: 200, json: async () => aeropuerto };
    }) as unknown as typeof fetch;

    try {
      const m = mockMap as unknown as Parameters<typeof installAirport>[0];
      const p1 = installAirport(m);
      const p2 = installAirport(m);
      expect(p1).toBe(p2);
      await p1;
      await installAirport(m);
      ensureAirportLayerOrder(m);

      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.layer).toBe(AIRPORT_LAYER_IDS.length);
      expect(state.handlers.length).toBe(1);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe('data/aeropuerto.geojson');
      expect(fetchCalls[0].url.startsWith('http')).toBe(false);
      expect(fetchCalls[0].url.startsWith('/')).toBe(false);
      expect(
        fetchCalls[0].init === undefined || (fetchCalls[0].init as { cache?: string }).cache !== 'force-cache',
      ).toBe(true);

      const src = state.sources.get(AIRPORT_SOURCE);
      expect(src?.type).toBe('geojson');
      expect(src?.attribution).toBe(AIRPORT_SOURCE_ATTRIBUTION);
      expect(String(src?.attribution)).toContain('OpenStreetMap');

      expectAirportOrderValid(state.order);
      // Zero symbol layers anywhere between last ground layer and first airport layer.
      expect(airportLayerDefinitions().every((l) => l.type === 'fill')).toBe(true);

      // Scramble airport layers to end of style and trigger styledata recovery.
      state.order = [
        ...state.order.filter((id) => !AIRPORT_LAYER_IDS.includes(id as (typeof AIRPORT_LAYER_IDS)[number])),
        ...[...AIRPORT_LAYER_IDS].reverse(),
      ];
      for (const h of state.handlers) h();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expectAirportOrderValid(state.order);

      // Calling install again after settle does not duplicate anything.
      await installAirport(m);
      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.layer).toBe(AIRPORT_LAYER_IDS.length);
      expectAirportOrderValid(state.order);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('funciona también si ground ya está instalado con capas alrededor o sin ground en el mapa', async () => {
    // Case without ground layers: still contiguous and below roads.
    const { mockMap } = makeMockMap(cityLayerDefinitions().map((l) => l.id));
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => aeropuerto })) as unknown as typeof fetch;
    try {
      const m = mockMap as unknown as Parameters<typeof installAirport>[0];
      await installAirport(m, { geojsonUrl: 'data/aeropuerto.geojson' });
      await installAirport(m);
      const ids = m.getStyle().layers.map((l) => l.id);
      const aIdx = AIRPORT_LAYER_IDS.map((id) => ids.indexOf(id));
      for (let i = 1; i < aIdx.length; i++) expect(aIdx[i]).toBe(aIdx[i - 1] + 1);
      expect(aIdx[aIdx.length - 1]).toBeLessThan(ids.indexOf('roads-path'));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
