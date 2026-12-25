import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  PARK_PROPS_DATA_URL,
  PARK_PROPS_LAYER_ID,
  PARK_PROPS_MIN_ZOOM,
  ParkProps3DLayer,
  shouldRenderParkProps,
} from '../src/parkProps';
import {
  PARK_PROP_TRIANGLE_MAX,
  PARK_PROP_TYPES,
  buildParkPropGeometry,
  geometryMinY,
  geometryTriangles,
  parseParkProps,
  type ParkPropType,
} from '../src/parkPropsGeometry';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as {
  readFileSync: (p: string | URL) => Uint8Array;
};

const EQUIP = new Set<ParkPropType>(['slide', 'swing', 'climber', 'seesaw']);

function classify(tags: Record<string, unknown>): string | null {
  if (tags.man_made === 'obelisk') return 'obelisk';
  if (tags.historic === 'wayside_cross') return 'cross';
  if (tags.amenity === 'fountain') return 'fountain';
  if (tags.leisure === 'playground') return 'playground';
  if (tags.leisure === 'fitness_station') return 'gym';
  if (tags.historic === 'memorial' || tags.historic === 'monument') return 'bust';
  return null;
}

function pointInRing(lon: number, lat: number, ring: Array<[number, number]>): boolean {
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

function polygonCentroid(ring: Array<[number, number]>): [number, number] {
  const closed =
    ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const pts = closed ? ring.slice(0, -1) : ring;
  // Shift to the vertex mean first. Shoelace on raw lon/lat loses the centroid
  // of a few-metre ring (cross products ~1e-10).
  let ox = 0;
  let oy = 0;
  for (const pt of pts) {
    ox += pt[0];
    oy += pt[1];
  }
  ox /= pts.length;
  oy /= pts.length;
  let twice = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    const x0 = pts[i][0] - ox;
    const y0 = pts[i][1] - oy;
    const x1 = pts[j][0] - ox;
    const y1 = pts[j][1] - oy;
    const cross = x0 * y1 - x1 * y0;
    twice += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  return [ox + cx / (3 * twice), oy + cy / (3 * twice)];
}

function haversineM(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const r = 6378137;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = p2 - p1;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

const osm = JSON.parse(
  new TextDecoder().decode(fs.readFileSync(new URL('../pipeline/source/osm_lugares.json', import.meta.url))),
) as {
  osm3s: { timestamp_osm_base: string };
  elements: Array<{
    type: string;
    id?: number;
    lon?: number;
    lat?: number;
    geometry?: Array<{ lon: number; lat: number }>;
    tags?: Record<string, unknown>;
  }>;
};

const rawRows = JSON.parse(
  new TextDecoder().decode(fs.readFileSync(new URL('../public/data/parque.json', import.meta.url))),
) as unknown[];
const props = parseParkProps(rawRows);

interface PlaygroundWay {
  id: number;
  ring: Array<[number, number]>;
}

const playgroundWays: PlaygroundWay[] = [];
let playgroundNode: { lon: number; lat: number } | null = null;
const sourceCounts: Record<string, number> = {
  playground: 0,
  fountain: 0,
  bust: 0,
  obelisk: 0,
  cross: 0,
  gym: 0,
};
const expectedPoints: Array<{ type: ParkPropType; lng: number; lat: number; heading: number | null }> = [];

for (const element of osm.elements) {
  const tags = element.tags ?? {};
  const kind = classify(tags);
  if (!kind) continue;
  sourceCounts[kind] += 1;
  if (kind === 'playground') {
    if (element.type === 'node' && typeof element.lon === 'number' && typeof element.lat === 'number') {
      playgroundNode = { lon: element.lon, lat: element.lat };
    } else if (element.type === 'way' && element.geometry) {
      playgroundWays.push({
        id: element.id ?? 0,
        ring: element.geometry.map((pt) => [pt.lon, pt.lat]),
      });
    }
    continue;
  }
  let lng = element.lon;
  let lat = element.lat;
  if (element.type === 'way' && element.geometry) {
    const centroid = polygonCentroid(element.geometry.map((pt) => [pt.lon, pt.lat]));
    lng = centroid[0];
    lat = centroid[1];
  }
  if (typeof lng !== 'number' || typeof lat !== 'number') continue;
  const direction = tags.direction;
  const heading = typeof direction === 'string' && Number.isFinite(Number(direction)) ? Number(direction) : null;
  expectedPoints.push({ type: kind as ParkPropType, lng, lat, heading });
}

describe('parques · posiciones reales', () => {
  it('cuenta cada tipo contra osm_lugares.json', () => {
    expect(osm.osm3s.timestamp_osm_base).toBe('2026-12-25T02:54:49Z');
    expect(sourceCounts.playground).toBe(20);
    expect(sourceCounts.fountain).toBe(8);
    expect(playgroundWays).toHaveLength(19);
    expect(playgroundNode).not.toBeNull();
    expect(props.length).toBe(rawRows.length);
    expect(props.length).toBe(
      sourceCounts.playground * 4 +
        sourceCounts.fountain +
        sourceCounts.bust +
        sourceCounts.obelisk +
        sourceCounts.cross +
        sourceCounts.gym,
    );

    const pieceCounts: Record<string, number> = {};
    for (const row of props) pieceCounts[row.type] = (pieceCounts[row.type] ?? 0) + 1;
    for (const type of ['slide', 'swing', 'climber', 'seesaw'] as const) {
      expect(pieceCounts[type]).toBe(sourceCounts.playground);
    }
    expect(pieceCounts.fountain).toBe(sourceCounts.fountain);
    expect(pieceCounts.bust).toBe(sourceCounts.bust);
    expect(pieceCounts.obelisk).toBe(sourceCounts.obelisk);
    expect(pieceCounts.cross).toBe(sourceCounts.cross);
    expect(pieceCounts.gym).toBe(sourceCounts.gym);
  });

  it('cada juego queda dentro del polígono real y no se pisa con otro', () => {
    const perWay = new Map<number, Record<string, number>>();
    for (const way of playgroundWays) {
      perWay.set(way.id, { slide: 0, swing: 0, climber: 0, seesaw: 0 });
    }
    const nodeBucket: Record<string, number> = { slide: 0, swing: 0, climber: 0, seesaw: 0 };
    const groups = new Map<string, Array<{ lng: number; lat: number }>>();

    for (const piece of props) {
      if (!EQUIP.has(piece.type)) continue;
      const owners = playgroundWays.filter((way) => pointInRing(piece.lng, piece.lat, way.ring));
      expect(owners.length).toBeLessThanOrEqual(1);
      if (owners.length === 1) {
        const bucket = perWay.get(owners[0].id);
        expect(bucket).toBeTruthy();
        bucket![piece.type] += 1;
        const key = `way:${owners[0].id}`;
        const list = groups.get(key) ?? [];
        list.push(piece);
        groups.set(key, list);
        continue;
      }
      expect(playgroundNode).not.toBeNull();
      const dist = haversineM(piece.lng, piece.lat, playgroundNode!.lon, playgroundNode!.lat);
      expect(dist).toBeLessThanOrEqual(2);
      nodeBucket[piece.type] += 1;
      const list = groups.get('node') ?? [];
      list.push(piece);
      groups.set('node', list);
    }

    for (const way of playgroundWays) {
      expect(perWay.get(way.id)).toEqual({ slide: 1, swing: 1, climber: 1, seesaw: 1 });
    }
    expect(nodeBucket).toEqual({ slide: 1, swing: 1, climber: 1, seesaw: 1 });

    for (const list of groups.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          expect(haversineM(list[i].lng, list[i].lat, list[j].lng, list[j].lat)).toBeGreaterThan(0.5);
        }
      }
    }
  });

  it('fuentes, bustos, obelisco, cruces y gimnasio usan el punto o el centroide', () => {
    const pool = props.filter((row) => !EQUIP.has(row.type));
    expect(pool.length).toBe(expectedPoints.length);
    for (const expected of expectedPoints) {
      const idx = pool.findIndex(
        (row) =>
          row.type === expected.type &&
          Math.abs(row.lng - expected.lng) < 2e-6 &&
          Math.abs(row.lat - expected.lat) < 2e-6,
      );
      expect(idx).toBeGreaterThanOrEqual(0);
      if (expected.heading !== null) {
        expect(pool[idx].heading).toBeCloseTo(expected.heading % 360, 5);
      }
      pool.splice(idx, 1);
    }
    expect(pool).toEqual([]);
  });
});

