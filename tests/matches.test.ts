import { describe, expect, it, vi } from 'vitest';
import { Matrix4 } from 'three';
import type { Map as MaplibreMap, MercatorCoordinate } from 'maplibre-gl';
import { Matches3DLayer } from '../src/matches';
import {
  BALL_RADIUS_M,
  MATCHES_DRAW_CALLS,
  MATCHES_MAX_DIST_M,
  MATCHES_MIN_ZOOM,
  MAX_ACTIVE_PITCHES,
  MAX_TRIANGLES_PER_PLAYER,
  PLAYER_HEIGHT_M,
  MatchSimulation,
  distanceMetersBetween,
  lngLatToLocalMetersInto,
  parsePartidosData,
  selectNearestPitches,
  teamSizeForSport,
  writePartMatrix,
  type PitchSpec,
  type PitchSport,
} from '../src/matchMath';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fsMod = (await import('node:fs')) as unknown as { readFileSync: (p: string | URL, encoding?: string) => unknown };
const fsRead = (p: string | URL, encoding: string): string => fsMod.readFileSync(p, encoding) as string;

const partidosUrl = new URL('../public/data/partidos.json', import.meta.url);
const partidosRaw = JSON.parse(fsRead(partidosUrl, 'utf8')) as unknown[];
const pitches = parsePartidosData(partidosRaw);

const verdeRaw = JSON.parse(
  fsRead(new URL('../pipeline/source/osm_verde.json', import.meta.url), 'utf8'),
) as {
  elements: Array<{
    type: string;
    id: number;
    tags?: Record<string, string>;
    geometry?: Array<{ lon: number; lat: number }>;
  }>;
};

const lugaresPath = new URL('../pipeline/source/osm_lugares.json', import.meta.url);
const lugaresRaw = JSON.parse(fsRead(lugaresPath, 'utf8')) as {
  elements: Array<{ type: string; id: number; geometry?: Array<{ lon: number; lat: number }> }>;
};

function pointInRing(lng: number, lat: number, ring: Array<{ lon: number; lat: number }>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lon;
    const yi = ring[i].lat;
    const xj = ring[j].lon;
    const yj = ring[j].lat;
    const intersect = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function spec(sport: PitchSport, length: number, width: number, heading = 0): PitchSpec {
  return { sport, lng: -98.756224, lat: 20.105162, length, width, heading, stadium: false };
}

function triCount(geo: { index: { count: number } | null; getAttribute(name: string): { count: number } }): number {
  return geo.index ? geo.index.count / 3 : geo.getAttribute('position').count / 3;
}

function minRotatedRect(ring: Array<{ lon: number; lat: number }>) {
  const lon0 = ring.reduce((a, g) => a + g.lon, 0) / ring.length;
  const lat0 = ring.reduce((a, g) => a + g.lat, 0) / ring.length;
  const R = 6378137;
  const kx = (Math.PI / 180) * R * Math.cos((lat0 * Math.PI) / 180);
  const ky = (Math.PI / 180) * R;
  const pts = ring.map((g) => ({ x: (g.lon - lon0) * kx, y: (g.lat - lat0) * ky }));
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  const polyArea = Math.abs(area2) * 0.5;
  const uniq = Array.from(new Map(pts.map((p) => [`${p.x.toFixed(3)},${p.y.toFixed(3)}`, p])).values()).sort(
    (a, b) => a.x - b.x || a.y - b.y,
  );
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: typeof pts = [];
  const upper: typeof pts = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = [...lower, ...upper];
  let bestArea = Infinity;
  let bL = 0;
  let bW = 0;
  let bCx = 0;
  let bCy = 0;
  let bAng = 0;
  let bLongIsU = true;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ca + p.y * sa;
      const v = -p.x * sa + p.y * ca;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const du = maxU - minU;
    const dv = maxV - minV;
    const ar = du * dv;
    if (ar < bestArea) {
      bestArea = ar;
      bCx = (minU + maxU) / 2;
      bCy = (minV + maxV) / 2;
      bAng = ang;
      bLongIsU = du >= dv;
      bL = Math.max(du, dv);
      bW = Math.min(du, dv);
    }
  }
  const cb = Math.cos(bAng);
  const sb = Math.sin(bAng);
  const cx = bCx * cb - bCy * sb;
  const cy = bCx * sb + bCy * cb;
  const ex = bLongIsU ? cb : -sb;
  const ny = bLongIsU ? sb : cb;
  let heading = (Math.atan2(ex, ny) * 180) / Math.PI % 180;
  if (heading < 0) heading += 180;
  return { length: bL, width: bW, heading, fill: polyArea / bestArea, lng: lon0 + cx / kx, lat: lat0 + cy / ky };
}

