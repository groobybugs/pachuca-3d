import { describe, expect, it } from 'vitest';
import type { MercatorCoordinate } from 'maplibre-gl';
import {
  COURT_LINE_LAYER,
  COURT_LINE_WIDTH_M,
  COURT_MARK_MIN_ZOOM,
  COURT_PROP_RADIUS_M,
  COURT_PROPS_LAYER_ID,
  COURT_PROPS_MIN_ZOOM,
  COURT_SOURCE,
  COURT_SOURCE_ATTRIBUTION,
  CourtProps3DLayer,
  courtLineWidthExpr,
  courtPropDistanceM,
  ensureCourtLayerOrder,
  installCourts,
  isCourtPropInRange,
  parseCourtData,
  shouldRenderCourtProps,
} from '../src/courts';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as {
  gzipSync: (b: Uint8Array, opts?: { level?: number }) => Uint8Array;
};

const leer = (p: URL): string => new TextDecoder().decode(fs.readFileSync(p));
const osm = JSON.parse(leer(new URL('../pipeline/source/osm_verde.json', import.meta.url))) as {
  elements: Array<{
    type: string;
    id: number;
    geometry?: Array<{ lon: number; lat: number }>;
    tags?: Record<string, string>;
  }>;
};
const canchas = JSON.parse(leer(new URL('../public/data/canchas.json', import.meta.url))) as {
  lines: number[][][];
  props: Array<[string, number, number, number]>;
};

const LON0 = -98.7525;
const LAT0 = 20.1175;
const MERC_R = 6378137;
const COS0 = Math.cos((LAT0 * Math.PI) / 180);
const MARK_SPORTS = new Set(['soccer', 'basketball', 'tennis', 'volleyball']);
const GOAL_SPORTS = new Set(['soccer', 'futsal']);

interface Pitch {
  id: number;
  sport: string;
  ring: Array<[number, number]>;
  local: Array<[number, number]>;
  area: number;
  centroid: [number, number];
}

function toLocal(lon: number, lat: number): [number, number] {
  return [((lon - LON0) * Math.PI) / 180 * MERC_R * COS0, ((lat - LAT0) * Math.PI) / 180 * MERC_R];
}

function shoelace(ring: Array<[number, number]>): number {
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a) * 0.5;
}

function centroid(ring: Array<[number, number]>): [number, number] {
  let x = 0;
  let y = 0;
  let n = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    x += ring[i][0];
    y += ring[i][1];
    n += 1;
  }
  return [x / n, y / n];
}

function pointInRing(x: number, y: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const hit = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToRing(x: number, y: number, ring: Array<[number, number]>): number {
  if (pointInRing(x, y, ring)) return 0;
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    best = Math.min(best, segDist(x, y, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]));
  }
  return best;
}

function distBoundary(x: number, y: number, ring: Array<[number, number]>): number {
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    best = Math.min(best, segDist(x, y, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]));
  }
  return best;
}

const pitches: Pitch[] = [];
for (const el of osm.elements) {
  if (el.type !== 'way' || el.tags?.leisure !== 'pitch' || !el.geometry) continue;
  const ring = el.geometry.map((p) => [p.lon, p.lat] as [number, number]);
  if (ring.length >= 2 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
    ring.push(ring[0]);
  }
  const local = ring.map(([lon, lat]) => toLocal(lon, lat));
  pitches.push({
    id: el.id,
    sport: (el.tags.sport || '').trim().toLowerCase(),
    ring,
    local,
    area: shoelace(local),
    centroid: centroid(local),
  });
}

const CELL = 0.002;
const grid = new Map<string, Pitch[]>();
function addCell(pitch: Pitch, lon: number, lat: number): void {
  const key = `${Math.floor(lon / CELL)},${Math.floor(lat / CELL)}`;
  const arr = grid.get(key);
  if (arr) {
    if (!arr.includes(pitch)) arr.push(pitch);
  } else grid.set(key, [pitch]);
}
for (const pitch of pitches) {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of pitch.ring) {
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  for (let x = Math.floor((minLon - 0.001) / CELL); x <= Math.floor((maxLon + 0.001) / CELL); x++) {
    for (let y = Math.floor((minLat - 0.001) / CELL); y <= Math.floor((maxLat + 0.001) / CELL); y++) {
      const key = `${x},${y}`;
      const arr = grid.get(key);
      if (arr) arr.push(pitch);
      else grid.set(key, [pitch]);
    }
  }
}
void addCell;

