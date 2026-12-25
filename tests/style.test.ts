import { unlessCovered } from '../src/farFacades';
import { describe, expect, it } from 'vitest';
import { HEIGHT_COLORS } from '../src/data';
import {
  CLOCK_BUILDING_CENTROID,
  CLOCK_BUILDING_FEATURE_ID,
  CLOCK_BUILDING_FILTER,
  FACADE_SWATCH_COLORS,
  GROUND_COLOR,
  PARKS_FLAT_COLOR,
  STREET_COLORS,
  buildBaseStyle,
  cityLayerDefinitions,
  graticuleGeoJSON,
  landmarksGeoJSON,
  roadGroupExpr,
} from '../src/style';
import { STREETS_DETAIL_ZOOM, groundPxPerMeter } from '../src/streets';
import { buildDemSource } from '../src/terrain';

type NodeRequire = ((id: string) => unknown) & { resolve: (id: string) => string };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as { createRequire: (url: string) => NodeRequire };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fsMod = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };
const mlRequire = moduleMod.createRequire(moduleMod.createRequire(import.meta.url).resolve('maplibre-gl/package.json'));

const styleSpec = mlRequire('@maplibre/maplibre-gl-style-spec') as {
  createExpression: (expr: unknown, spec?: Record<string, unknown>) => {
    result: string;
    value?: { evaluate: (globals: Record<string, unknown>, feature?: Record<string, unknown>) => unknown };
  };
  validateStyleMin: (style: unknown) => Array<{ message: string }>;
  v8: { paint_line: Record<string, Record<string, unknown>> };
};

function hexChannels(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relLuminance(hex: string): number {
  const [r, g, b] = hexChannels(hex).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const la = relLuminance(a);
  const lb = relLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function rgbDistance(a: string, b: string): number {
  const ca = hexChannels(a);
  const cb = hexChannels(b);
  return Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]);
}

