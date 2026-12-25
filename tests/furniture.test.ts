import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PILOT_BBOX } from '../src/data';
import {
  FURNITURE_DATA_URL,
  FURNITURE_ELEVATION_EPSILON,
  FURNITURE_LAYER_ID,
  FURNITURE_MIN_ZOOM,
  FURNITURE_RADIUS_M,
  FURNITURE_REFILL_M,
  Furniture3DLayer,
  shouldRenderFurniture,
} from '../src/furniture';
import {
  FURNITURE_TRIANGLE_MAX,
  FURNITURE_TYPES,
  buildBenchGeometry,
  buildBusShelterGeometry,
  buildFountainGeometry,
  buildLampPostGeometry,
  buildMemorialGeometry,
  buildTrafficLightGeometry,
  furnitureYawRadians,
  geometryMinY,
  geometryTriangles,
  parseFurniture,
  type FurnitureType,
} from '../src/furnitureGeometry';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as {
  readFileSync: (p: string | URL) => Uint8Array;
};
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as { gunzipSync: (b: Uint8Array) => Uint8Array };
type NodeRequire = ((id: string) => unknown) & { resolve: (id: string) => string };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as { createRequire: (url: string) => NodeRequire };
const mlRequire = moduleMod.createRequire(moduleMod.createRequire(import.meta.url).resolve('maplibre-gl/package.json'));
const pmtilesMod = (await import('pmtiles')) as {
  PMTiles: new (
    source: { getKey(): string; getBytes(off: number, len: number): Promise<{ data: ArrayBuffer }> },
    cache?: unknown,
    decompress?: unknown,
  ) => {
    getZxy(z: number, x: number, y: number): Promise<{ data: Uint8Array } | undefined>;
  };
};
const vtMod = mlRequire('@mapbox/vector-tile') as {
  VectorTile: new (pbf: unknown) => {
    layers: Record<
      string,
      {
        length: number;
        feature: (i: number) => {
          toGeoJSON: (x: number, y: number, z: number) => {
            geometry: { type: string; coordinates: number[][][] | number[][][][] };
          };
        };
      }
    >;
  };
};
const PbfMod = (mlRequire('pbf') as { default: new (buf: Uint8Array) => unknown }).default;

function classify(tags: Record<string, unknown>): FurnitureType | null {
  if (tags.highway === 'traffic_signals') return 'traffic_signals';
  if (tags.highway === 'bus_stop') return 'bus_stop';
  if (tags.highway === 'street_lamp') return 'street_lamp';
  if (tags.amenity === 'bench') return 'bench';
  if (tags.amenity === 'fountain') return 'fountain';
  if (tags.historic === 'memorial') return 'memorial';
  if (tags.historic === 'monument') return 'monument';
  return null;
}

const osm = JSON.parse(
  new TextDecoder().decode(fs.readFileSync(new URL('../pipeline/source/osm_lugares.json', import.meta.url))),
) as {
  osm3s: { timestamp_osm_base: string };
  elements: Array<{ type: string; lon?: number; lat?: number; tags?: Record<string, unknown> }>;
};
const rawRows = JSON.parse(
  new TextDecoder().decode(fs.readFileSync(new URL('../public/data/mobiliario.json', import.meta.url))),
) as unknown[];
const furniture = parseFurniture(rawRows);

const sourceNodes: Array<{ type: FurnitureType; lon: number; lat: number }> = [];
for (const element of osm.elements) {
  if (element.type !== 'node' || !element.tags) continue;
  const type = classify(element.tags);
  if (!type) continue;
  if (typeof element.lon !== 'number' || typeof element.lat !== 'number') continue;
  if (!Number.isFinite(element.lon) || !Number.isFinite(element.lat)) continue;
  sourceNodes.push({ type, lon: element.lon, lat: element.lat });
}

function countTypes(types: Iterable<FurnitureType>): Record<FurnitureType, number> {
  const counts = {
    traffic_signals: 0,
    bus_stop: 0,
    street_lamp: 0,
    bench: 0,
    fountain: 0,
    memorial: 0,
    monument: 0,
  };
  for (const type of types) counts[type] += 1;
  return counts;
}

function distMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const latMid = ((lat1 + lat2) * 0.5 * Math.PI) / 180;
  const dx = ((lon2 - lon1) * Math.PI / 180) * 6378137 * Math.cos(latMid);
  const dy = ((lat2 - lat1) * Math.PI / 180) * 6378137;
  return Math.hypot(dx, dy);
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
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

interface BuildingEntry {
  bbox: [number, number, number, number];
  rings: number[][][];
}

const CELL = 0.002;
const buildingGrid = new Map<string, BuildingEntry[]>();

function addCell(gx: number, gy: number, entry: BuildingEntry): void {
  const key = `${gx},${gy}`;
  const arr = buildingGrid.get(key);
  if (arr) arr.push(entry);
  else buildingGrid.set(key, [entry]);
}

