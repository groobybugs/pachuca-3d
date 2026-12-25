import { describe, expect, it, vi } from 'vitest';
import { buildCraft, type CraftKind } from '../src/aircraftGeometry';
import {
  CIRCUIT_STEP_S, PLANE_COUNT, buildCircuit, buildHeliRoutes, parseFlightData, sampleHeli, samplePlane, writeCraftMatrix,
  type CraftState,
} from '../src/flightMath';
import { FLIGHTS_LAYER_ID, Flights3DLayer } from '../src/flights';
import { lngLatToLocalMetersInto } from '../src/matchMath';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const { readFileSync } = (await import('node:fs')) as unknown as { readFileSync: (p: URL, encoding: string) => string };
const ORIGIN = [-98.783, 20.0767] as const;
const data = parseFlightData(JSON.parse(readFileSync(new URL('../public/data/vuelos.json', import.meta.url), 'utf8')));
const osm = JSON.parse(readFileSync(new URL('../pipeline/source/osm_aeropuerto.json', import.meta.url), 'utf8')) as {
  elements: Array<{ id: number; tags: Record<string, string>; geometry?: Array<{ lon: number; lat: number }> }>;
};
const local = (lng: number, lat: number): [number, number] => {
  const o = { east: 0, north: 0 };
  lngLatToLocalMetersInto(lng, lat, ORIGIN, o);
  return [o.east, o.north];
};
const state = (): CraftState => ({ east: 0, north: 0, height: 0, heading: 0, pitch: 0, bank: 0 });
const circuit = buildCircuit(data, ORIGIN);
const a = local(...data.runway[0]);
const b = local(...data.runway[1]);
const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
const runwayFrame = (e: number, n: number): [number, number] => [(e - a[0]) * u[0] + (n - a[1]) * u[1], (e - a[0]) * u[1] - (n - a[1]) * u[0]];
const segment = (e: number, n: number, p: number[], q: number[]): number => {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const t = Math.max(0, Math.min(1, ((e - p[0]) * dx + (n - p[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(e - p[0] - dx * t, n - p[1] - dy * t);
};
const taxi = data.taxi.map((p) => local(...p));
const onTaxi = (e: number, n: number): number => Math.min(...taxi.slice(1).map((q, i) => segment(e, n, taxi[i], q)));

describe('vuelos · circuito sobre pista y rodaje reales', () => {
  it('pista y rodaje salen de OSM', () => {
    const runway = osm.elements.find((e) => e.tags.aeroway === 'runway')!.geometry!;
    expect(data.runway[1][0]).toBeCloseTo(runway[runway.length - 1].lon, 6);
    expect(data.taxi).toHaveLength(osm.elements.find((e) => e.id === 685579293)!.geometry!.length);
  });

  it('en tierra nunca sale de la pista ni de la calle de rodaje', () => {
    for (let i = 0; i < circuit.count; i++) {
      if (circuit.height[i] > 0.5) continue;
      const [s, lateral] = runwayFrame(circuit.east[i], circuit.north[i]);
      const onRunway = Math.abs(lateral) < 12.5 && s > 0 && s < len;
      expect(onRunway || onTaxi(circuit.east[i], circuit.north[i]) < 4, `muestra ${i}`).toBe(true);
    }
  });

  it('despega antes del final, vuela a 300 m y siempre por el este', () => {
    let top = 0;
    for (let i = 0; i < circuit.count; i++) {
      const [s, lateral] = runwayFrame(circuit.east[i], circuit.north[i]);
      top = Math.max(top, circuit.height[i]);
      if (circuit.height[i] > 0.5) expect(lateral).toBeGreaterThan(-15);
      if (Math.abs(lateral) > 700) expect(circuit.height[i]).toBeGreaterThan(150);
      if (Math.abs(lateral) < 15 && s > len) expect(circuit.height[i]).toBeGreaterThan(30);
    }
    expect(top).toBeGreaterThan(295);
    expect(top).toBeLessThan(305);
  });

  it('nunca hay dos aviones en la pista; el que espera queda en su punto, a más de 28 m del eje', () => {
    const out = Array.from({ length: PLANE_COUNT }, state);
    for (let t = 0; t < circuit.duration; t += 0.5) {
      let onRunway = 0;
      out.forEach((o, i) => {
        samplePlane(circuit, i, t, o);
        const [s, lateral] = runwayFrame(o.east, o.north);
        if (o.height < 5 && Math.abs(lateral) < 12.5 && s > 0 && s < len) onRunway++;
      });
      expect(onRunway).toBeLessThanOrEqual(1);
      for (let i = 0; i < out.length; i++) for (let j = 0; j < i; j++) expect(Math.hypot(out[i].east - out[j].east, out[i].north - out[j].north)).toBeGreaterThan(28);
    }
  });

  it('avanza sin saltos, con velocidad y alabeo creíbles', () => {
    for (let i = 0; i < circuit.count; i++) {
      const j = (i + 1) % circuit.count;
      const speed = Math.hypot(circuit.east[j] - circuit.east[i], circuit.north[j] - circuit.north[i]) / CIRCUIT_STEP_S;
      expect(speed).toBeLessThan(62);
      expect(Math.abs(circuit.bank[i])).toBeLessThan(0.6);
      expect(Math.abs(circuit.pitch[i])).toBeLessThan(0.25);
      if (circuit.height[i] < 0.3) expect(circuit.bank[i]).toBeCloseTo(0, 1);
    }
  });
});

describe('vuelos · helicópteros entre helipuertos reales', () => {
  const routes = buildHeliRoutes(data, ORIGIN);
  it('usa helipuertos distintos y la azotea de Vía Dorada a 81 m', () => {
    expect(new Set(data.heliRoutes.flat()).size).toBe(data.heliRoutes.length * 2);
    expect(data.pads.filter((p) => p[2] === 81)).toHaveLength(1);
  });

  it('se posa exacto en ambas plataformas y libra 180 m en crucero', () => {
    routes.forEach((r, k) => {
      const [i, j] = data.heliRoutes[k];
      const o = state();
      let top = 0, atA = false, atB = false, previous: number[] | null = null;
      for (let t = 0; t < 900; t += 0.25) {
        sampleHeli(r, data.pads[i][2], data.pads[j][2], t, o);
        top = Math.max(top, o.height);
        if (Math.hypot(o.east - r.ae, o.north - r.an) < 0.01 && Math.abs(o.height - data.pads[i][2]) < 0.01) atA = true;
        if (Math.hypot(o.east - r.be, o.north - r.bn) < 0.01 && Math.abs(o.height - data.pads[j][2]) < 0.01) atB = true;
        if (previous) expect(Math.hypot(o.east - previous[0], o.north - previous[1], o.height - previous[2]) / 0.25).toBeLessThan(75);
        previous = [o.east, o.north, o.height];
      }
      expect(atA && atB).toBe(true);
      expect(top).toBeCloseTo(Math.max(data.pads[i][2], data.pads[j][2]) + 180, 0);
    });
  });
});

describe('vuelos · modelos y capa', () => {
  it('modelos ligeros, con envergadura real y apoyados en el suelo', () => {
    const span: Record<CraftKind, number> = { single: 11, twin: 16.6, jet: 15.5, heli: 2.2, heliLarge: 2.6 };
    for (const kind of Object.keys(span) as CraftKind[]) {
      const { mesh } = buildCraft(kind);
      expect(mesh.triangles, kind).toBeLessThan(450);
      let minX = 9, maxX = -9, minY = 9;
      for (let i = 0; i < mesh.positions.length; i += 3) {
        minX = Math.min(minX, mesh.positions[i]);
        maxX = Math.max(maxX, mesh.positions[i]);
        minY = Math.min(minY, mesh.positions[i + 1]);
      }
      expect(Math.abs(maxX - minX - span[kind]), kind).toBeLessThan(0.6);
      expect(Math.abs(minY), kind).toBeLessThan(0.05);
    }
  });

  it('la matriz mira al rumbo y un alabeo positivo baja el ala derecha', () => {
    const m = new Float32Array(16);
    writeCraftMatrix(m, 0, { ...state(), heading: Math.PI / 2, bank: 0.3 }, 0, 1);
    expect(m[8]).toBeCloseTo(1, 5); // frente al este
    expect(-m[1]).toBeLessThan(0); // derecha (-X) hacia abajo
    const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
    expect(det).toBeCloseTo(1, 5);
  });

  it('no pide cuadros por debajo del zoom mínimo ni en 2D', () => {
    const triggerRepaint = vi.fn();
    const map = { getZoom: () => 12, triggerRepaint, on: vi.fn(), off: vi.fn() };
    const layer = new Flights3DLayer(map as never);
    expect(layer.id).toBe(FLIGHTS_LAYER_ID);
    layer.setMode3D(true);
    layer.render({} as never, {} as never);
    layer.setMode3D(false);
    layer.dispose();
    expect(triggerRepaint).not.toHaveBeenCalled();
  });
});
