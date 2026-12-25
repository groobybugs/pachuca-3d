import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GREEN_LAYER_IDS,
  GREEN_SOURCE,
  ensureGreenLayerOrder,
  greenLayerDefinitions,
  installGreen,
} from '../src/green';
import {
  GROUND_LAYER_IDS,
  GROUND_SOURCE,
  GROUND_STALL_MINZOOM,
  ensureGroundLayerOrder,
  groundLayerDefinitions,
  installGround,
} from '../src/ground';
import { cityLayerDefinitions } from '../src/style';
import type { LayerSpecification } from 'maplibre-gl';

// Node APIs are accessed at runtime with local typing (tsconfig only includes vite/client).
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as {
  readFileSync: (p: string | URL) => Uint8Array;
  existsSync: (p: string | URL) => boolean;
};
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as {
  gunzipSync: (b: Uint8Array) => Uint8Array;
};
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
    getHeader(): Promise<{
      minZoom: number;
      maxZoom: number;
      tileType: number;
      tileCompression: number;
      tileDataOffset: number;
      tileDataLength: number;
      numAddressedTiles: number;
    }>;
    getZxy(z: number, x: number, y: number): Promise<{ data: Uint8Array } | undefined>;
  };
};
const vtMod = mlRequire('@mapbox/vector-tile') as {
  VectorTile: new (pbf: unknown) => {
    layers: Record<string, { length: number; feature: (i: number) => { toGeoJSON: (x: number, y: number, z: number) => GeoJSONFeature } }>;
  };
};
const PbfMod = (mlRequire('pbf') as { default: new (buf: Uint8Array) => unknown }).default;

interface GeoJSONFeature {
  type: string;
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: unknown };
}
interface SourceCollection {
  type: string;
  features: GeoJSONFeature[];
}

const MAX_TILE_GZIP_BYTES = 40_000;
const LAT0 = 20.1175;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110540;

const verdeUrl = new URL('../pipeline/data/verde.geojson', import.meta.url);
const suelosUrl = new URL('../pipeline/data/suelos.geojson', import.meta.url);
const pmtilesUrl = new URL('../public/data/superficies.pmtiles', import.meta.url);
const verde = JSON.parse(new TextDecoder().decode(fs.readFileSync(verdeUrl))) as SourceCollection;
const suelos = JSON.parse(new TextDecoder().decode(fs.readFileSync(suelosUrl))) as SourceCollection;

function ringAreaM2(ring: number[][]): number {
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a) / 2;
}

function polygonAreaM2(rings: number[][][]): number {
  let area = ringAreaM2(rings[0].map(([x, y]) => [x * KX, y * KY]));
  for (let h = 1; h < rings.length; h++) {
    area -= ringAreaM2(rings[h].map(([x, y]) => [x * KX, y * KY]));
  }
  return area;
}

function featurePolygons(f: GeoJSONFeature): number[][][][] {
  if (f.geometry.type === 'Polygon') return [f.geometry.coordinates as number[][][]];
  if (f.geometry.type === 'MultiPolygon') return f.geometry.coordinates as number[][][][];
  return [];
}