describe('estilo cartográfico local', () => {
  const layers = cityLayerDefinitions();

  it('usa únicamente source-layers del contrato: buildings, roads y parks', () => {
    const sourceLayers = new Set(layers.map((l) => (l as { 'source-layer'?: string })['source-layer']));
    expect(sourceLayers).toEqual(new Set(['buildings', 'roads', 'parks']));
    for (const l of layers) expect((l as { source?: string }).source).toBe('city');
  });

  it('extruye con propiedad numérica h y colorea por source measured|floors|estimated', () => {
    const b = layers.find((l) => l.id === 'buildings-3d');
    expect(b).toBeDefined();
    expect(b?.type).toBe('fill-extrusion');
    const paint = JSON.stringify(b?.paint);
    expect(paint).toContain('"h"');
    expect(paint).toContain('source');
    expect(paint).toContain(HEIGHT_COLORS.measured);
    expect(paint).toContain(HEIGHT_COLORS.floors);
    expect(paint).toContain(HEIGHT_COLORS.estimated);
    expect((b?.paint as Record<string, unknown>)['fill-extrusion-base']).toEqual(unlessCovered(0));
  });

  it('jerarquiza calles con carcasa, rellenos por clase y etiquetas de nombre', () => {
    const ids = layers.map((l) => l.id);
    for (const expected of ['roads-casing', 'roads-major', 'roads-secondary', 'roads-local', 'roads-path', 'roads-label-major', 'roads-label-local']) {
      expect(ids).toContain(expected);
    }
    expect(JSON.stringify(roadGroupExpr)).toContain('primary');
    expect(JSON.stringify(roadGroupExpr)).toContain('footway');
    const casing = layers.find((l) => l.id === 'roads-casing');
    const casingWidth = (casing?.paint as Record<string, unknown>)['line-width'] as unknown[];
    expect(Array.isArray(casingWidth)).toBe(true);
    expect(casingWidth[0]).toBe('interpolate');
    expect(JSON.stringify(casingWidth)).not.toContain('"case"');
    for (const l of layers) {
      const lw = (l.paint as Record<string, unknown> | undefined)?.['line-width'] as unknown[] | undefined;
      if (Array.isArray(lw)) expect(lw[0]).not.toBe('case');
    }
  });

  it('mantiene el filtro del Reloj separado y acotado al feature id del build', () => {
    const b = layers.find((l) => l.id === 'buildings-3d');
    expect(b).not.toHaveProperty('filter');
    expect(CLOCK_BUILDING_FEATURE_ID).toBe(81099);
    expect(CLOCK_BUILDING_CENTROID).toEqual([-98.7318009, 20.1275717]);
    expect(JSON.stringify(CLOCK_BUILDING_FILTER)).toContain('81099');
  });

  it('construye estilo base sin URLs externas ni tokens, con suelo tierra, luz soleada y cielo con niebla', () => {
    const style = buildBaseStyle([-98.795, 20.05, -98.71, 20.155], []);
    const serialized = JSON.stringify(style);
    expect(serialized).not.toMatch(/https?:\/\//);
    expect(style.glyphs).toBeUndefined();
    expect(style.light).toBeDefined();
    const layerIds = style.layers.map((l) => l.id);
    expect(layerIds).toContain('paper');
    expect(layerIds).toContain('graticule-minor');
    expect(layerIds).toContain('landmarks-label');

    const paper = style.layers.find((l) => l.id === 'paper');
    expect((paper?.paint as Record<string, unknown>)['background-color']).toBe(GROUND_COLOR);
    expect(GROUND_COLOR).not.toBe('#f1eadc');
    // Contraste visible entre tierra cálida y banquetas claras (#d9d2c6).
    expect(rgbDistance(GROUND_COLOR, STREET_COLORS.sidewalk)).toBeGreaterThan(30);

    const light = style.light as unknown as { intensity: number; color: string };
    expect(light.intensity).toBeGreaterThan(0.35);

    const sky = (style as unknown as { sky?: Record<string, unknown> }).sky;
    expect(sky).toBeDefined();
    expect(JSON.stringify(sky?.['sky-color'])).toContain('#5b97d6');
    expect(JSON.stringify(sky?.['horizon-color'])).toContain('#f2cfa4');
    expect(sky?.['fog-color']).toBeDefined();
    expect(JSON.stringify(sky?.['fog-ground-blend'])).toContain('"zoom"');
    expect(JSON.stringify(sky?.['atmosphere-blend'])).toContain('interpolate');
  });

  it('genera graticulado matemático real y puntos GeoJSON desde el índice', () => {
    const g = graticuleGeoJSON([-98.795, 20.05, -98.71, 20.155]);
    expect(g.features.length).toBeGreaterThan(10);
    expect(g.features.some((f) => Boolean(f.properties?.label))).toBe(true);
    const lm = landmarksGeoJSON([
      { id: 'r', name: 'Reloj', center: [-98.758, 20.091], description: '', source: 'https://x.example', model: true, height_m: 40 },
    ]);
    expect(lm.features[0].geometry.coordinates).toEqual([-98.758, 20.091]);
  });

  it('fuente DEM usa codificación Terrarium y límites de zoom declarados', () => {
    const src = buildDemSource({ minzoom: 11, maxzoom: 14 });
    expect(src.type).toBe('raster-dem');
    expect(src.encoding).toBe('terrarium');
    expect(src.minzoom).toBe(11);
    expect(src.maxzoom).toBe(14);
    expect(src.tiles?.[0]).toMatch(/^pachuca-dem:\/\//);
  });

  it('anchos de calle en metros reales por clase con interpolación exponencial base 2', () => {
    const find = (id: string) => layers.find((l) => l.id === id)!;
    const widthExpr = (id: string) => (find(id).paint as Record<string, unknown>)['line-width'];
    const evalMeters = (id: string, z: number, cls: string): number => {
      const c = styleSpec.createExpression(widthExpr(id), styleSpec.v8.paint_line['line-width']);
      expect(c.result).toBe('success');
      const px = c.value!.evaluate({ zoom: z }, { properties: { class: cls } }) as number;
      return px / groundPxPerMeter(z);
    };

    for (const z of [15.5, 16, 17, 18.4, 20]) {
      expect(evalMeters('roads-major', z, 'primary')).toBeCloseTo(10.5, 6);
      expect(evalMeters('roads-major', z, 'motorway')).toBeCloseTo(13, 6);
      expect(evalMeters('roads-secondary', z, 'secondary')).toBeCloseTo(8.5, 6);
      expect(evalMeters('roads-secondary', z, 'tertiary')).toBeCloseTo(7.5, 6);
      expect(evalMeters('roads-local', z, 'residential')).toBeCloseTo(6.2, 6);
      expect(evalMeters('roads-bus-corridor', z, 'busway')).toBeCloseTo(7.4, 6);
      // Cada zoom extra duplica exactamente el ancho en píxeles (base 2).
      const w0 = evalMeters('roads-major', z, 'primary');
      const c = styleSpec.createExpression(widthExpr('roads-major'), styleSpec.v8.paint_line['line-width']);
      const px0 = c.value!.evaluate({ zoom: z }, { properties: { class: 'primary' } }) as number;
      const px1 = c.value!.evaluate({ zoom: z + 1 }, { properties: { class: 'primary' } }) as number;
      expect(px1 / px0).toBeCloseTo(2, 8);
      expect(w0).toBeCloseTo(10.5, 6);
    }

    // Banquetas carcasa más anchas que asfalto y línea de guarnición más ancha que banquetas.
    const casingM = evalMeters('roads-casing', 17, 'primary');
    const kerbM = evalMeters('roads-kerb', 17, 'primary');
    expect(casingM).toBeGreaterThan(10.5 + 3);
    expect(kerbM).toBeGreaterThan(casingM);
    expect(kerbM - casingM).toBeLessThan(1.2);
  });

  it('asfalto gris cálido en rango #8d8a86..#a5a19a, banquetas #d9d2c6 y jerarquía dorada/durazno/blanca al alejar', () => {
    const low = hexChannels('#8d8a86');
    const high = hexChannels('#a5a19a');
    for (const hex of [STREET_COLORS.asphaltMajor, STREET_COLORS.asphaltSecondary, STREET_COLORS.asphaltLocal]) {
      const ch = hexChannels(hex);
      for (let i = 0; i < 3; i++) {
        expect(ch[i]).toBeGreaterThanOrEqual(low[i]);
        expect(ch[i]).toBeLessThanOrEqual(high[i]);
      }
      expect(hex).not.toBe('#000000');
    }

    const colorJson = (id: string) => JSON.stringify((layers.find((l) => l.id === id)!.paint as Record<string, unknown>)['line-color']);
    expect(colorJson('roads-major')).toContain(STREET_COLORS.avenueGold);
    expect(colorJson('roads-major')).toContain(STREET_COLORS.asphaltMajor);
    expect(colorJson('roads-major')).toContain(String(STREETS_DETAIL_ZOOM));
    expect(colorJson('roads-secondary')).toContain(STREET_COLORS.secondaryPeach);
    expect(colorJson('roads-secondary')).toContain(STREET_COLORS.asphaltSecondary);
    expect(colorJson('roads-local')).toContain(STREET_COLORS.localWhite);
    expect(colorJson('roads-local')).toContain(STREET_COLORS.asphaltLocal);
    expect(colorJson('roads-casing')).toContain(STREET_COLORS.sidewalk);
    expect(STREET_COLORS.sidewalk).toBe('#d9d2c6');
  });

  it('corredor Tuzobús terracota, líneas discontinuas mayores, medianas solo con dato y pavimento peatonal', () => {
    const find = (id: string) => layers.find((l) => l.id === id);
    const bus = find('roads-bus-corridor')!;
    expect((bus.paint as Record<string, unknown>)['line-color']).toBe(STREET_COLORS.busLane);
    const busFilter = JSON.stringify((bus as unknown as { filter?: unknown }).filter);
    expect(busFilter).toContain('tuzobús');
    expect(busFilter).toContain('busway');

    for (const id of ['roads-local', 'roads-major', 'roads-casing']) {
      expect(JSON.stringify((find(id)! as unknown as { filter?: unknown }).filter)).toContain('tuzobús');
    }

    const dash = find('roads-centerline-major')!;
    expect(dash.minzoom).toBeGreaterThanOrEqual(STREETS_DETAIL_ZOOM);
    expect((dash.paint as Record<string, unknown>)['line-dasharray']).toBeDefined();
    expect(JSON.stringify((dash as unknown as { filter?: unknown }).filter)).toContain('tuzobús');

    // Mediana amarilla solo si el dato prueba doble sentido (oneway=no, lanes>=2).
    const median = find('roads-median-two-way')!;
    const mf = JSON.stringify((median as unknown as { filter?: unknown }).filter);
    expect(mf).toContain('oneway');
    expect(mf).toContain('lanes');
    expect(mf).toContain('"no"');

    const ped = find('roads-pedestrian')!;
    expect(JSON.stringify((ped as unknown as { filter?: unknown }).filter)).toContain('pedestrian');
    expect((ped.paint as Record<string, unknown>)['line-color']).toBe(STREET_COLORS.pedestrianPaving);
    expect(JSON.stringify((find('roads-path')! as unknown as { filter?: unknown }).filter)).toContain('pedestrian');
  });

  it('calles debajo de edificios 3D y etiquetas encima, con halo blanco, texto oscuro y poca repetición', () => {
    const idx = (id: string) => layers.findIndex((l) => l.id === id);
    const bIdx = idx('buildings-3d');
    for (const id of ['roads-casing', 'roads-major', 'roads-secondary', 'roads-local', 'roads-bus-corridor', 'roads-path']) {
      expect(idx(id)).toBeLessThan(bIdx);
    }

    for (const [id, asphalt] of [
      ['roads-label-major', STREET_COLORS.asphaltMajor],
      ['roads-label-local', STREET_COLORS.asphaltLocal],
    ] as const) {
      const l = layers.find((x) => x.id === id)!;
      expect(idx(id)).toBeGreaterThan(bIdx);
      const layout = l.layout as Record<string, unknown>;
      const paint = l.paint as Record<string, unknown>;
      expect(Number(layout['symbol-spacing'])).toBeGreaterThanOrEqual(650);
      expect(layout['symbol-placement']).toBe('line');
      expect(String(paint['text-halo-color'])).toContain('255');
      expect(Number(paint['text-halo-width'])).toBeGreaterThanOrEqual(1.5);
      expect(contrastRatio(String(paint['text-color']), asphalt)).toBeGreaterThanOrEqual(4.5);
      const f = JSON.stringify((l as unknown as { filter?: unknown }).filter);
      expect(f).toContain('tuzobús');
      expect(f).toContain('name');
    }
  });

  it('el estilo completo combinado pasa validación oficial MapLibre style-spec', () => {
    const base = buildBaseStyle([-98.795, 20.05, -98.71, 20.155], []);
    const combined = {
      ...base,
      sources: {
        ...base.sources,
        city: { type: 'vector', tiles: ['local://{z}/{x}/{y}'] },
      },
      layers: [...base.layers, ...layers],
    };
    expect(styleSpec.validateStyleMin(combined).map((e) => e.message)).toEqual([]);
  });

  it('UI Vida, leyenda plegable y muestras coinciden con los colores reales del estilo', () => {
    const html = new TextDecoder().decode(fsMod.readFileSync(new URL('../index.html', import.meta.url)));
    const mainSrc = new TextDecoder().decode(fsMod.readFileSync(new URL('../src/main.ts', import.meta.url)));

    const navStart = html.indexOf('<nav class="map-controls"');
    const navEnd = html.indexOf('</nav>', navStart);
    const navHtml = html.slice(navStart, navEnd);
    expect(navHtml).toContain('id="btn-vida"');
    expect(navHtml).toContain('aria-label="Activar o pausar tráfico simulado"');
    expect(navHtml).toContain('aria-pressed="true"');
    expect(navHtml).toContain('>Vida</button>');

    const legStart = html.indexOf('<aside class="legend-card"');
    const legEnd = html.indexOf('</aside>', legStart);
    const legHtml = html.slice(legStart, legEnd);
    expect(legHtml).toContain('Tráfico simulado');
    expect(legHtml).toContain(`class="sw sw-road-asphalt" style="background:${STREET_COLORS.asphaltMajor}"`);
    expect(legHtml).toContain(`class="sw sw-road-sidewalk" style="background:${STREET_COLORS.sidewalk}"`);
    expect(legHtml).toContain(`class="sw sw-road-bus" style="background:${STREET_COLORS.busLane}"`);
    expect(legHtml).toContain(`class="sw sw-road-avenue" style="background:${STREET_COLORS.avenueGold}"`);
    expect(legHtml).toContain(`background:${PARKS_FLAT_COLOR}`);
    expect(legHtml).toContain(`background:${FACADE_SWATCH_COLORS.marfil}`);
    expect(legHtml).toContain(`background:${FACADE_SWATCH_COLORS.ladrillo}`);
    expect(html).not.toContain('#c8d8df');
    expect(legHtml).toContain('id="btn-alturas"');
    expect(legHtml).toContain('id="btn-fachadas"');

    expect(mainSrc).toContain('prefers-reduced-motion');
    expect(mainSrc).toContain('createAtlasLifeEvent');
    expect(mainSrc).toContain('installCrosswalks');
    expect(mainSrc).toContain('is-collapsed');

    for (const copy of ['Vida', 'Activar o pausar tráfico simulado', 'Tráfico simulado', 'Corredor Tuzobús', 'Banquetas', 'Avenida (vista general)']) {
      expect(copy).not.toContain('—');
      expect(/[\u{1F300}-\u{1FAFF}]/u.test(copy)).toBe(false);
    }
  });
});