function insideAnyBuilding(lon: number, lat: number): boolean {
  const gx = Math.floor(lon / CELL);
  const gy = Math.floor(lat / CELL);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const arr = buildingGrid.get(`${gx + dx},${gy + dy}`);
      if (!arr) continue;
      for (const entry of arr) {
        if (lon < entry.bbox[0] || lon > entry.bbox[2] || lat < entry.bbox[1] || lat > entry.bbox[3]) continue;
        if (pointInPolygonCoords(lon, lat, entry.rings)) return true;
      }
    }
  }
  return false;
}

beforeAll(async () => {
  const raw = fs.readFileSync(new URL('../public/data/city.pmtiles', import.meta.url));
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const source = {
    getKey: () => 'city.pmtiles-furniture',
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
    if (!buildings) return;
    for (let fi = 0; fi < buildings.length; fi++) {
      const gj = buildings.feature(fi).toGeoJSON(x, y, z);
      const geom = gj.geometry;
      let polygons: number[][][][] = [];
      if (geom.type === 'Polygon') polygons = [geom.coordinates as number[][][]];
      else if (geom.type === 'MultiPolygon') polygons = geom.coordinates as number[][][][];
      for (const rings of polygons) {
        const first = rings[0];
        if (!first || first.length < 4) continue;
        let minx = Infinity;
        let miny = Infinity;
        let maxx = -Infinity;
        let maxy = -Infinity;
        for (const [lon, lat] of first) {
          if (lon < minx) minx = lon;
          if (lon > maxx) maxx = lon;
          if (lat < miny) miny = lat;
          if (lat > maxy) maxy = lat;
        }
        const entry: BuildingEntry = { bbox: [minx, miny, maxx, maxy], rings };
        for (let gx = Math.floor(minx / CELL); gx <= Math.floor(maxx / CELL); gx++) {
          for (let gy = Math.floor(miny / CELL); gy <= Math.floor(maxy / CELL); gy++) {
            addCell(gx, gy, entry);
          }
        }
      }
    }
  };
  let minLon = PILOT_BBOX[0];
  let minLat = PILOT_BBOX[1];
  let maxLon = PILOT_BBOX[2];
  let maxLat = PILOT_BBOX[3];
  for (const item of furniture) {
    if (item.lng < minLon) minLon = item.lng;
    if (item.lng > maxLon) maxLon = item.lng;
    if (item.lat < minLat) minLat = item.lat;
    if (item.lat > maxLat) maxLat = item.lat;
  }
  const z = 16;
  const n = 2 ** z;
  const tx = (lon: number) => Math.floor(((lon + 180) / 360) * n);
  const ty = (lat: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n);
  };
  const x0 = tx(minLon - 0.01);
  const x1 = tx(maxLon + 0.01);
  const y0 = ty(maxLat + 0.01);
  const y1 = ty(minLat - 0.01);
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      await tileAt(z, x, y);
    }
  }
}, 180000);

describe('mobiliario · nodos OSM reales', () => {
  it('cuenta cada tipo contra osm_lugares.json y conserva el orden', () => {
    expect(osm.osm3s.timestamp_osm_base).toBe('2026-12-25T02:54:49Z');
    expect(sourceNodes.length).toBe(658);
    expect(furniture.length).toBe(sourceNodes.length);
    expect(rawRows.length).toBe(sourceNodes.length);
    const expected = countTypes(sourceNodes.map((n) => n.type));
    const actual = countTypes(furniture.map((n) => n.type));
    expect(actual).toEqual(expected);
    expect(expected).toEqual({
      traffic_signals: 265,
      bus_stop: 342,
      street_lamp: 18,
      bench: 6,
      fountain: 4,
      memorial: 22,
      monument: 1,
    });
    let farMoves = 0;
    for (let i = 0; i < sourceNodes.length; i++) {
      expect(furniture[i].type).toBe(sourceNodes[i].type);
      expect(Array.isArray(rawRows[i])).toBe(true);
      expect((rawRows[i] as unknown[]).length).toBe(4);
      expect(furniture[i].heading).toBeGreaterThanOrEqual(0);
      expect(furniture[i].heading).toBeLessThan(360);
      const d = distMeters(sourceNodes[i].lon, sourceNodes[i].lat, furniture[i].lng, furniture[i].lat);
      if (furniture[i].type === 'traffic_signals' || furniture[i].type === 'bus_stop') {
        // Orilla de su calle (6 m) y, si ahí pasa otra, el hueco libre más cercano (14 m).
        expect(d).toBeLessThanOrEqual(20.05);
        if (d > 6.05) farMoves += 1;
      } else if (furniture[i].type === 'bench' || furniture[i].type === 'fountain') {
        expect(d).toBeLessThan(0.05);
      } else {
        expect(d).toBeLessThanOrEqual(40);
      }
    }
    expect(farMoves).toBeLessThan(sourceNodes.length * 0.5);
  });

  it('no deja ningún punto dentro de un edificio de city.pmtiles', () => {
    expect(buildingGrid.size).toBeGreaterThan(0);
    for (const item of furniture) {
      expect(insideAnyBuilding(item.lng, item.lat)).toBe(false);
    }
  });
});

