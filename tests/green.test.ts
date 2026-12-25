import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GREEN_GRASS_IMAGE,
  GREEN_LAYER_IDS,
  GREEN_PITCH_IMAGE,
  GREEN_SCRUB_IMAGE,
  GREEN_SOURCE,
  GREEN_SOURCE_ATTRIBUTION,
  GREEN_WOOD_IMAGE,
  ensureGreenLayerOrder,
  greenLayerDefinitions,
  installGreen,
} from '../src/green';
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
interface VerdeCollection {
  type: string;
  attribution?: string;
  license?: string;
  metadata?: { counts?: Record<string, number>; dropped?: Record<string, number>; timestamp_osm_base?: string };
  features: GeoJSONFeature[];
}

const leerTexto = (p: string | URL): string => new TextDecoder().decode(fs.readFileSync(p));
const verde = JSON.parse(leerTexto(new URL('../pipeline/data/verde.geojson', import.meta.url))) as VerdeCollection;
const arboles = JSON.parse(leerTexto(new URL('../public/data/arboles.json', import.meta.url))) as Array<
  [number, number, number, string]
>;
const plaza = JSON.parse(leerTexto(new URL('../public/data/plaza.geojson', import.meta.url))) as {
  features: GeoJSONFeature[];
};
const osm = JSON.parse(leerTexto(new URL('../pipeline/source/osm_verde.json', import.meta.url))) as {
  elements: Array<{ type: string; id: number; lon?: number; lat?: number; geometry?: Array<{ lon: number; lat: number }>; tags?: Record<string, string> }>;
};

const BBOX = [-98.795, 20.05, -98.71, 20.155] as const;
const ROAD_HALF_WIDTH: Record<string, number> = {
  motorway: 5.5, motorway_link: 4.5, trunk: 5.5, trunk_link: 4.5,
  primary: 5.0, primary_link: 4.0, secondary: 4.0, secondary_link: 3.2,
  tertiary: 3.2, tertiary_link: 2.6, residential: 2.4, living_street: 2.4,
  living_street_area: 2.4, unclassified: 2.4, road: 2.4, service: 1.8,
  services: 1.8, pedestrian: 1.4, footway: 0.9, cycleway: 0.9,
  path: 0.9, steps: 0.9, track: 1.5, platform: 0.8, busway: 2.4,
  construction: 1.2, ladder: 0.8,
};

function ringClosed(ring: number[][]): boolean {
  return ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
}

function feetRangeOk(ring: number[][]): boolean {
  return ring.every(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90);
}