function nearby(lon: number, lat: number): Pitch[] {
  const cx = Math.floor(lon / CELL);
  const cy = Math.floor(lat / CELL);
  const seen = new Set<Pitch>();
  const out: Pitch[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const arr = grid.get(`${cx + dx},${cy + dy}`);
      if (!arr) continue;
      for (const pitch of arr) {
        if (seen.has(pitch)) continue;
        seen.add(pitch);
        out.push(pitch);
      }
    }
  }
  return out;
}

function distToPitches(lon: number, lat: number): number {
  const [x, y] = toLocal(lon, lat);
  let best = Infinity;
  for (const pitch of nearby(lon, lat)) {
    best = Math.min(best, distToRing(x, y, pitch.local));
    if (best === 0) return 0;
  }
  if (best === Infinity) {
    for (const pitch of pitches) best = Math.min(best, distToRing(x, y, pitch.local));
  }
  return best;
}

function owners(lon: number, lat: number): Pitch[] {
  const [x, y] = toLocal(lon, lat);
  const hit = pitches.filter((p) => distToRing(x, y, p.local) <= 0.3);
  hit.sort((a, b) => a.area - b.area);
  return hit;
}

function metersBetween(a: [number, number], b: [number, number]): number {
  const [ax, ay] = toLocal(a[0], a[1]);
  const [bx, by] = toLocal(b[0], b[1]);
  return Math.hypot(bx - ax, by - ay);
}

function bearing(from: [number, number], to: [number, number]): number {
  const [ax, ay] = toLocal(from[0], from[1]);
  const [bx, by] = toLocal(to[0], to[1]);
  let h = (Math.atan2(bx - ax, by - ay) * 180) / Math.PI;
  if (h < 0) h += 360;
  return h;
}

function angleDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Canchas tapadas por un edificio, recortadas o sin lugar para porterías (pipeline/clearance.py). */
const report = JSON.parse(leer(new URL('../pipeline/placement_report.json', import.meta.url))) as {
  covered: number[];
  cut: number[];
  no_props: number[];
};
const covered = new Set(report.covered);
const cut = new Set(report.cut);
const noProps = new Set([...report.covered, ...report.no_props]);