describe('partidos · datos reales de canchas OSM', () => {
  it('genera lista compacta [sport,lng,lat,length_m,width_m,heading] exacta desde rectángulo mínimo con fill > 0.8', () => {
    expect(Array.isArray(partidosRaw)).toBe(true);
    const sports = new Set<string>(['soccer', 'futsal', 'basketball', 'tennis', 'volleyball']);
    const expected: Array<{ sport: string; length: number; width: number; heading: number; lng: number; lat: number; fill: number }> = [];
    const excludedCenters: Array<[number, number]> = [];

    for (const e of verdeRaw.elements) {
      const tags = e.tags ?? {};
      if (tags.leisure !== 'pitch' || !e.geometry || e.geometry.length < 4) continue;
      if (!sports.has(tags.sport)) {
        const clng = e.geometry.reduce((a, g) => a + g.lon, 0) / e.geometry.length;
        const clat = e.geometry.reduce((a, g) => a + g.lat, 0) / e.geometry.length;
        excludedCenters.push([clng, clat]);
        continue;
      }
      const r = minRotatedRect(e.geometry);
      if (r.fill > 0.8) {
        expected.push({ sport: tags.sport, ...r });
      }
    }

    expect(expected.length).toBe(254);
    // Sin partido donde un edificio o una calle toma parte de la cancha.
    const { no_match: noMatch } = JSON.parse(fsRead(new URL('../pipeline/placement_report.json', import.meta.url), 'utf8')) as { no_match: number[] };
    expect(noMatch.length).toBeLessThan(expected.length * 0.35);
    expect(pitches.length).toBe(expected.length - noMatch.length);
    const used = new Uint8Array(expected.length);
    let stadiumFlags = 0;

    for (let i = 0; i < partidosRaw.length; i++) {
      const row = partidosRaw[i] as unknown[];
      expect(row.length === 6 || (row.length === 7 && row[6] === 'stadium')).toBe(true);
      if (row[6] === 'stadium') stadiumFlags++;
      const [sport, lng, lat, len, wid, heading] = row as [string, number, number, number, number, number];
      expect(sports.has(sport)).toBe(true);
      expect(len).toBeGreaterThanOrEqual(wid);
      expect(heading).toBeGreaterThanOrEqual(0);
      expect(heading).toBeLessThan(180);

      for (const [elng, elat] of excludedCenters) {
        expect(distanceMetersBetween(lng, lat, elng, elat)).toBeGreaterThan(8);
      }

      let matchIdx = -1;
      for (let k = 0; k < expected.length; k++) {
        if (used[k]) continue;
        const e = expected[k];
        if (e.sport !== sport || Math.abs(e.length - len) > 0.25 || Math.abs(e.width - wid) > 0.25) continue;
        const dh = Math.abs(((e.heading - heading) % 180 + 270) % 180 - 90);
        if (dh > 0.25 || distanceMetersBetween(lng, lat, e.lng, e.lat) > 3) continue;
        expect(e.fill).toBeGreaterThan(0.8);
        matchIdx = k;
        break;
      }
      expect(matchIdx).toBeGreaterThanOrEqual(0);
      used[matchIdx] = 1;
    }
    expect(stadiumFlags).toBe(1);
  });

  it('marca exactamente la cancha dentro del Estadio Hidalgo con flag stadium', () => {
    const stadWay = lugaresRaw.elements.find((e) => e.type === 'way' && e.id === 473611576);
    expect(stadWay?.geometry).toBeTruthy();
    const ring = stadWay!.geometry!;
    const flagged = pitches.filter((p) => p.stadium);
    expect(flagged.length).toBe(1);
    const st = flagged[0];
    expect(st.sport).toBe('soccer');
    expect(pointInRing(st.lng, st.lat, ring)).toBe(true);
    expect(st.length).toBeGreaterThan(100); // 11-a-side Estadio Hidalgo pitch
  });
});