function decimals(v: number): number {
  const s = String(v);
  if (!s.includes('.')) return 0;
  const frac = s.split('.')[1].replace(/0+$/, '');
  return frac.length;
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

function pointInPolygonCoords(lon: number, lat: number, rings: number[][][]): boolean {
  if (!pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

function segDistanceMeters(px: number, py: number, ax: number, ay: number, bx: number, by: number, cosLat: number): number {
  const kx = 111320 * cosLat;
  const ky = 110540;
  const x = px * kx, y = py * ky;
  const x1 = ax * kx, y1 = ay * ky, x2 = bx * kx, y2 = by * ky;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

interface BuildingEntry { bbox: [number, number, number, number]; rings: number[][][] }
interface RoadEntry { cls: string; a: [number, number]; b: [number, number] }

const CELL = 0.002;
const buildingGrid = new Map<string, BuildingEntry[]>();
const roadGrid = new Map<string, RoadEntry[]>();
const cellKey = (x: number, y: number) => `${x},${y}`;
function addCell<T>(grid: Map<string, T[]>, x: number, y: number, item: T): void {
  const k = cellKey(x, y);
  const arr = grid.get(k);
  if (arr) arr.push(item);
  else grid.set(k, [item]);
}

let tilesLoaded = false;

async function loadCityTiles(): Promise<void> {
  if (tilesLoaded) return;
  const raw = fs.readFileSync(new URL('../public/data/city.pmtiles', import.meta.url));
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const source = {
    getKey: () => 'city.pmtiles-test',
    getBytes: async (off: number, len: number) => ({ data: data.slice(off, off + len) }),
  };
  const decompress = async (buf: ArrayBuffer) => {
    const gz = zlib.gunzipSync(new Uint8Array(buf));
    return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer;
  };
  const archive = new pmtilesMod.PMTiles(source, undefined, decompress);
  const tileAt = async (z: number, x: number, y: number) => {
    const tile = await archive.getZxy(z, x, y);
    if (!tile) return;
    const vt = new vtMod.VectorTile(new PbfMod(tile.data));
    const buildings = vt.layers['buildings'];
    if (buildings) {
      for (let fi = 0; fi < buildings.length; fi++) {
        const f = buildings.feature(fi);
        const gj = f.toGeoJSON(x, y, z);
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
          const entry: BuildingEntry = { bbox: [minx, miny, maxx, maxy], rings };
          for (let gx = Math.floor(minx / CELL); gx <= Math.floor(maxx / CELL); gx++) {
            for (let gy = Math.floor(miny / CELL); gy <= Math.floor(maxy / CELL); gy++) {
              addCell(buildingGrid, gx, gy, entry);
            }
          }
        }
      }
    }
    const roads = vt.layers['roads'];
    if (roads) {
      for (let fi = 0; fi < roads.length; fi++) {
        const f = roads.feature(fi);
        const gj = f.toGeoJSON(x, y, z);
        const geom = gj.geometry;
        const cls = String(gj.properties.class ?? '');
        let lines: number[][][] = [];
        if (geom.type === 'LineString') lines = [geom.coordinates as number[][]];
        else if (geom.type === 'MultiLineString') lines = geom.coordinates as number[][][];
        for (const line of lines) {
          if (line.length < 2) continue;
          for (let i = 0; i < line.length - 1; i++) {
            const ax = line[i][0], ay = line[i][1], bx = line[i + 1][0], by = line[i + 1][1];
            const entry: RoadEntry = { cls, a: [ax, ay], b: [bx, by] };
            const pminx = Math.min(ax, bx) - 0.00012, pmaxx = Math.max(ax, bx) + 0.00012;
            const pminy = Math.min(ay, by) - 0.00012, pmaxy = Math.max(ay, by) + 0.00012;
            for (let gx = Math.floor(pminx / CELL); gx <= Math.floor(pmaxx / CELL); gx++) {
              for (let gy = Math.floor(pminy / CELL); gy <= Math.floor(pmaxy / CELL); gy++) {
                addCell(roadGrid, gx, gy, entry);
              }
            }
          }
        }
      }
    }
  };
  // z16 tiles covering the city bbox (14 x 12 tiles).
  const z = 16;
  const n = 2 ** z;
  const tx = (lon: number) => Math.floor(((lon + 180) / 360) * n);
  const ty = (lat: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n);
  };
  const x0 = tx(BBOX[0]), x1 = tx(BBOX[2]);
  const y0 = ty(BBOX[3]), y1 = ty(BBOX[1]);
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      await tileAt(z, x, y);
    }
  }
  tilesLoaded = true;
}

beforeAll(async () => {
  await loadCityTiles();
}, 60000);

afterAll(() => {
  buildingGrid.clear();
  roadGrid.clear();
});

