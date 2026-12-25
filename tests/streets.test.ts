import { describe, expect, it } from 'vitest';
import { CROSSWALK_COLOR } from '../src/streets';
import {
  ASPHALT_WIDTH_M,
  CROSSWALK_LAYER_ID,
  CROSSWALK_SOURCE,
  STREETS_DETAIL_ZOOM,
  STREET_COLORS,
  ATLAS_LIFE_EVENT,
  computeCrosswalks,
  createAtlasLifeEvent,
  crosswalkLayerDefinition,
  defaultLifeEnabled,
  groundPxPerMeter,
  lngLatFromLocalMeters,
  localMetersFromLngLat,
  meterWidthExpr,
  busLaneMExpr,
  localAsphaltMExpr,
  secondaryAsphaltMExpr,
  majorAsphaltMExpr,
  BUS_LANE_WIDTH_M,
} from '../src/streets';
import type { CrosswalkRoadInput } from '../src/streets';

// APIs Node en tiempo de ejecución de Vitest (tsconfig types solo vite/client).
type NodeRequire = ((id: string) => unknown) & { resolve: (id: string) => string };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as { createRequire: (url: string) => NodeRequire };
const mlRequire = moduleMod.createRequire(moduleMod.createRequire(import.meta.url).resolve('maplibre-gl/package.json'));

const styleSpec = mlRequire('@maplibre/maplibre-gl-style-spec') as {
  createExpression: (expr: unknown, spec?: Record<string, unknown>) => {
    result: string;
    value?: { evaluate: (globals: Record<string, unknown>, feature?: Record<string, unknown>) => unknown };
  };
  validateStyleMin: (style: unknown) => Array<{ message: string }>;
  v8: { paint_line: Record<string, Record<string, unknown>> };
};

const ORIGIN: [number, number] = [-98.7318, 20.1275];

function lineMeters(pointsM: Array<[number, number]>): number[][] {
  return pointsM.map(([x, y]) => lngLatFromLocalMeters(x, y, ORIGIN));
}

function straightPoints(x0: number, y0: number, x1: number, y1: number, steps = 16): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
  }
  return pts;
}

function road(
  className: string,
  name: string,
  ptsM: Array<[number, number]>,
  id: string | number,
): CrosswalkRoadInput {
  return { id, className, name, coordinates: lineMeters(ptsM) };
}

interface PolyStats {
  cx: number;
  cy: number;
  spanX: number;
  spanY: number;
}

function polygonStats(polys: number[][][][]): PolyStats[] {
  return polys.map((poly) => {
    const ring = poly[0];
    const pts = ring.slice(0, -1).map(([lng, lat]) => localMetersFromLngLat(lng, lat, ORIGIN));
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return {
      cx: (Math.min(...xs) + Math.max(...xs)) / 2,
      cy: (Math.min(...ys) + Math.max(...ys)) / 2,
      spanX: Math.max(...xs) - Math.min(...xs),
      spanY: Math.max(...ys) - Math.min(...ys),
    };
  });
}