describe('matchMath · tamaños de equipo, contención y determinismo', () => {
  it('elige tamaños por deporte y tamaño de cancha', () => {
    expect(teamSizeForSport('soccer', 106.8)).toBe(11);
    expect(teamSizeForSport('soccer', 90)).toBe(11);
    expect(teamSizeForSport('soccer', 60)).toBe(7);
    expect(teamSizeForSport('soccer', 50)).toBe(7);
    expect(teamSizeForSport('soccer', 34)).toBe(5);
    expect(teamSizeForSport('futsal', 40)).toBe(5);
    expect(teamSizeForSport('basketball', 28)).toBe(5);
    expect(teamSizeForSport('tennis', 23.8)).toBe(2);
    expect(teamSizeForSport('volleyball', 20)).toBe(6);
  });

  const cases: Array<{ name: string; pitch: PitchSpec; perTeam: number; referee: boolean }> = [
    { name: 'soccer 11', pitch: spec('soccer', 106.8, 74.4, 7.55), perTeam: 11, referee: true },
    { name: 'soccer 7', pitch: spec('soccer', 60, 40, 42), perTeam: 7, referee: true },
    { name: 'soccer 5', pitch: spec('soccer', 32, 20, 123), perTeam: 5, referee: true },
    { name: 'futsal 5', pitch: spec('futsal', 40, 20, 88), perTeam: 5, referee: false },
    { name: 'basketball 5', pitch: spec('basketball', 28, 15, 15), perTeam: 5, referee: false },
    { name: 'tennis 2', pitch: spec('tennis', 23.8, 10.97, 64), perTeam: 2, referee: false },
    { name: 'volleyball 6', pitch: spec('volleyball', 20, 10, 5), perTeam: 6, referee: false },
  ];

  for (const c of cases) {
    it(`${c.name}: respeta tamaños por equipo, árbitro, nadie sale de la cancha y juego activo`, () => {
      const sim = new MatchSimulation(c.pitch, 98765);
      expect(sim.teamSize).toBe(c.perTeam);
      expect(sim.players.filter((p) => p.team === 0).length).toBe(c.perTeam);
      expect(sim.players.filter((p) => p.team === 1).length).toBe(c.perTeam);
      expect(sim.players.filter((p) => p.isReferee).length).toBe(c.referee ? 1 : 0);

      let maxBallZ = 0;
      const L = c.pitch.length;
      const W = c.pitch.width;
      for (let step = 0; step < 5400; step++) {
        sim.step(1 / 30);
        maxBallZ = Math.max(maxBallZ, sim.ball.z);
        if (step % 5 === 0) {
          for (const p of sim.players) {
            expect(Math.abs(p.x)).toBeLessThanOrEqual(L / 2);
            expect(Math.abs(p.y)).toBeLessThanOrEqual(W / 2);
            expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
            if (c.pitch.sport === 'tennis' || c.pitch.sport === 'volleyball') {
              if (p.team === 0) expect(p.x).toBeLessThan(0);
              if (p.team === 1) expect(p.x).toBeGreaterThan(0);
            }
          }
          expect(Math.abs(sim.ball.x)).toBeLessThanOrEqual(L / 2);
          expect(Math.abs(sim.ball.y)).toBeLessThanOrEqual(W / 2);
          expect(sim.ball.z).toBeGreaterThanOrEqual(BALL_RADIUS_M - 1e-6);
        }
      }

      if (c.pitch.sport === 'soccer' || c.pitch.sport === 'futsal') {
        expect(sim.stats.passes).toBeGreaterThan(5);
        expect(sim.stats.shots).toBeGreaterThan(0);
      } else if (c.pitch.sport === 'basketball') {
        expect(sim.stats.shots).toBeGreaterThan(0);
        expect(maxBallZ).toBeGreaterThan(3.2); // shot arcs above rim height
      } else if (c.pitch.sport === 'tennis') {
        expect(sim.stats.hits).toBeGreaterThan(20);
        expect(sim.longestRally).toBeGreaterThanOrEqual(2);
      } else if (c.pitch.sport === 'volleyball') {
        expect(sim.longestRally).toBeGreaterThanOrEqual(3); // serve + bump + set + spike rallies
        expect(sim.stats.hits).toBeGreaterThan(30);
      }
    });
  }

  it('es determinista con misma semilla y diverge con semilla distinta', () => {
    const p = spec('soccer', 105, 68, 33);
    const a = new MatchSimulation(p, 1234);
    const b = new MatchSimulation(p, 1234);
    const c = new MatchSimulation(p, 9999);
    for (let i = 0; i < 1500; i++) {
      a.step(1 / 30);
      b.step(1 / 30);
      c.step(1 / 30);
    }
    expect(a.players.map((x) => [x.x, x.y])).toEqual(b.players.map((x) => [x.x, x.y]));
    expect([a.ball.x, a.ball.y, a.ball.z, a.score0, a.score1]).toEqual([b.ball.x, b.ball.y, b.ball.z, b.score0, b.score1]);
    expect(a.stats).toEqual(b.stats);
    expect([a.ball.x, a.players[2].x]).not.toEqual([c.ball.x, c.players[2].x]);
  });

  it('writePartMatrix compone Ry(rotY)*Rx(tilt) y posición (east, up, -north) exactamente', () => {
    for (const [rotY, tilt] of [[0.3, 0.5], [-1.2, -0.4], [2.4, 0]]) {
      const out = new Float32Array(16);
      writePartMatrix(out, 0, 12.5, 3.25, -40.5, rotY, tilt, 1, 1, 1);
      const expected = new Matrix4()
        .makeTranslation(12.5, 3.25, 40.5)
        .multiply(new Matrix4().makeRotationY(rotY))
        .multiply(new Matrix4().makeRotationX(tilt));
      for (let k = 0; k < 16; k++) expect(out[k]).toBeCloseTo(expected.elements[k], 5);
    }
  });

  it('selectNearestPitches devuelve hasta 3 canchas dentro de 600 m ordenadas por cercanía', () => {
    const st = pitches.find((p) => p.stadium)!;
    const near = selectNearestPitches(pitches, st.lng, st.lat, MATCHES_MAX_DIST_M, 3);
    expect(near.length).toBe(3);
    expect(near[0]).toBe(st);
    for (let i = 0; i < near.length; i++) {
      expect(distanceMetersBetween(st.lng, st.lat, near[i].lng, near[i].lat)).toBeLessThanOrEqual(600);
      if (i > 0) {
        expect(distanceMetersBetween(st.lng, st.lat, near[i].lng, near[i].lat)).toBeGreaterThanOrEqual(
          distanceMetersBetween(st.lng, st.lat, near[i - 1].lng, near[i - 1].lat),
        );
      }
    }
    expect(selectNearestPitches(pitches, -98.2, 19.0, 600, 3).length).toBe(0);
  });
});