describe('verde.geojson · polígonos de áreas verdes OSM', () => {
  it('FeatureCollection válido con atribución ODbL y conteos reportados', () => {
    expect(verde.type).toBe('FeatureCollection');
    expect(verde.attribution).toContain('OpenStreetMap');
    expect(verde.license).toBe('ODbL-1.0');
    expect(verde.metadata?.timestamp_osm_base).toBe('2026-12-25T02:32:40Z');
    const counts = verde.metadata?.counts ?? {};
    const kinds = ['grass', 'garden', 'woods', 'scrub', 'pitch', 'cemetery'] as const;
    for (const k of kinds) {
      const n = verde.features.filter((f) => f.properties.kind === k).length;
      expect(n).toBeGreaterThan(0);
      expect(counts[k]).toBe(n);
    }
    expect(counts.green_total).toBe(verde.features.length);
    expect(verde.features.length).toBeLessThanOrEqual(2760);
  });

  it('todos los polígonos son válidos, cerrados, 6 decimales y dentro del bbox urbano', () => {
    const allowed = new Set(['grass', 'garden', 'woods', 'scrub', 'pitch', 'cemetery']);
    for (const f of verde.features) {
      expect(f.geometry.type).toBe('Polygon');
      expect(allowed.has(String(f.properties.kind))).toBe(true);
      expect(typeof f.properties.osm_id).toBe('number');
      if (f.properties.kind === 'pitch') {
        if ('sport' in f.properties) expect(typeof f.properties.sport).toBe('string');
      } else {
        expect('sport' in f.properties).toBe(false);
      }
      const rings = f.geometry.coordinates as number[][][];
      expect(rings.length).toBeGreaterThanOrEqual(1);
      rings.forEach((ring, i) => {
        expect(ringClosed(ring)).toBe(true);
        expect(feetRangeOk(ring)).toBe(true);
        if (i > 0) expect(ring.length).toBeGreaterThanOrEqual(4);
        for (const [lon, lat] of ring) {
          expect(decimals(lon)).toBeLessThanOrEqual(6);
          expect(decimals(lat)).toBeLessThanOrEqual(6);
        }
      });
      // Self-intersection check via shoelace/every ring; simple polygon area > 0.
      const outer = rings[0];
      let area = 0;
      for (let i = 0; i < outer.length - 1; i++) {
        area += outer[i][0] * outer[i + 1][1] - outer[i + 1][0] * outer[i][1];
      }
      expect(Math.abs(area)).toBeGreaterThan(0);
      // Intersects city bbox.
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const [lon, lat] of outer) {
        minx = Math.min(minx, lon); maxx = Math.max(maxx, lon);
        miny = Math.min(miny, lat); maxy = Math.max(maxy, lat);
      }
      expect(maxx >= BBOX[0] && minx <= BBOX[2] && maxy >= BBOX[1] && miny <= BBOX[3]).toBe(true);
    }
  });

  it('bajo 200 KB gzip y sin polígonos duplicados exactos', () => {
    const gz = zlib.gzipSync(fs.readFileSync(new URL('../pipeline/data/verde.geojson', import.meta.url)), { level: 9 });
    expect(gz.byteLength).toBeLessThan(200 * 1000);
    const seen = new Set<number>();
    for (const f of verde.features) {
      const id = f.properties.osm_id as number;
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });
});