describe('canchas · marcas y props reales', () => {
  it('cabe en 120 KB gzip y cubre las 319 canchas OSM', () => {
    const raw = fs.readFileSync(new URL('../public/data/canchas.json', import.meta.url));
    const gz = zlib.gzipSync(raw, { level: 9 });
    expect(gz.length).toBeLessThan(120 * 1024);
    expect(pitches).toHaveLength(319);
    expect(canchas.lines.length).toBeGreaterThanOrEqual(319);
    expect(canchas.props.length).toBeGreaterThan(0);
  });

  it('cada vértice de marca queda dentro del polígono de cancha, tolerancia 0.3 m', () => {
    let checked = 0;
    let worst = 0;
    for (const line of canchas.lines) {
      expect(line.length).toBeGreaterThanOrEqual(2);
      for (const [lon, lat] of line) {
        const d = distToPitches(lon, lat);
        worst = Math.max(worst, d);
        expect(d).toBeLessThanOrEqual(0.3);
        checked += 1;
      }
      const a = line[0];
      const b = line[line.length - 1];
      const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      expect(distToPitches(mid[0], mid[1])).toBeLessThanOrEqual(0.3);
    }
    expect(checked).toBeGreaterThan(1000);
    expect(worst).toBeLessThanOrEqual(0.3);
  });

  it('cada cancha OSM conserva su borde real', () => {
    expect(covered.size + cut.size).toBeLessThan(pitches.length * 0.45);
    for (const pitch of pitches) {
      if (covered.has(pitch.id) || cut.has(pitch.id)) continue;
      const [lon, lat] = pitch.ring[0];
      const d = distToPitches(lon, lat);
      expect(d).toBeLessThanOrEqual(0.05);
      let found = false;
      for (const line of canchas.lines) {
        for (const pt of line) {
          if (Math.abs(pt[0] - lon) < 1e-7 && Math.abs(pt[1] - lat) < 1e-7) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
      expect(found).toBe(true);
    }
  });

  it('porterías en ambos extremos y conteos por deporte', () => {
    const goals = canchas.props.filter((p) => p[0] === 'goal');
    const hoops = canchas.props.filter((p) => p[0] === 'hoop');
    const owned = new Map<number, Array<[string, number, number, number]>>();
    for (const prop of canchas.props) {
      const hit = owners(prop[1], prop[2]);
      expect(hit.length).toBeGreaterThan(0);
      const pitch = hit[0];
      const list = owned.get(pitch.id) ?? [];
      list.push(prop);
      owned.set(pitch.id, list);
    }

    const counts: Record<string, { goal: number; hoop: number; pitches: number }> = {};
    for (const pitch of pitches) {
      const bucket = counts[pitch.sport || 'none'] ?? { goal: 0, hoop: 0, pitches: 0 };
      bucket.pitches += 1;
      counts[pitch.sport || 'none'] = bucket;
      const mine = owned.get(pitch.id) ?? [];
      const mineGoals = mine.filter((p) => p[0] === 'goal');
      const mineHoops = mine.filter((p) => p[0] === 'hoop');
      if (GOAL_SPORTS.has(pitch.sport)) {
        expect(mineHoops).toHaveLength(0);
        expect(mineGoals).toHaveLength(noProps.has(pitch.id) ? 0 : 2);
        if (noProps.has(pitch.id)) continue;
        const a = mineGoals[0];
        const b = mineGoals[1];
        const sep = metersBetween([a[1], a[2]], [b[1], b[2]]);
        expect(sep).toBeGreaterThan(8);
        const mid = toLocal((a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
        const centreGap = Math.hypot(mid[0] - pitch.centroid[0], mid[1] - pitch.centroid[1]);
        expect(centreGap).toBeLessThan(Math.max(10, sep * 0.3));
        for (const g of mineGoals) {
          const [x, y] = toLocal(g[1], g[2]);
          expect(distBoundary(x, y, pitch.local)).toBeLessThan(3.5);
          expect(pointInRing(x, y, pitch.local) || distToRing(x, y, pitch.local) <= 0.3).toBe(true);
        }
        expect(angleDiff(a[3], bearing([a[1], a[2]], [b[1], b[2]]))).toBeLessThan(20);
        expect(angleDiff(b[3], bearing([b[1], b[2]], [a[1], a[2]]))).toBeLessThan(20);
      } else {
        expect(mineGoals).toHaveLength(0);
      }
      if (pitch.sport === 'basketball') {
        expect(mineHoops).toHaveLength(noProps.has(pitch.id) ? 0 : 2);
        if (noProps.has(pitch.id)) continue;
        const a = mineHoops[0];
        const b = mineHoops[1];
        const sep = metersBetween([a[1], a[2]], [b[1], b[2]]);
        expect(sep).toBeGreaterThan(6);
        const mid = toLocal((a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
        const centreGap = Math.hypot(mid[0] - pitch.centroid[0], mid[1] - pitch.centroid[1]);
        expect(centreGap).toBeLessThan(Math.max(8, sep * 0.35));
        for (const h of mineHoops) {
          const [x, y] = toLocal(h[1], h[2]);
          expect(distBoundary(x, y, pitch.local)).toBeLessThan(4);
        }
        expect(angleDiff(a[3], bearing([a[1], a[2]], [b[1], b[2]]))).toBeLessThan(20);
        expect(angleDiff(b[3], bearing([b[1], b[2]], [a[1], a[2]]))).toBeLessThan(20);
      } else {
        expect(mineHoops).toHaveLength(0);
      }
      bucket.goal += mineGoals.length;
      bucket.hoop += mineHoops.length;
    }

    const open = (sport: string): number => pitches.filter((p) => p.sport === sport && !noProps.has(p.id)).length;
    expect(counts.soccer).toEqual({ goal: 2 * open('soccer'), hoop: 0, pitches: 84 });
    expect(counts.futsal).toEqual({ goal: 2 * open('futsal'), hoop: 0, pitches: 7 });
    expect(counts.basketball).toEqual({ goal: 0, hoop: 2 * open('basketball'), pitches: 118 });
    expect(counts.tennis).toEqual({ goal: 0, hoop: 0, pitches: 45 });
    expect(counts.volleyball).toEqual({ goal: 0, hoop: 0, pitches: 1 });
    expect(counts.none).toEqual({ goal: 0, hoop: 0, pitches: 45 });
    expect(goals).toHaveLength(2 * (open('soccer') + open('futsal')));
    expect(hoops).toHaveLength(2 * open('basketball'));
    expect(goals.length + hoops.length).toBeGreaterThan(300);
  });

  it('deportes con trazado tienen líneas interiores; el resto solo borde', () => {
    let interiorQuads = 0;
    for (const pitch of pitches) {
      if (covered.has(pitch.id) || cut.has(pitch.id)) continue;
      let deep = 0;
      const consider = (lon: number, lat: number): void => {
        const [x, y] = toLocal(lon, lat);
        if (!pointInRing(x, y, pitch.local)) return;
        if (distBoundary(x, y, pitch.local) > 1.5) deep += 1;
      };
      for (const line of canchas.lines) {
        for (const [lon, lat] of line) consider(lon, lat);
        for (let i = 0; i < line.length - 1; i++) {
          consider((line[i][0] + line[i + 1][0]) / 2, (line[i][1] + line[i + 1][1]) / 2);
        }
      }
      if (MARK_SPORTS.has(pitch.sport) && pitch.ring.length === 5) {
        expect(deep).toBeGreaterThan(0);
        interiorQuads += 1;
      }
      if (!MARK_SPORTS.has(pitch.sport)) {
        expect(deep).toBe(0);
      }
    }
    expect(interiorQuads).toBeGreaterThan(40);
  });
});

describe('canchas · capa', () => {
  it('ancho ~0.12 m con mínimo de 1 px, zoom 16, URL relativa sin force-cache', async () => {
    // 'zoom' solo es válido en un interpolate de nivel superior; 'max' externo rompía la capa completa.
    const width = courtLineWidthExpr() as unknown as unknown[];
    expect(width[0]).toBe('interpolate');
    expect(width[2]).toEqual(['zoom']);
    expect(width[4]).toBe(1);
    const metres = (width[6] as number) * ((78271.517 * Math.cos((20.12 * Math.PI) / 180)) / 2 ** 22);
    expect(metres).toBeCloseTo(COURT_LINE_WIDTH_M, 6);

    const styleOrder = [
      'paper',
      'green-pitch-soccer-fill',
      'green-pitch-edge',
      'green-edge',
      'roads-casing',
      'buildings-3d',
      'parks-label',
    ];
    const state = {
      order: [...styleOrder],
      sources: new Map<string, Record<string, unknown>>(),
      layers: new Map<string, { id: string; minzoom?: number; paint?: Record<string, unknown> }>(),
    };
    const fetchCalls: Array<{ url: string; init: unknown }> = [];
    const previous = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => canchas,
      };
    }) as unknown as typeof fetch;
    const mockMap = {
      getSource: (id: string) => state.sources.get(id),
      addSource: (id: string, spec: Record<string, unknown>) => {
        state.sources.set(id, spec);
      },
      getLayer: (id: string) => (state.order.includes(id) ? { id } : undefined),
      addLayer: (layer: { id: string; minzoom?: number; paint?: Record<string, unknown> }, before?: string) => {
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
      on: () => undefined,
    };
    try {
      const p1 = installCourts(mockMap as unknown as Parameters<typeof installCourts>[0]);
      const p2 = installCourts(mockMap as unknown as Parameters<typeof installCourts>[0]);
      expect(p1).toBe(p2);
      await p1;
      await installCourts(mockMap as unknown as Parameters<typeof installCourts>[0]);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe('data/canchas.json');
      expect(fetchCalls[0].init).toBeUndefined();
      const src = state.sources.get(COURT_SOURCE);
      expect(String(src?.attribution)).toBe(COURT_SOURCE_ATTRIBUTION);
      const data = src?.data as { features: unknown[] };
      expect(data.features.length).toBe(canchas.lines.length);
      const layer = state.layers.get(COURT_LINE_LAYER);
      expect(layer?.minzoom).toBe(COURT_MARK_MIN_ZOOM);
      expect(layer?.paint?.['line-color']).toBe('#ffffff');
      const pitchIdx = state.order.indexOf('green-pitch-edge');
      const lineIdx = state.order.indexOf(COURT_LINE_LAYER);
      const roadIdx = state.order.indexOf('roads-casing');
      const bldIdx = state.order.indexOf('buildings-3d');
      expect(lineIdx).toBeGreaterThan(pitchIdx);
      expect(lineIdx).toBeLessThan(roadIdx);
      expect(lineIdx).toBeLessThan(bldIdx);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it('ensureCourtLayerOrder deja las marcas sobre green-pitch-* y bajo vialidades', () => {
    let order = ['paper', 'court-markings', 'green-pitch-soccer-fill', 'green-pitch-edge', 'roads-casing', 'buildings-3d'];
    const mockMap = {
      getLayer: (id: string) => (order.includes(id) ? { id } : undefined),
      getStyle: () => ({ layers: order.map((id) => ({ id })) }),
      moveLayer: (id: string, before?: string) => {
        const arr = order.filter((x) => x !== id);
        const idx = before ? arr.indexOf(before) : -1;
        if (idx >= 0) arr.splice(idx, 0, id);
        else arr.push(id);
        order = arr;
      },
    };
    ensureCourtLayerOrder(mockMap as unknown as Parameters<typeof ensureCourtLayerOrder>[0]);
    const lineIdx = order.indexOf(COURT_LINE_LAYER);
    expect(lineIdx).toBeGreaterThan(order.indexOf('green-pitch-edge'));
    expect(lineIdx).toBeLessThan(order.indexOf('roads-casing'));
    expect(lineIdx).toBeLessThan(order.indexOf('buildings-3d'));
  });

  it('props 3D: zoom 16.5, 900 m, setMode3D, import dinámico de three', () => {
    expect(shouldRenderCourtProps({ ready: true, is3d: true, zoom: 16.5 })).toBe(true);
    expect(shouldRenderCourtProps({ ready: true, is3d: true, zoom: 16.49 })).toBe(false);
    expect(shouldRenderCourtProps({ ready: true, is3d: false, zoom: 18 })).toBe(false);
    expect(shouldRenderCourtProps({ ready: false, is3d: true, zoom: 18 })).toBe(false);
    expect(isCourtPropInRange(900)).toBe(true);
    expect(isCourtPropInRange(900.01)).toBe(false);
    expect(COURT_PROP_RADIUS_M).toBe(900);
    expect(COURT_PROPS_MIN_ZOOM).toBe(16.5);
    const d = courtPropDistanceM(-98.75, 20.12, -98.75, 20.12);
    expect(d).toBe(0);

    const layer = new CourtProps3DLayer(
      {
        getZoom: () => 17,
        on: () => undefined,
        off: () => undefined,
        triggerRepaint: () => undefined,
      } as unknown as ConstructorParameters<typeof CourtProps3DLayer>[0],
      {} as unknown as typeof MercatorCoordinate,
    );
    expect(layer.id).toBe(COURT_PROPS_LAYER_ID);
    expect(layer.type).toBe('custom');
    expect(layer.renderingMode).toBe('3d');
    layer.setMode3D(false);
    layer.setMode3D(true);

    const src = leer(new URL('../src/courts.ts', import.meta.url));
    expect(src).toContain("import('three')");
    expect(src).not.toMatch(/import\s+\{[^}]*\}\s+from\s+'three'/);
    expect(src.match(/new threeMod\.InstancedMesh/g)?.length).toBe(2);
    expect(parseCourtData(canchas).props.length).toBe(canchas.props.length);
  });
});