describe('parques · mallas', () => {
  it('cada tipo queda bajo 400 triángulos, con base en y=0 y color por vértice', () => {
    expect(PARK_PROP_TYPES).toHaveLength(9);
    expect(PARK_PROP_TRIANGLE_MAX).toBe(400);
    for (const type of PARK_PROP_TYPES) {
      const geo = buildParkPropGeometry(type, THREE);
      const tris = geometryTriangles(geo);
      expect(tris).toBeGreaterThan(8);
      expect(tris).toBeLessThan(PARK_PROP_TRIANGLE_MAX);
      expect(geometryMinY(geo)).toBe(0);
      expect(geo.getAttribute('color')).toBeTruthy();
      expect(geo.getAttribute('color').count).toBe(geo.getAttribute('position').count);
      if (type === 'obelisk') {
        const pos = geo.getAttribute('position');
        let maxY = -Infinity;
        for (let i = 0; i < pos.count; i++) maxY = Math.max(maxY, pos.getY(i));
        expect(maxY).toBeCloseTo(12.5, 5);
      }
    }
  });
});

describe('parques · capa estática', () => {
  it('no llama triggerRepaint tras cargar y quedar en idle', async () => {
    const rows = JSON.parse(
      new TextDecoder().decode(fs.readFileSync(new URL('../public/data/parque.json', import.meta.url))),
    ) as unknown;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe(PARK_PROPS_DATA_URL);
      expect(init).toBeUndefined();
      return { ok: true, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);

    const handlers: Record<string, Array<() => void>> = {};
    let repaints = 0;
    const map = {
      getZoom: () => 17,
      getCenter: () => ({ lng: -98.75, lat: 20.12 }),
      getTerrain: () => null,
      queryTerrainElevation: () => null,
      triggerRepaint: () => {
        repaints += 1;
      },
      on: (event: string, fn: () => void) => {
        (handlers[event] ??= []).push(fn);
      },
      off: () => undefined,
      getCanvas: () => ({}),
      getLayer: () => undefined,
      getStyle: () => ({ layers: [] }),
    };

    const mc = {
      fromLngLat: () => ({
        x: 0,
        y: 0,
        z: 0,
        meterInMercatorCoordinateUnits: () => 1,
      }),
    };

    const layer = new ParkProps3DLayer(map as unknown as ConstructorParameters<typeof ParkProps3DLayer>[0], mc as unknown as ConstructorParameters<typeof ParkProps3DLayer>[1]);
    layer.setMode3D(true);
    layer.onAdd(map as unknown as ConstructorParameters<typeof ParkProps3DLayer>[0], {} as WebGLRenderingContext);

    for (let i = 0; i < 50 && !layer.isReady(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(layer.isReady()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const internals = layer as unknown as {
      meshes: Array<{ count: number } | null>;
      materials: unknown[];
    };
    expect(internals.meshes.filter(Boolean)).toHaveLength(9);
    expect(internals.materials).toHaveLength(1);

    const afterLoad = repaints;
    expect(afterLoad).toBeGreaterThan(0);
    for (const fn of handlers.idle ?? []) fn();
    for (const fn of handlers.idle ?? []) fn();
    for (const fn of handlers.move ?? []) fn();
    expect(repaints).toBe(afterLoad);

    const src = new TextDecoder().decode(fs.readFileSync(new URL('../src/parkProps.ts', import.meta.url)));
    const renderAt = src.indexOf('render(gl:');
    const disposeAt = src.indexOf('dispose():', renderAt);
    expect(src.slice(renderAt, disposeAt)).not.toContain('triggerRepaint');
    expect(src).not.toContain('MeshStandardMaterial');
    expect(src).not.toContain('force-cache');
    expect(src).not.toContain('requestAnimationFrame');
    expect(src.split('new threeMod.MeshLambertMaterial').length - 1).toBe(1);
    expect(PARK_PROPS_LAYER_ID).toBe('park-props-3d');
    expect(shouldRenderParkProps({ ready: true, is3d: true, zoom: PARK_PROPS_MIN_ZOOM })).toBe(true);
    expect(shouldRenderParkProps({ ready: true, is3d: true, zoom: PARK_PROPS_MIN_ZOOM - 0.01 })).toBe(false);
    expect(shouldRenderParkProps({ ready: true, is3d: false, zoom: 18 })).toBe(false);

    layer.dispose();
    vi.unstubAllGlobals();
  });
});