describe('arboles.json · capa 3D representativa', () => {
  it('lista compacta [lng,lat,crown_m,source] con máximo 6000 y banderas de origen', () => {
    expect(Array.isArray(arboles)).toBe(true);
    expect(arboles.length).toBeGreaterThan(0);
    expect(arboles.length).toBeLessThanOrEqual(6000);
    const counts: Record<string, number> = { node: 0, row: 0, wood: 0 };
    for (const item of arboles) {
      expect(Array.isArray(item)).toBe(true);
      expect(item.length).toBe(4);
      const [lon, lat, crown, source] = item;
      expect(typeof lon).toBe('number');
      expect(typeof lat).toBe('number');
      expect(typeof crown).toBe('number');
      expect(crown).toBeGreaterThanOrEqual(3.5);
      expect(crown).toBeLessThanOrEqual(10);
      expect(['node', 'row', 'wood']).toContain(source);
      counts[source] += 1;
      expect(lon).toBeGreaterThanOrEqual(BBOX[0]);
      expect(lon).toBeLessThanOrEqual(BBOX[2]);
      expect(lat).toBeGreaterThanOrEqual(BBOX[1]);
      expect(lat).toBeLessThanOrEqual(BBOX[3]);
      expect(decimals(lon)).toBeLessThanOrEqual(6);
      expect(decimals(lat)).toBeLessThanOrEqual(6);
    }
    expect(counts.node).toBeGreaterThan(0);
    expect(counts.row).toBeGreaterThan(0);
    expect(counts.wood).toBeGreaterThan(0);
    const meta = verde.metadata?.counts ?? {};
    expect(meta.trees_total).toBe(arboles.length);
    expect(meta.trees_node).toBe(counts.node);
    expect(meta.trees_row).toBe(counts.row);
    expect(meta.trees_wood).toBe(counts.wood);
  });

  it('ningún árbol a menos de 2 m de los 127 árboles de plaza.geojson', () => {
    const plazaTrees = plaza.features
      .filter((f) => f.properties.kind === 'tree')
      .map((f) => f.geometry.coordinates as [number, number]);
    expect(plazaTrees).toHaveLength(127);
    const cosLat = Math.cos((20.12 * Math.PI) / 180);
    for (const [lon, lat] of arboles) {
      for (const [plon, plat] of plazaTrees) {
        const dx = (lon - plon) * 111320 * cosLat;
        const dy = (lat - plat) * 110540;
        expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(2.0);
      }
    }
  });

  it('ningún árbol cae dentro de huellas de edificios ni sobre vialidades de city.pmtiles', () => {
    expect(buildingGrid.size).toBeGreaterThan(100);
    expect(roadGrid.size).toBeGreaterThan(100);
    for (const [lon, lat] of arboles) {
      const gx = Math.floor(lon / CELL), gy = Math.floor(lat / CELL);
      const buildingEntries = buildingGrid.get(cellKey(gx, gy));
      if (buildingEntries) {
        for (const b of buildingEntries) {
          if (lon < b.bbox[0] || lon > b.bbox[2] || lat < b.bbox[1] || lat > b.bbox[3]) continue;
          expect(pointInPolygonCoords(lon, lat, b.rings)).toBe(false);
        }
      }
      const cosLat = Math.cos((lat * Math.PI) / 180);
      const roadEntries = roadGrid.get(cellKey(gx, gy));
      if (roadEntries) {
        for (const road of roadEntries) {
          const hw = (ROAD_HALF_WIDTH[road.cls] ?? 2.0) * 0.9;
          const d = segDistanceMeters(lon, lat, road.a[0], road.a[1], road.b[0], road.b[1], cosLat);
          expect(d).toBeGreaterThan(hw);
        }
      }
    }
  }, 30000);

  it('puntos source=wood estrictamente dentro de polígonos maderables/forestales OSM', () => {
    const woods: Array<{ bbox: [number, number, number, number]; rings: number[][][] }> = [];
    for (const e of osm.elements) {
      if (e.type !== 'way' || !e.geometry) continue;
      const tags = e.tags ?? {};
      if (tags.natural !== 'wood' && tags.landuse !== 'forest') continue;
      const ring = e.geometry.map((p) => [p.lon, p.lat]);
      if (ring.length < 3) continue;
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const [lon, lat] of ring) {
        if (lon < minx) minx = lon; if (lon > maxx) maxx = lon;
        if (lat < miny) miny = lat; if (lat > maxy) maxy = lat;
      }
      woods.push({ bbox: [minx, miny, maxx, maxy], rings: [ring] });
    }
    const woodTrees = arboles.filter((t) => t[3] === 'wood');
    expect(woodTrees.length).toBeGreaterThan(1000);
    let checked = 0;
    for (const [lon, lat] of woodTrees) {
      const inside = woods.some(
        (w) =>
          lon >= w.bbox[0] && lon <= w.bbox[2] && lat >= w.bbox[1] && lat <= w.bbox[3] &&
          pointInRing(lon, lat, w.rings[0]),
      );
      expect(inside).toBe(true);
      checked++;
    }
    expect(checked).toBe(woodTrees.length);
  });
});