function featureAreaM2(f: GeoJSONFeature): number {
  return featurePolygons(f).reduce((sum, rings) => sum + polygonAreaM2(rings), 0);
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

function pointInRings(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings[0] || !pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

function pointInFeature(lon: number, lat: number, polys: number[][][][]): boolean {
  return polys.some((rings) => pointInRings(lon, lat, rings));
}

function distToSegMeters(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const x = px * KX, y = py * KY;
  const x1 = ax * KX, y1 = ay * KY, x2 = bx * KX, y2 = by * KY;
  const dx = x2 - x1, dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / l2)) : 0;
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

function boundaryClearanceM(lon: number, lat: number, polys: number[][][][]): number {
  let best = Infinity;
  for (const rings of polys) {
    for (const ring of rings) {
      for (let i = 0; i < ring.length - 1; i++) {
        const d = distToSegMeters(lon, lat, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

/** Deterministic interior sample points away from the boundary (> quantization step). */
function interiorSamples(f: GeoJSONFeature): Array<[number, number]> {
  const polys = featurePolygons(f);
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const rings of polys) {
    for (const [lon, lat] of rings[0]) {
      if (lon < minx) minx = lon;
      if (lon > maxx) maxx = lon;
      if (lat < miny) miny = lat;
      if (lat > maxy) maxy = lat;
    }
  }
  const candidates: Array<{ pt: [number, number]; clear: number }> = [];
  const N = 14;
  for (let i = 1; i < N; i++) {
    for (let j = 1; j < N; j++) {
      const lon = minx + ((maxx - minx) * i) / N;
      const lat = miny + ((maxy - miny) * j) / N;
      if (!pointInFeature(lon, lat, polys)) continue;
      candidates.push({ pt: [lon, lat], clear: boundaryClearanceM(lon, lat, polys) });
    }
  }
  candidates.sort((a, b) => b.clear - a.clear);
  // Horizontal chord midpoints guarantee interior candidates even for thin/sliver polygons.
  for (const rings of polys) {
    const ext = rings[0];
    const ys: number[] = [];
    const nV = ext.length - 1;
    for (let i = 0; i < nV; i++) {
      const yA = ext[i][1], yB = ext[(i + 1) % nV][1];
      if (yA !== yB) ys.push((yA + yB) / 2);
    }
    ys.sort((a, b) => a - b);
    const step = Math.max(1, Math.floor(ys.length / 80));
    for (let yi = 0; yi < ys.length; yi += step) {
      const y = ys[yi];
      const xs: number[] = [];
      for (let i = 0, j = ext.length - 1; i < ext.length; j = i++) {
        const xi = ext[i][0], yi0 = ext[i][1];
        const xj = ext[j][0], yj0 = ext[j][1];
        if ((yi0 <= y && yj0 > y) || (yj0 <= y && yi0 > y)) {
          xs.push(xi + ((y - yi0) * (xj - xi)) / (yj0 - yi0));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (const t of [0.5, 0.25, 0.75]) {
          const lon = xs[k] + (xs[k + 1] - xs[k]) * t;
          if (pointInFeature(lon, y, polys)) {
            candidates.push({ pt: [lon, y], clear: boundaryClearanceM(lon, y, polys) });
          }
        }
      }
    }
  }
  candidates.sort((a, b) => b.clear - a.clear);
  if (candidates.length === 0) return [];
  const cutoff = Math.max(0.25, candidates[0].clear * 0.35);
  const picked = candidates.filter((c) => c.clear >= cutoff).slice(0, 4).map((c) => c.pt);
  return picked.length > 0 ? picked : [candidates[0].pt];
}

function lonToTileX(lon: number, z: number): number {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}
function latToTileY(lat: number, z: number): number {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * 2 ** z);
}

interface DecodedPoly {
  layer: string;
  kind: string;
  sport: string | undefined;
  bbox: [number, number, number, number];
  polys: number[][][][];
}

const grid = new Map<string, DecodedPoly[]>();
const GRID_CELL = 0.004;
function gridKey(gx: number, gy: number): string {
  return `${gx},${gy}`;
}
function indexDecoded(d: DecodedPoly): void {
  const [w, s, e, n] = d.bbox;
  for (let gx = Math.floor(w / GRID_CELL); gx <= Math.floor(e / GRID_CELL); gx++) {
    for (let gy = Math.floor(s / GRID_CELL); gy <= Math.floor(n / GRID_CELL); gy++) {
      const k = gridKey(gx, gy);
      const arr = grid.get(k);
      if (arr) arr.push(d);
      else grid.set(k, [d]);
    }
  }
}

let header: Awaited<ReturnType<InstanceType<typeof pmtilesMod.PMTiles>['getHeader']>>;
let tilesChecked = 0;
let maxStoredGzipBytes = 0;
let maxStoredGzipZxy: [number, number, number] | null = null;
const zoomsSeen = new Set<number>();
const layerNamesSeen = new Set<string>();
const kindsByLayer: Record<string, Set<string>> = {};
const z16Features: Array<{ layer: string; props: Record<string, unknown> }> = [];
const z16PolyCountByKind = new Map<string, number>();
let trackLaneByZoom: Record<number, number> = {};
let stallByZoom: Record<number, number> = {};

beforeAll(async () => {
  const raw = fs.readFileSync(pmtilesUrl);
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  let slices: Array<[number, number]> = [];
  const source = {
    getKey: () => 'superficies.pmtiles-test',
    getBytes: async (off: number, len: number) => {
      slices.push([off, len]);
      return { data: data.slice(off, off + len) };
    },
  };
  const decompress = async (buf: ArrayBuffer) => {
    const gz = zlib.gunzipSync(new Uint8Array(buf));
    return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer;
  };
  const archive = new pmtilesMod.PMTiles(source, undefined, decompress);
  header = await archive.getHeader();

  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const f of [...verde.features, ...suelos.features]) {
    const polys = featurePolygons(f);
    for (const rings of polys) {
      for (const [lon, lat] of rings[0]) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }
  // Line features (track_lane) also contribute coordinates.
  for (const f of suelos.features) {
    if (f.geometry.type !== 'LineString' && f.geometry.type !== 'MultiLineString') continue;
    const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates as number[][]] : (f.geometry.coordinates as number[][][]);
    for (const line of lines) {
      for (const [lon, lat] of line) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }

  trackLaneByZoom = {};
  stallByZoom = {};
  const tileDataEnd = header.tileDataOffset + header.tileDataLength;
  for (let z = 12; z <= 16; z++) {
    const x0 = lonToTileX(minLon - 0.004, z), x1 = lonToTileX(maxLon + 0.004, z);
    const y0 = latToTileY(maxLat + 0.004, z), y1 = latToTileY(minLat - 0.004, z);
    trackLaneByZoom[z] = 0;
    stallByZoom[z] = 0;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        slices = [];
        const tile = await archive.getZxy(z, x, y);
        if (!tile) continue;
        tilesChecked++;
        zoomsSeen.add(z);
        const tileSlices = slices.filter(([off, len]) => off >= header.tileDataOffset && off + len <= tileDataEnd);
        expect(tileSlices.length).toBe(1);
        const storedBytes = tileSlices[0][1];
        if (storedBytes > maxStoredGzipBytes) {
          maxStoredGzipBytes = storedBytes;
          maxStoredGzipZxy = [z, x, y];
        }
        expect(storedBytes).toBeLessThan(MAX_TILE_GZIP_BYTES);
        expect(tile.data.byteLength).toBeGreaterThan(0);

        const vt = new vtMod.VectorTile(new PbfMod(tile.data));
        expect(Object.keys(vt.layers).length).toBeGreaterThan(0);
        for (const lname of Object.keys(vt.layers)) {
          layerNamesSeen.add(lname);
          if (!kindsByLayer[lname]) kindsByLayer[lname] = new Set<string>();
          const layer = vt.layers[lname];
          for (let fi = 0; fi < layer.length; fi++) {
            const feat = layer.feature(fi);
            const gj = feat.toGeoJSON(x, y, z);
            const props = (gj.properties ?? {}) as Record<string, unknown>;
            for (const k of Object.keys(props)) {
              expect(['kind', 'sport']).toContain(k);
            }
            const kind = String(props.kind);
            kindsByLayer[lname].add(kind);
            if (kind === 'track_lane') trackLaneByZoom[z]++;
            if (kind === 'stall') stallByZoom[z]++;
            if (z === 16) {
              z16Features.push({ layer: lname, props });
              const polys = featurePolygons(gj);
              if (polys.length > 0) {
                const bkey = `${lname}|${kind}`;
                z16PolyCountByKind.set(bkey, (z16PolyCountByKind.get(bkey) ?? 0) + 1);
                const dp: DecodedPoly = {
                  layer: lname,
                  kind,
                  sport: props.sport === undefined ? undefined : String(props.sport),
                  bbox: [0, 0, 0, 0],
                  polys,
                };
                let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
                for (const rings of polys) {
                  for (const [lon, lat] of rings[0]) {
                    if (lon < w) w = lon;
                    if (lon > e) e = lon;
                    if (lat < s) s = lat;
                    if (lat > n) n = lat;
                  }
                }
                dp.bbox = [w, s, e, n];
                indexDecoded(dp);
              }
            }
          }
        }
      }
    }
  }
});

afterAll(() => {
  grid.clear();
});

describe('superficies.pmtiles · teselas vectoriales compartidas verde y suelos', () => {
  it('mueve los GeoJSON fuente a pipeline/data y los saca de public/data', () => {
    expect(fs.existsSync(verdeUrl)).toBe(true);
    expect(fs.existsSync(suelosUrl)).toBe(true);
    expect(fs.existsSync(new URL('../public/data/verde.geojson', import.meta.url))).toBe(false);
    expect(fs.existsSync(new URL('../public/data/suelos.geojson', import.meta.url))).toBe(false);
    expect(fs.existsSync(pmtilesUrl)).toBe(true);
  });

  it('PMTiles v3 MVT gzip con minzoom 12, maxzoom 16, capas verde/suelos y toda tesela < 40 KB gzip', () => {
    expect(header.minZoom).toBe(12);
    expect(header.maxZoom).toBe(16);
    expect(header.tileType).toBe(1); // MVT
    expect(header.tileCompression).toBe(2); // GZIP
    expect(tilesChecked).toBeGreaterThan(400);
    expect(tilesChecked).toBe(header.numAddressedTiles);
    expect([...zoomsSeen].sort()).toEqual([12, 13, 14, 15, 16]);
    expect([...layerNamesSeen].sort()).toEqual(['suelos', 'verde']);
    expect(maxStoredGzipBytes).toBeLessThan(MAX_TILE_GZIP_BYTES);
    expect(maxStoredGzipZxy).not.toBeNull();
  });

  it('propiedades solo kind/sport y omisión por zoom mínimo del estilo (track_lane z15, stall solo en z16)', () => {
    const verdeKinds = new Set(verde.features.map((f) => String(f.properties.kind)));
    const suelosKinds = new Set(suelos.features.map((f) => String(f.properties.kind)));
    for (const k of kindsByLayer.verde) expect(verdeKinds.has(k)).toBe(true);
    for (const k of kindsByLayer.suelos) expect(suelosKinds.has(k)).toBe(true);

    // Kinds con fill sin minzoom presentes desde z12..z16 (verificado en z12 vía muestra).
    expect(kindsByLayer.verde.size).toBe(verdeKinds.size);
    expect(trackLaneByZoom[12]).toBe(0);
    expect(trackLaneByZoom[13]).toBe(0);
    expect(trackLaneByZoom[14]).toBe(0);
    expect(trackLaneByZoom[15]).toBeGreaterThan(0);
    expect(trackLaneByZoom[16]).toBeGreaterThan(0);
    for (const z of [12, 13, 14, 15]) expect(stallByZoom[z]).toBe(0);
    // La capa empieza en z17 y se dibuja sobreescalando la tesela z16: ahí deben estar.
    expect(stallByZoom[16]).toBeGreaterThan(0);
    expect(GROUND_STALL_MINZOOM).toBe(17);
  });

  it('cada feature poligonal > 20 m² de ambos GeoJSON está presente en z16 con kind y sport coincidentes', () => {
    let checked = 0;
    let verdeChecked = 0;
    let suelosChecked = 0;
    for (const [layerName, coll] of [
      ['verde', verde],
      ['suelos', suelos],
    ] as const) {
      for (const f of coll.features) {
        if (f.geometry.type !== 'Polygon' && f.geometry.type !== 'MultiPolygon') continue;
        const area = featureAreaM2(f);
        if (area <= 20) continue;
        checked++;
        if (layerName === 'verde') verdeChecked++;
        else suelosChecked++;

        const kind = String(f.properties.kind);
        const sport = f.properties.sport === undefined ? undefined : String(f.properties.sport);
        expect(z16PolyCountByKind.get(`${layerName}|${kind}`) ?? 0).toBeGreaterThan(0);

        const samples = interiorSamples(f);
        expect(samples.length).toBeGreaterThan(0);

        // Unión de polígonos z16 con mismo layer + kind + sport (índice espacial).
        const seen = new Set<DecodedPoly>();
        const matching: DecodedPoly[] = [];
        for (const [ptLon, ptLat] of samples) {
          const gx = Math.floor(ptLon / GRID_CELL), gy = Math.floor(ptLat / GRID_CELL);
          for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (const dp of grid.get(gridKey(gx + dx, gy + dy)) ?? []) {
                if (seen.has(dp)) continue;
                seen.add(dp);
                if (dp.layer === layerName && dp.kind === kind && dp.sport === sport) matching.push(dp);
              }
            }
          }
        }
        expect(matching.length).toBeGreaterThan(0);
        for (const [lon, lat] of samples) {
          const covered = matching.some((dp) => {
            if (lon < dp.bbox[0] || lon > dp.bbox[2] || lat < dp.bbox[1] || lat > dp.bbox[3]) return false;
            return pointInFeature(lon, lat, dp.polys);
          });
          expect(covered).toBe(true);
        }
      }
    }
    expect(checked).toBeGreaterThan(2000);
    expect(verdeChecked).toBeGreaterThan(1500);
    expect(suelosChecked).toBeGreaterThan(450);
    expect(z16Features.length).toBeGreaterThan(1000);
  });
});

describe('src/green.ts y src/ground.ts · source compartido, source-layer y orden idempotente', () => {
  it('todas las capas usan el source "superficies" y source-layer verde o suelos con zooms intactos', () => {
    expect(GREEN_SOURCE).toBe('superficies');
    expect(GROUND_SOURCE).toBe('superficies');
    const gl = greenLayerDefinitions();
    const sl = groundLayerDefinitions();
    expect(gl.map((l) => l.id)).toEqual([...GREEN_LAYER_IDS]);
    expect(sl.map((l) => l.id)).toEqual([...GROUND_LAYER_IDS]);
    for (const l of gl) {
      expect('source' in l && l.source).toBe('superficies');
      expect('source-layer' in l && l['source-layer']).toBe('verde');
    }
    for (const l of sl) {
      expect('source' in l && l.source).toBe('superficies');
      expect('source-layer' in l && l['source-layer']).toBe('suelos');
    }
    const minzoomOf = (layers: LayerSpecification[], id: string) => layers.find((l) => l.id === id)?.minzoom;
    expect(minzoomOf(gl, 'green-grass-pattern')).toBe(15);
    expect(minzoomOf(gl, 'green-pitch-soccer-pattern')).toBe(15);
    expect(minzoomOf(sl, 'ground-playground-pattern')).toBe(14);
    expect(minzoomOf(sl, 'ground-square-pattern')).toBe(14);
    expect(minzoomOf(sl, 'ground-parking-pattern')).toBe(15);
    expect(minzoomOf(sl, 'ground-track-lane-lines')).toBe(15);
    expect(minzoomOf(sl, 'ground-stall-lines')).toBe(17);
  });

  it('installGreen + installGround comparten una sola source, no piden GeoJSON y conservan orden base', async () => {
    const baseOrder = cityLayerDefinitions().map((l) => l.id);
    const state = {
      order: [...baseOrder],
      sources: new Map<string, Record<string, unknown>>(),
      images: new Map<string, unknown>(),
      layers: new Map<string, LayerSpecification>(),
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
      addLayer: (layer: LayerSpecification, before?: string) => {
        state.addCalls.layer++;
        state.layers.set(layer.id, layer);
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
      return { ok: true, status: 200, blob: async () => ({}), json: async () => ({}) };
    }) as unknown as typeof fetch;
    (globalThis as unknown as Record<string, unknown>).createImageBitmap = async () => ({ width: 256, height: 256 });

    try {
      const g1 = installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      const g2 = installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      const s1 = installGround(mockMap as unknown as Parameters<typeof installGround>[0]);
      const s2 = installGround(mockMap as unknown as Parameters<typeof installGround>[0]);
      expect(g1).toBe(g2);
      expect(s1).toBe(s2);
      await Promise.all([g1, s1]);
      await installGreen(mockMap as unknown as Parameters<typeof installGreen>[0]);
      await installGround(mockMap as unknown as Parameters<typeof installGround>[0]);

      expect(state.addCalls.source).toBe(1); // una sola source compartida
      expect(state.sources.size).toBe(1);
      const src = state.sources.get('superficies');
      expect(src?.type).toBe('vector');
      expect(src?.maxzoom).toBe(16);
      expect(String(src?.url).startsWith('pmtiles://')).toBe(true);
      expect(String(src?.url)).toContain('data/superficies.pmtiles');
      expect(state.addCalls.image).toBe(7);
      expect(state.addCalls.layer).toBe(GREEN_LAYER_IDS.length + GROUND_LAYER_IDS.length);
      expect(fetchCalls).toHaveLength(7); // 4 texturas verde + 3 texturas ground, cero GeoJSON
      for (const call of fetchCalls) {
        expect(call.url.startsWith('textures/')).toBe(true);
        expect(call.url.endsWith('.webp')).toBe(true);
        expect(call.url).not.toContain('.geojson');
        expect(call.url.startsWith('http')).toBe(false);
        expect(call.url.startsWith('/')).toBe(false);
        expect(call.init === undefined || (call.init as { cache?: string }).cache !== 'force-cache').toBe(true);
      }
      for (const id of GREEN_LAYER_IDS) {
        const lyr = state.layers.get(id) as ({ source?: string; 'source-layer'?: string } | undefined);
        expect(lyr?.source).toBe('superficies');
        expect(lyr?.['source-layer']).toBe('verde');
      }
      for (const id of GROUND_LAYER_IDS) {
        const lyr = state.layers.get(id) as ({ source?: string; 'source-layer'?: string } | undefined);
        expect(lyr?.source).toBe('superficies');
        expect(lyr?.['source-layer']).toBe('suelos');
      }

      const checkOrder = () => {
        const baseFiltered = state.order.filter((id) => baseOrder.includes(id));
        expect(baseFiltered).toEqual(baseOrder);

        const groundPositions = GROUND_LAYER_IDS.map((id) => state.order.indexOf(id));
        for (const p of groundPositions) expect(p).toBeGreaterThanOrEqual(0);
        for (let i = 1; i < groundPositions.length; i++) {
          expect(groundPositions[i]).toBe(groundPositions[i - 1] + 1);
        }
        const parksIdx = state.order.indexOf('parks-outline');
        const roadsPathIdx = state.order.indexOf('roads-path');
        const buildingsIdx = state.order.indexOf('buildings-3d');
        expect(groundPositions[0]).toBeGreaterThan(parksIdx);
        expect(groundPositions[groundPositions.length - 1]).toBeLessThan(roadsPathIdx);
        expect(groundPositions[groundPositions.length - 1]).toBeLessThan(buildingsIdx);

        const greenPositions = GREEN_LAYER_IDS.map((id) => state.order.indexOf(id));
        for (const p of greenPositions) expect(p).toBeGreaterThanOrEqual(0);
        for (let i = 1; i < greenPositions.length; i++) {
          expect(greenPositions[i]).toBe(greenPositions[i - 1] + 1);
        }
        const parksFillIdx = state.order.indexOf('parks-fill');
        const roadsCasingIdx = state.order.indexOf('roads-casing');
        const labelIdx = state.order.indexOf('parks-label');
        expect(greenPositions[0]).toBeGreaterThan(parksFillIdx);
        expect(greenPositions[greenPositions.length - 1]).toBeLessThan(roadsCasingIdx);
        expect(greenPositions[greenPositions.length - 1]).toBeLessThan(labelIdx);
      };
      checkOrder();

      for (const h of state.handlers) h();
      await new Promise((resolve) => setTimeout(resolve, 0));
      checkOrder();

      ensureGreenLayerOrder(mockMap as unknown as Parameters<typeof ensureGreenLayerOrder>[0]);
      ensureGroundLayerOrder(mockMap as unknown as Parameters<typeof ensureGroundLayerOrder>[0]);
      checkOrder();
    } finally {
      globalThis.fetch = previousFetch;
      if (previousBitmap === undefined) delete (globalThis as unknown as Record<string, unknown>).createImageBitmap;
      else (globalThis as unknown as Record<string, unknown>).createImageBitmap = previousBitmap;
    }
  });
});