describe('mobiliario · geometría low poly', () => {
  const builders = [
    ['traffic_signals', buildTrafficLightGeometry],
    ['bus_stop', buildBusShelterGeometry],
    ['street_lamp', buildLampPostGeometry],
    ['bench', buildBenchGeometry],
    ['fountain', buildFountainGeometry],
    ['memorial', buildMemorialGeometry],
  ] as const;

  it('cada malla queda bajo 260 triángulos, con base en y=0 y color por vértice', () => {
    expect(FURNITURE_TRIANGLE_MAX).toBe(260);
    for (const [, build] of builders) {
      const geo = build(THREE);
      const pos = geo.getAttribute('position');
      const nor = geo.getAttribute('normal');
      const col = geo.getAttribute('color');
      expect(geometryTriangles(geo)).toBeGreaterThan(0);
      expect(geometryTriangles(geo)).toBeLessThan(260);
      expect(geometryMinY(geo)).toBe(0);
      expect(col.count).toBe(pos.count);
      expect(nor.count).toBe(pos.count);
      expect(col.itemSize).toBe(3);
      for (let i = 0; i < pos.count; i++) {
        expect(pos.getY(i)).toBeGreaterThanOrEqual(0);
        const length = Math.hypot(nor.getX(i), nor.getY(i), nor.getZ(i));
        expect(length).toBeCloseTo(1, 4);
      }
      geo.dispose();
    }
  });

  it('el semáforo tiene rojo, ámbar y verde; la fuente tiene agua azul', () => {
    const signal = buildTrafficLightGeometry(THREE);
    const fountain = buildFountainGeometry(THREE);
    const has = (geo: THREE.BufferGeometry, pred: (r: number, g: number, b: number) => boolean) => {
      const col = geo.getAttribute('color');
      for (let i = 0; i < col.count; i++) {
        if (pred(col.getX(i), col.getY(i), col.getZ(i))) return true;
      }
      return false;
    };
    expect(has(signal, (r, g, b) => r > 0.6 && r > g * 2 && r > b * 2)).toBe(true);
    expect(has(signal, (r, g, b) => r > 0.6 && g > 0.35 && g < r && b < 0.3)).toBe(true);
    expect(has(signal, (r, g, b) => g > 0.4 && g > r * 1.4 && g > b)).toBe(true);
    expect(has(fountain, (r, g, b) => b > 0.55 && b > r && b > g)).toBe(true);
    expect(geometryMinY(buildBusShelterGeometry(THREE))).toBe(0);
    expect(geometryMinY(buildLampPostGeometry(THREE))).toBe(0);
    signal.dispose();
    fountain.dispose();
  });

  it('el rumbo 0 mira al norte en el marco Y-up de la capa', () => {
    expect(furnitureYawRadians(0)).toBeCloseTo(Math.PI, 6);
    expect(furnitureYawRadians(90)).toBeCloseTo(Math.PI / 2, 6);
    expect(furnitureYawRadians(180)).toBeCloseTo(0, 6);
  });
});

describe('mobiliario · capa', () => {
  it('exporta la capa, el zoom 16.5, el radio 900 m y la recarga a 100 m', () => {
    expect(FURNITURE_LAYER_ID).toBe('furniture-3d');
    expect(FURNITURE_MIN_ZOOM).toBe(16.5);
    expect(FURNITURE_RADIUS_M).toBe(900);
    expect(FURNITURE_REFILL_M).toBe(100);
    expect(FURNITURE_ELEVATION_EPSILON).toBe(0.05);
    expect(FURNITURE_DATA_URL).toBe('data/mobiliario.json');
    expect(FURNITURE_TYPES).toHaveLength(7);
    expect(typeof Furniture3DLayer).toBe('function');
    expect(shouldRenderFurniture({ ready: true, is3d: true, zoom: 16.5 })).toBe(true);
    expect(shouldRenderFurniture({ ready: true, is3d: true, zoom: 16.49 })).toBe(false);
    expect(shouldRenderFurniture({ ready: true, is3d: false, zoom: 18 })).toBe(false);
    expect(shouldRenderFurniture({ ready: false, is3d: true, zoom: 18 })).toBe(false);
  });

  it('carga three en diferido y no usa force-cache', () => {
    const src = new TextDecoder().decode(fs.readFileSync(new URL('../src/furniture.ts', import.meta.url)));
    const geo = new TextDecoder().decode(fs.readFileSync(new URL('../src/furnitureGeometry.ts', import.meta.url)));
    expect(src).toContain("import('three')");
    expect(src).not.toContain('force-cache');
    expect(src).toContain('data/mobiliario.json');
    expect(src).not.toMatch(/import\s+(?!type\b)[^;]*\sfrom\s+['"]three['"]/);
    expect(geo).not.toMatch(/import\s+(?!type\b)[^;]*\sfrom\s+['"]three['"]/);
    expect(src).toContain('InstancedMesh');
    expect(src).toContain('setMode3D');
  });
});