describe('Matches3DLayer · capa 3D instanciada, presupuesto y gating de repaint', () => {
  interface MockGeo {
    index: { count: number } | null;
    getAttribute(n: string): { count: number; array: ArrayLike<number> };
  }
  interface MockMesh {
    count: number;
    frustumCulled: boolean;
    instanceColor: { array: Float32Array } | null;
    geometry: MockGeo;
    instanceMatrix: { array: Float32Array };
  }
  interface LayerInternals {
    shirtMesh: MockMesh | null;
    shortsMesh: MockMesh | null;
    headMesh: MockMesh | null;
    legsMesh: MockMesh | null;
    ballMesh: MockMesh | null;
    activeSims: Array<MatchSimulation | null>;
  }

  async function setupHarness() {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const mqlListeners: Array<(ev: unknown) => void> = [];
    const mql = {
      matches: false,
      addEventListener: (_t: string, fn: (ev: unknown) => void) => { mqlListeners.push(fn); },
      removeEventListener: () => undefined,
    };
    const fakeWindow = {
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: Event) => {
        const s = listeners.get(ev.type);
        if (s) for (const fn of Array.from(s)) fn(ev);
        return true;
      },
      matchMedia: () => mql,
    };
    const docStub = {
      baseURI: 'http://localhost/',
      hidden: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', docStub);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => partidosRaw,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const st = pitches.find((p) => p.stadium)!;
    let zoom = 18;
    const center = { lng: st.lng, lat: st.lat };
    const repaint = vi.fn();
    const mapListeners = new Map<string, () => void>();
    const mockMap = {
      getZoom: () => zoom,
      getCenter: () => center,
      getTerrain: () => null,
      getCanvas: () => ({}),
      queryTerrainElevation: () => 2400,
      triggerRepaint: repaint,
      on: (ev: string, fn: () => void) => { mapListeners.set(ev, fn); },
      off: (ev: string) => { mapListeners.delete(ev); },
    } as unknown as MaplibreMap;
    const mcStub = {
      fromLngLat: () => ({ x: 0.227, y: 0.5, z: 0.01, meterInMercatorCoordinateUnits: () => 1e-7 }),
    } as unknown as typeof MercatorCoordinate;

    const layer = new Matches3DLayer(mockMap, mcStub);
    await layer.ensureLoaded();
    return {
      layer,
      repaint,
      fetchMock,
      docStub,
      mql,
      mqlListeners,
      setZoom: (z: number) => { zoom = z; },
      setCenter: (lng: number, lat: number) => { center.lng = lng; center.lat = lat; },
      fireAtlasLife: (detail: boolean) => {
        fakeWindow.dispatchEvent({ type: 'atlas-life', detail } as unknown as Event);
      },
      mqlSet: (v: boolean) => {
        mql.matches = v;
        for (const fn of mqlListeners) fn({});
      },
    };
  }

  it('sin import estático de three, con dynamic import y listeners de vida/movimiento', () => {
    const src = fsRead(new URL('../src/matches.ts', import.meta.url), 'utf8');
    const staticThreeImport = /^\s*import\s+(?!type\b)[^;]*from\s+['"]three['"]/m;
    expect(staticThreeImport.test(src)).toBe(false);
    expect(src).toContain("import('three')");
    expect(src).toContain("'atlas-life'");
    expect(src).toContain('prefers-reduced-motion');
    expect(src).toContain('frustumCulled = false');
  });

  it('renderiza solo las 3 canchas más cercanas a <= 600 m desde zoom 17, <= 5 draw calls y < 60 tris/jugador', async () => {
    const h = await setupHarness();
    try {
      const layer = h.layer;
      expect(layer.id).toBe('matches-3d');
      expect(layer.type).toBe('custom');
      expect(layer.renderingMode).toBe('3d');
      expect(layer.isReady()).toBe(true);
      expect(MATCHES_MIN_ZOOM).toBe(17);
      expect(MATCHES_DRAW_CALLS).toBeLessThanOrEqual(5);

    const state = layer.getRenderState();
      expect(state.pitches).toBe(3);
      expect(state.pitches).toBeLessThanOrEqual(MAX_ACTIVE_PITCHES);
      expect(state.active).toBe(true);
      expect(state.drawCalls).toBeLessThanOrEqual(5);

      const internals = layer as unknown as LayerInternals;
      for (const m of [internals.shirtMesh, internals.shortsMesh, internals.headMesh, internals.legsMesh, internals.ballMesh]) {
        expect(m).not.toBeNull();
        expect(m!.frustumCulled).toBe(false);
      }
      const tShirt = triCount(internals.shirtMesh!.geometry);
      const tShorts = triCount(internals.shortsMesh!.geometry);
      const tHead = triCount(internals.headMesh!.geometry);
      const tLeg = triCount(internals.legsMesh!.geometry);
      expect(tShirt + tShorts + tHead + 2 * tLeg).toBeLessThan(60);
      expect(tShirt + tShorts + tHead + 2 * tLeg).toBe(MAX_TRIANGLES_PER_PLAYER);

      const headPos = internals.headMesh!.geometry.getAttribute('position');
      let maxHeadY = -Infinity;
      for (let i = 0; i < headPos.count; i++) maxHeadY = Math.max(maxHeadY, headPos.array[i * 3 + 1]);
      expect(maxHeadY).toBeCloseTo(PLAYER_HEIGHT_M, 6);

      // 23 players on stadium soccer pitch + others from next 2 pitches; legs = 2x players, balls <= 3 and >= 1.
      expect(internals.legsMesh!.count).toBe(internals.shirtMesh!.count * 2);
      expect(internals.ballMesh!.count).toBe(state.pitches);
      expect(internals.ballMesh!.count).toBeGreaterThanOrEqual(1);

      // Shirt colours contrast between teams and every player has placement inside its pitch.
      const shirtCol = internals.shirtMesh!.instanceColor!.array;
      expect(Array.from(shirtCol.slice(0, 3))).not.toEqual(Array.from(shirtCol.slice(11 * 3, 11 * 3 + 3)));

      // Verify instance translations correspond to pitch centres in local meters (no giant origin projection bugs).
      const sim0 = internals.activeSims[0]!;
      const shirtArr = (internals.shirtMesh as unknown as { instanceMatrix: { array: Float32Array } }).instanceMatrix.array;
      const p0 = sim0.players[0];
      const expectedOrigin = { east: 0, north: 0 };
      lngLatToLocalMetersInto(sim0.pitch.lng, sim0.pitch.lat, [-98.7525, 20.1175], expectedOrigin);
      const th = (sim0.pitch.heading * Math.PI) / 180;
      const ex = expectedOrigin.east + p0.x * Math.sin(th) + p0.y * Math.cos(th);
      const ny = expectedOrigin.north + p0.x * Math.cos(th) + p0.y * -Math.sin(th);
      expect(shirtArr[12]).toBeCloseTo(ex, 3);
      expect(shirtArr[14]).toBeCloseTo(-ny, 3);

      // Nearest-3 bound respected for arbitrary camera near city centre too.
      const centerPick = pitches[10];
      h.setCenter(centerPick.lng, centerPick.lat);
      layer.handleCameraChange();
      const nearExpected = selectNearestPitches(pitches, centerPick.lng, centerPick.lat);
      expect(layer.getRenderState().pitches).toBe(nearExpected.length);
      expect(layer.getRenderState().pitches).toBeLessThanOrEqual(3);

      h.fetchMock.mockClear();
      expect(MATCHES_MAX_DIST_M).toBe(600);
    } finally {
      h.layer.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('simula a <= 30 pasos/s y NUNCA llama triggerRepaint pausado, fuera de rango, en 2D, pestaña oculta o reduced motion', async () => {
    const h = await setupHarness();
    const layer = h.layer;
    const internals = layer as unknown as LayerInternals;
    try {
      expect(internals.activeSims[0]).not.toBeNull();
      const sim0 = internals.activeSims[0]!;
      const t0 = sim0.time;

      // 60 ticks at 60 Hz -> ~1.0 s of sim time (capped at 30 Hz -> <= 31 steps of ~1/30 s).
      let now = 10_000;
      h.repaint.mockClear();
      for (let i = 0; i < 60; i++) {
        expect(layer.tick(now)).toBe(true);
        now += 1000 / 60;
      }
      expect(sim0.time - t0).toBeGreaterThan(0.8);
      expect(sim0.time - t0).toBeLessThanOrEqual(1.05);
      await new Promise((r) => setTimeout(r, 60)); // repintado por temporizador compartido
      expect(h.repaint.mock.calls.length).toBeGreaterThan(0);

      // 1) atlas-life pauses immediately, no repaint, no sim advance.
      h.fireAtlasLife(false);
      expect(layer.isPlaying()).toBe(false);
      h.repaint.mockClear();
      const pausedTime = sim0.time;
      now += 100;
      for (let i = 0; i < 12; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(h.repaint).not.toHaveBeenCalled();
      expect(sim0.time).toBe(pausedTime);

      // Explicit setPlaying(false) while already paused also never repaints.
      layer.setPlaying(false);
      layer.handleCameraChange();
      expect(h.repaint).not.toHaveBeenCalled();

      // Resume via atlas-life true -> kicks repaint and simulates again.
      h.fireAtlasLife(true);
      expect(layer.isPlaying()).toBe(true);
      expect(h.repaint.mock.calls.length).toBeGreaterThan(0);

      // 2) Out of range (> 600 m from all pitches).
      h.setCenter(-98.2, 19.5);
      h.repaint.mockClear();
      for (let i = 0; i < 12; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(layer.getRenderState().pitches).toBe(0);
      expect(layer.getRenderState().active).toBe(false);
      expect(h.repaint).not.toHaveBeenCalled();
      layer.handleCameraChange();
      layer.setMode3D(true);
      expect(h.repaint).not.toHaveBeenCalled();

      // 3) 2D mode while pitch in range and playing.
      h.setCenter(pitches.find((p) => p.stadium)!.lng, pitches.find((p) => p.stadium)!.lat);
      layer.setMode3D(false);
      h.repaint.mockClear();
      for (let i = 0; i < 12; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(h.repaint).not.toHaveBeenCalled();
      layer.setMode3D(true);
      expect(h.repaint.mock.calls.length).toBeGreaterThan(0);

      // Zoom below 17 also blocks animation and repaint.
      h.setZoom(16.8);
      h.repaint.mockClear();
      for (let i = 0; i < 6; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(h.repaint).not.toHaveBeenCalled();
      h.setZoom(18);

      // 4) Tab hidden -> no repaint.
      h.docStub.hidden = true;
      h.repaint.mockClear();
      for (let i = 0; i < 12; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(h.repaint).not.toHaveBeenCalled();
      layer.setMode3D(true);
      layer.handleCameraChange();
      expect(h.repaint).not.toHaveBeenCalled();
      h.docStub.hidden = false;

      // 5) prefers-reduced-motion -> no repaint.
      h.mqlSet(true);
      h.repaint.mockClear();
      for (let i = 0; i < 12; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 40;
      }
      expect(h.repaint).not.toHaveBeenCalled();
      layer.setMode3D(true);
      layer.handleCameraChange();
      expect(h.repaint).not.toHaveBeenCalled();

      // Restoring motion resumes cleanly.
      h.mqlSet(false);
      expect(layer.tick(now)).toBe(true);
      expect(h.repaint.mock.calls.length).toBeGreaterThan(0);

      // Dispose removes window listener: later atlas-life false does not change playing.
      layer.dispose();
      h.fireAtlasLife(false);
      expect(layer.isPlaying()).toBe(true);
    } finally {
      layer.dispose();
      vi.unstubAllGlobals();
    }
  });
});