describe('anchuras métricas y evento de vida', () => {
  it('convierte metros reales a píxeles CSS con escala exacta base 2', () => {
    for (const z of [15, 16, 17.3, 18.5]) {
      expect(groundPxPerMeter(z + 1)).toBeCloseTo(groundPxPerMeter(z) * 2, 10);
    }
  });

  it('el asfalto usa el hueco medido entre fachadas y, sin él, el ancho de la clase', () => {
    for (const expr of [majorAsphaltMExpr, secondaryAsphaltMExpr, localAsphaltMExpr]) {
      expect((expr as unknown[]).slice(0, 2)).toEqual(['coalesce', ['get', 'w']]);
    }
    expect(busLaneMExpr).toEqual(['min', BUS_LANE_WIDTH_M, ['coalesce', ['get', 'w'], BUS_LANE_WIDTH_M]]);
  });

  it('meterWidthExpr produce anchura en metros reales constante en todo el rango de zoom', () => {
    const expr = meterWidthExpr(10.5);
    expect(Array.isArray(expr) && expr[0]).toBe('interpolate');
    expect(JSON.stringify(expr)).toContain('exponential');
    const compiled = styleSpec.createExpression(expr, styleSpec.v8.paint_line['line-width']);
    expect(compiled.result).toBe('success');
    for (const z of [12, 14.2, 15.5, 17, 18.6, 20.4]) {
      const px = compiled.value!.evaluate({ zoom: z }, { properties: {} }) as number;
      expect(px / groundPxPerMeter(z)).toBeCloseTo(10.5, 8);
    }
  });

  it('defaultLifeEnabled respeta prefers-reduced-motion y createAtlasLifeEvent despacha booleano', () => {
    expect(defaultLifeEnabled(false)).toBe(true);
    expect(defaultLifeEnabled(true)).toBe(false);
    const on = createAtlasLifeEvent(true);
    expect(on).toBeInstanceOf(CustomEvent);
    expect(on.type).toBe('atlas-life');
    expect(ATLAS_LIFE_EVENT).toBe('atlas-life');
    expect(on.detail).toBe(true);
    const off = createAtlasLifeEvent(false);
    expect(off.detail).toBe(false);
    expect(typeof off.detail).toBe('boolean');
  });

  it('define anchos reales coherentes por clase de vialidad', () => {
    expect(ASPHALT_WIDTH_M.primary).toBeGreaterThan(ASPHALT_WIDTH_M.secondary);
    expect(ASPHALT_WIDTH_M.secondary).toBeGreaterThan(ASPHALT_WIDTH_M.residential);
    expect(ASPHALT_WIDTH_M.busway).toBeGreaterThan(6);
  });
});