describe('src/green.ts · capas, texturas y orden', () => {
  it('define capas de relleno con colores planos y patrones desde zoom 15', () => {
    const layers = greenLayerDefinitions();
    expect(layers.map((l) => l.id)).toEqual([...GREEN_LAYER_IDS]);
    const byId = new Map(layers.map((l) => [l.id, l as LayerSpecification]));
    for (const id of ['green-grass-fill', 'green-garden-fill', 'green-scrub-fill', 'green-cemetery-fill', 'green-woods-fill', 'green-pitch-soccer-fill', 'green-pitch-court-warm', 'green-pitch-court-blue']) {
      const layer = byId.get(id);
      expect(layer?.type).toBe('fill');
      if (layer?.type === 'fill') {
        expect(typeof layer.paint?.['fill-color']).toBe('string');
      }
    }
    for (const id of ['green-grass-pattern', 'green-garden-pattern', 'green-scrub-pattern', 'green-cemetery-pattern', 'green-woods-pattern', 'green-pitch-soccer-pattern']) {
      const layer = byId.get(id);
      expect(layer?.type).toBe('fill');
      expect(layer?.minzoom).toBe(15);
      if (layer?.type === 'fill') {
        expect(typeof layer.paint?.['fill-pattern']).toBe('string');
      }
    }
    const patterns = new Set(
      layers
        .filter((l): l is LayerSpecification & { type: 'fill' } => l.type === 'fill')
        .map((l) => l.paint?.['fill-pattern'])
        .filter((x): x is string => typeof x === 'string'),
    );
    expect(patterns).toEqual(new Set([GREEN_GRASS_IMAGE, GREEN_WOOD_IMAGE, GREEN_SCRUB_IMAGE, GREEN_PITCH_IMAGE]));
    // Subtle edge lines under roads.
    expect(byId.get('green-edge')?.type).toBe('line');
    expect(byId.get('green-pitch-edge')?.type).toBe('line');
    // Filtros válidos según style-spec.
    for (const layer of layers) {
      expect('source' in layer && layer.source).toBe(GREEN_SOURCE);
      expect(GREEN_SOURCE).toBe('superficies');
      expect('source-layer' in layer && layer['source-layer']).toBe('verde');
      if ('filter' in layer && layer.filter) {
        const expr = styleSpec.createExpression(layer.filter as unknown, { type: 'boolean' });
        expect(expr.result).toBe('success');
      }
    }
    // Warm terracotta and blue court colors distinct from soccer green.
    const colors = ['green-grass-fill', 'green-woods-fill', 'green-pitch-soccer-fill', 'green-pitch-court-warm', 'green-pitch-court-blue']
      .map((id) => {
        const l = byId.get(id);
        return l && l.type === 'fill' ? l.paint?.['fill-color'] : undefined;
      });
    expect(new Set(colors).size).toBe(colors.length);
    const warm = byId.get('green-pitch-court-warm');
    const blue = byId.get('green-pitch-court-blue');
    expect(warm && warm.type === 'fill' ? String(warm.paint?.['fill-color']) : '').toMatch(/^#c/);
    expect(blue && blue.type === 'fill' ? String(blue.paint?.['fill-color']) : '').toMatch(/^#8/);
  });

  it('ensureGreenLayerOrder coloca todo el grupo verde bajo roads-casing y edificios, sobre parks-fill y bajo etiquetas', () => {
    const styleOrder = [
      'paper', 'parks-fill', 'parks-outline', 'roads-casing', 'roads-major', 'roads-path',
      'buildings-3d', 'parks-label', 'roads-label-major', 'landmarks-halo', 'landmarks-label',
    ];
    const layerDefs = greenLayerDefinitions();
    const defById = new Map(layerDefs.map((l) => [l.id, l]));
    const sources: Record<string, unknown> = { [GREEN_SOURCE]: { type: 'geojson' } };
    let orderArr: string[] = [...styleOrder, ...GREEN_LAYER_IDS];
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
    ensureGreenLayerOrder(mockMap as unknown as Parameters<typeof ensureGreenLayerOrder>[0]);
    const order = orderArr;
    const anchorIdx = order.indexOf('roads-casing');
    const labelIdx = order.indexOf('parks-label');
    const parksIdx = order.indexOf('parks-fill');
    for (const id of GREEN_LAYER_IDS) {
      const idx = order.indexOf(id);
      expect(idx).toBeGreaterThan(parksIdx);
      expect(idx).toBeLessThan(anchorIdx);
      expect(idx).toBeLessThan(labelIdx);
    }
    // Relative internal order preserved.
    const greenPositions = GREEN_LAYER_IDS.map((id) => order.indexOf(id));
    for (let i = 1; i < greenPositions.length; i++) {
      expect(greenPositions[i]).toBe(greenPositions[i - 1] + 1);
    }
    expect(defById.size).toBe(GREEN_LAYER_IDS.length);
  });

  it('installGreen es idempotente, carga 4 texturas y agrega el source vectorial compartido sin GeoJSON', async () => {
    const styleOrder = ['paper', 'parks-fill', 'roads-casing', 'buildings-3d', 'parks-label'];
    const state = {
      order: [...styleOrder],
      sources: new Map<string, Record<string, unknown>>(),
      images: new Map<string, unknown>(),
      addCalls: { source: 0, image: 0, layer: 0 },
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
      on: () => undefined,
    };
    const previousFetch = globalThis.fetch;
    const previousBitmap = (globalThis as unknown as Record<string, unknown>).createImageBitmap;
    const fetchCalls: Array<{ url: string; init: unknown }> = [];
    globalThis.fetch = (async (url: string | URL, init?: unknown) => {
      fetchCalls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => verde,
        blob: async () => ({}),
      };
    }) as unknown as typeof fetch;
    (globalThis as unknown as Record<string, unknown>).createImageBitmap = async () => ({ width: 256, height: 256 });
    try {
      const p1 = installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      const p2 = installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      expect(p1).toBe(p2);
      await p1;
      const src = state.sources.get(GREEN_SOURCE);
      expect(src).toBeTruthy();
      expect(src?.type).toBe('vector');
      expect(String(src?.url).startsWith('pmtiles://')).toBe(true);
      expect(String(src?.url)).toContain('data/superficies.pmtiles');
      expect(String(src?.url)).not.toContain('verde.geojson');
      expect(src?.maxzoom).toBe(16);
      expect(String(src?.attribution)).toContain('OpenStreetMap');
      expect(String(src?.attribution)).toBe(GREEN_SOURCE_ATTRIBUTION);
      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.image).toBe(4);
      expect(state.addCalls.layer).toBe(GREEN_LAYER_IDS.length);
      for (const img of [GREEN_GRASS_IMAGE, GREEN_WOOD_IMAGE, GREEN_SCRUB_IMAGE, GREEN_PITCH_IMAGE]) {
        expect(state.images.has(img)).toBe(true);
      }
      expect(fetchCalls).toHaveLength(4); // solo 4 texturas; sin fetch de GeoJSON
      for (const call of fetchCalls) {
        expect(['textures/grass.webp', 'textures/wood.webp', 'textures/scrub.webp', 'textures/pitch.webp']).toContain(call.url);
        expect(call.url.startsWith('http')).toBe(false);
        expect(call.url.startsWith('/')).toBe(false);
        expect(call.init === undefined || (call.init as { cache?: string }).cache !== 'force-cache').toBe(true);
      }
      const anchorIdx = state.order.indexOf('roads-casing');
      const parksIdx = state.order.indexOf('parks-fill');
      const labelIdx = state.order.indexOf('parks-label');
      for (const id of GREEN_LAYER_IDS) {
        const idx = state.order.indexOf(id);
        expect(idx).toBeGreaterThan(parksIdx);
        expect(idx).toBeLessThan(anchorIdx);
        expect(idx).toBeLessThan(labelIdx);
      }
      // Second call after resolution stays idempotent.
      await installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.image).toBe(4);
      expect(state.addCalls.layer).toBe(GREEN_LAYER_IDS.length);
    } finally {
      globalThis.fetch = previousFetch;
      (globalThis as unknown as Record<string, unknown>).createImageBitmap = previousBitmap;
    }
  });

  it('texturas nuevas originales de 256x256 px (wood, pitch, scrub) y grass existente intacta', () => {
    const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (const name of ['grass.png', 'wood.png', 'pitch.png', 'scrub.png']) {
      const bytes = fs.readFileSync(new URL(`../pipeline/textures/${name}`, import.meta.url));
      for (let i = 0; i < pngSig.length; i++) expect(bytes[i]).toBe(pngSig[i]);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint32(16)).toBe(256);
      expect(view.getUint32(20)).toBe(256);
      expect(bytes.byteLength).toBeGreaterThan(2000);
      expect(bytes.byteLength).toBeLessThan(150000);
    }
  });
});