describe('pasos de peatones (cebras) en cruces reales', () => {
  const horiz = road('primary', 'Avenida Central', straightPoints(-200, 0, 200, 0), 1);
  const vert = road('secondary', 'Calle Norte', straightPoints(0, -200, 0, 200), 2);

  it('genera 4 cebrazas orientadas de lado a lado del asfalto en un crucero en cruz real', () => {
    const fc = computeCrosswalks([horiz, vert], { origin: ORIGIN, maxDistanceM: 300 });
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].geometry.type).toBe('MultiPolygon');
    const polys = fc.features[0].geometry.coordinates;
    // 4 cruces (2 sobre A, 2 sobre B) x 4 franjas blancas = 16 polígonos.
    expect(polys).toHaveLength(16);

    for (const poly of polys) {
      expect(poly).toHaveLength(1);
      const ring = poly[0];
      expect(ring.length).toBe(5);
      expect(ring[0]).toEqual(ring[ring.length - 1]);
    }

    const stats = polygonStats(polys);
    // Franjas sobre la avenida horizontal: centradas en y~0, franja larga vertical (9.1 m) y delgada en x (0.5 m).
    const onA = stats.filter((s) => Math.abs(s.cy) < 0.05);
    expect(onA).toHaveLength(8);
    for (const s of onA) {
      expect(Math.abs(s.cx)).toBeGreaterThan(5);
      expect(Math.abs(s.cx)).toBeLessThan(10);
      expect(s.spanY).toBeCloseTo(10.5 - 1.4, 1);
      expect(s.spanX).toBeCloseTo(0.5, 1);
      // Dentro del ancho de asfalto: jamás pisa banquetas ni edificios.
      expect(s.spanY / 2 + Math.abs(s.cy)).toBeLessThan(10.5 / 2);
    }

    // Franjas sobre la calle vertical: centradas en x~0, franja larga horizontal (7.1 m) y delgada en y (0.5 m).
    const onB = stats.filter((s) => Math.abs(s.cx) < 0.05);
    expect(onB).toHaveLength(8);
    for (const s of onB) {
      expect(Math.abs(s.cy)).toBeGreaterThan(6);
      expect(Math.abs(s.cy)).toBeLessThan(11);
      expect(s.spanX).toBeCloseTo(8.5 - 1.4, 1);
      expect(s.spanY).toBeCloseTo(0.5, 1);
    }
  });

  it('en intersección en T omite el brazo inexistente y respeta nodos compartidos OSM', () => {
    // Calle B nace exactamente en el centro (0,0) y solo continúa hacia el norte (y>0).
    const tArm = road('secondary', 'Calle Norte', [[0, -0.4], ...straightPoints(0, 0, 0, 200, 10)], 3);
    const tExact = road('secondary', 'Calle Norte', [[0, 0], ...straightPoints(0, 10, 0, 200, 10)], 4);
    for (const b of [tArm, tExact]) {
      const fc = computeCrosswalks([horiz, b], { origin: ORIGIN, maxDistanceM: 300 });
      expect(fc.features).toHaveLength(1);
      const polys = fc.features[0].geometry.coordinates;
      expect(polys).toHaveLength(12); // 3 cruces válidos x 4 franjas, sin inventar el sur
      const stats = polygonStats(polys);
      const south = stats.filter((s) => s.cy < -5);
      expect(south).toHaveLength(0);
      const northB = stats.filter((s) => Math.abs(s.cx) < 0.05 && s.cy > 5);
      expect(northB).toHaveLength(4);
    }
  });

  it('nunca inventa calles ni extensiones y descarta vías paralelas, secundarias o ángulos de empalme', () => {
    // Extensiones que se cruzarían en (0,0) pero tramos reales no se tocan: 0 cebrazas.
    const shortA = road('primary', 'A', [[-100, 0], [-20, 0]], 5);
    const realB = road('secondary', 'B', [[0, -100], [0, 100]], 6);
    expect(computeCrosswalks([shortA, realB], { origin: ORIGIN, maxDistanceM: 500 }).features).toHaveLength(0);

    // Paralelas separadas: 0.
    const p1 = road('primary', 'P1', straightPoints(-150, 0, 150, 0), 7);
    const p2 = road('primary', 'P2', straightPoints(-150, 18, 150, 18), 8);
    expect(computeCrosswalks([p1, p2], { origin: ORIGIN, maxDistanceM: 500 }).features).toHaveLength(0);

    // Ángulo de 12 grados (empalme rasante): sin cruce peatonal perpendicular plausible.
    const rad12 = (12 * Math.PI) / 180;
    const shallow = road(
      'secondary',
      'S',
      straightPoints(0, 0, 200 * Math.cos(rad12), 200 * Math.sin(rad12), 20),
      9,
    );
    expect(computeCrosswalks([horiz, shallow], { origin: ORIGIN, maxDistanceM: 300 }).features).toHaveLength(0);

    // Cruce con calle residencial local (no vialidad mayor): 0.
    const res = road('residential', 'Calle Local', straightPoints(0, -100, 0, 100), 10);
    expect(computeCrosswalks([horiz, res], { origin: ORIGIN, maxDistanceM: 300 }).features).toHaveLength(0);
  });

  it('limita cebrazas a zonas cercanas a la cámara y deduplica empalmes muy próximos', () => {
    const farA = road('primary', 'Lejana A', straightPoints(-40, 0, 900, 0), 11);
    const farB = road('secondary', 'Lejana B', straightPoints(500, -100, 500, 100), 12);
    // Centro de cálculo en ORIGEN, cruce real a 500 m al este:
    const nearOrigin: [number, number] = ORIGIN;
    expect(computeCrosswalks([farA, farB], { origin: nearOrigin, maxDistanceM: 200 }).features).toHaveLength(0);
    const wide = computeCrosswalks([farA, farB], { origin: nearOrigin, maxDistanceM: 800, maxJunctions: 10 });
    expect(wide.features.length).toBeLessThanOrEqual(1);

    // Varias vías OSM solapadas del mismo corredor no multiplican el mismo cruce.
    const dupA = road('primary', 'Avenida Central', straightPoints(-200, 0.3, 200, 0.3), 13);
    const fc = computeCrosswalks([horiz, dupA, vert], { origin: ORIGIN, maxDistanceM: 300 });
    expect(fc.features.length).toBeLessThanOrEqual(1);
  });

  it('define capa fill de cebrazas desde z15.5 válida según style-spec oficial', () => {
    const layer = crosswalkLayerDefinition();
    expect(layer.id).toBe(CROSSWALK_LAYER_ID);
    expect(layer.type).toBe('fill');
    expect((layer as unknown as { source?: string }).source).toBe(CROSSWALK_SOURCE);
    expect(layer.minzoom).toBe(STREETS_DETAIL_ZOOM);
    expect(CROSSWALK_COLOR).toBe(STREET_COLORS.crosswalk);
    const errors = styleSpec.validateStyleMin({
      version: 8,
      sources: { [CROSSWALK_SOURCE]: { type: 'geojson', data: emptyFC() } },
      layers: [layer],
    });
    expect(errors.map((e) => e.message)).toEqual([]);
  });
});

function emptyFC(): { type: 'FeatureCollection'; features: [] } {
  return { type: 'FeatureCollection', features: [] };
}
