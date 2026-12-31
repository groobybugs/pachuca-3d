import { describe, expect, it } from 'vitest';
import type { LayerSpecification } from 'maplibre-gl';
import {
  PLACE_CATEGORIES,
  PLACE_CATEGORY_COLORS,
  PLACES_ATTRIBUTION,
  PLACES_ICON_PREFIX,
  PLACES_LAYER_IDS,
  PLACES_MAJOR_CATEGORIES,
  PLACES_MAJOR_LAYER,
  PLACES_SECONDARY_LAYER,
  PLACES_SOURCE,
  drawPlaceIcon,
  ensurePlacesLayerOrder,
  installPlaces,
  placeIconImageId,
  placesLayerDefinitions,
  renderPlaceIcon,
  setPlacesVisible,
} from '../src/places';
import type { PlaceCategory } from '../src/places';
import { PILOT_BBOX } from '../src/data';

// Node APIs are accessed at runtime with local typing (tsconfig only includes vite/client).
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlib = (await import('node:zlib')) as {
  gzipSync: (b: Uint8Array, opts?: { level?: number }) => Uint8Array;
};

const leerTexto = (p: string | URL): string => new TextDecoder().decode(fs.readFileSync(p));

interface PlaceFeature {
  type: string;
  id?: string | number;
  properties: { id?: string; name?: string; cat?: string; rank?: number };
  geometry: { type: string; coordinates: number[] };
}

interface LugaresCollection {
  type: string;
  attribution?: string;
  license?: string;
  timestamp_osm_base?: string;
  bbox?: number[];
  counts?: Record<string, number>;
  total?: number;
  features: PlaceFeature[];
}

interface OsmElement {
  type: string;
  id: number;
  tags?: Record<string, string>;
}

const lugares = JSON.parse(leerTexto(new URL('../public/data/lugares.json', import.meta.url))) as LugaresCollection;
const osm = JSON.parse(leerTexto(new URL('../pipeline/source/osm_lugares.json', import.meta.url))) as {
  elements: OsmElement[];
  osm3s?: { timestamp_osm_base?: string };
};

const REQUIRED_CATEGORIES = [
  'mall', 'supermarket', 'market', 'hospital', 'school', 'university', 'theatre', 'museum',
  'church', 'stadium', 'square', 'government', 'station', 'fuel', 'monument', 'hotel', 'library',
] as const;

function haversineM(a: number[], b: number[]): number {
  const r = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

interface MockCanvasOps {
  fills: string[];
  strokes: string[];
  arcs: number;
  ops: string[];
}

function makeRecordingContext(): { ctx: CanvasRenderingContext2D; log: MockCanvasOps } {
  const log: MockCanvasOps = { fills: [], strokes: [], arcs: 0, ops: [] };
  const target = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: '',
    lineJoin: '',
    scale: (x: number, y: number) => log.ops.push(`scale:${x},${y}`),
    beginPath: () => log.ops.push('beginPath'),
    closePath: () => log.ops.push('closePath'),
    moveTo: (x: number, y: number) => log.ops.push(`moveTo:${x},${y}`),
    lineTo: (x: number, y: number) => log.ops.push(`lineTo:${x},${y}`),
    arc: (x: number, y: number, r: number) => {
      log.arcs++;
      log.ops.push(`arc:${x},${y},${r}`);
    },
    ellipse: (x: number, y: number, rx: number, ry: number) => log.ops.push(`ellipse:${x},${y},${rx},${ry}`),
    fill: function (this: { fillStyle: string }) {
      log.fills.push(String(this.fillStyle));
      log.ops.push('fill');
    },
    stroke: function (this: { strokeStyle: string }) {
      log.strokes.push(String(this.strokeStyle));
      log.ops.push('stroke');
    },
    fillRect: function (this: { fillStyle: string }, x: number, y: number, w: number, h: number) {
      log.fills.push(String(this.fillStyle));
      log.ops.push(`fillRect:${x},${y},${w},${h}`);
    },
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
  };
  return { ctx: target as unknown as CanvasRenderingContext2D, log };
}

function stubDocumentCanvas() {
  const contexts: MockCanvasOps[] = [];
  const g = globalThis as unknown as { document?: unknown };
  const previous = g.document;
  g.document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected tag ${tag}`);
      const canvas = {
        width: 0,
        height: 0,
        getContext: (kind: string) => {
          if (kind !== '2d') return null;
          const { ctx, log } = makeRecordingContext();
          contexts.push(log);
          return ctx;
        },
      };
      return canvas;
    },
  };
  return {
    contexts,
    restore: () => {
      if (previous === undefined) delete g.document;
      else g.document = previous;
    },
  };
}

describe('public/data/lugares.json · lugares reales OSM por categoría', () => {
  it('ids únicos y ranks únicos enteros', () => {
    expect(lugares.features.length).toBeGreaterThan(0);
    const ids = lugares.features.map((f) => f.id);
    for (const id of ids) {
      expect(id !== undefined && id !== null && String(id).length > 0).toBe(true);
    }
    expect(new Set(ids.map(String)).size).toBe(lugares.features.length);
    const propIds = lugares.features.map((f) => f.properties.id);
    expect(propIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(propIds).size).toBe(lugares.features.length);

    const ranks = lugares.features.map((f) => f.properties.rank);
    for (const r of ranks) {
      expect(typeof r).toBe('number');
      expect(Number.isInteger(r)).toBe(true);
      expect(r as number).toBeGreaterThanOrEqual(1);
    }
    expect(new Set(ranks).size).toBe(lugares.features.length);
  });

  it('nombres presentes, nombres reales exactos y sin anónimos salvo combustible', () => {
    const realNames = new Set<string>();
    const fuelBrands = new Set<string>();
    for (const el of osm.elements) {
      const t = el.tags ?? {};
      if (typeof t.name === 'string' && t.name.trim()) realNames.add(t.name);
      if (t.amenity === 'fuel') {
        if (typeof t.brand === 'string' && t.brand.trim()) fuelBrands.add(t.brand);
        if (typeof t.operator === 'string' && t.operator.trim()) fuelBrands.add(t.operator);
      }
    }

    for (const f of lugares.features) {
      const name = f.properties.name;
      expect(typeof name).toBe('string');
      expect((name as string).trim().length).toBeGreaterThan(0);
      expect(f.properties.name).toBe(name); // sin recorte ni alteración
      if (f.properties.cat !== 'fuel') {
        expect(realNames.has(name as string)).toBe(true);
      } else if (name !== 'Gasolinera') {
        expect(realNames.has(name as string) || fuelBrands.has(name as string)).toBe(true);
      }
    }
  });

  it('las 17 categorías requeridas están presentes en datos y catálogo', () => {
    expect([...PLACE_CATEGORIES].sort()).toEqual([...REQUIRED_CATEGORIES].sort());
    const catsInData = new Set(lugares.features.map((f) => f.properties.cat));
    for (const cat of REQUIRED_CATEGORIES) {
      expect(catsInData.has(cat)).toBe(true);
    }
  });

  it('incluye los lugares agregados por id de OSM', () => {
    const porId = new Map(lugares.features.map((f) => [f.properties.id, f.properties]));
    for (const [id, name, cat] of [
      ['n8252453517', 'Macromural Palmitas', 'monument'],
      ['w994961489', 'Torre de Posgrado', 'university'],
      ['w1080642470', 'Fototeca Nacional', 'museum'],
      ['r12909165', 'Cajas Reales', 'monument'],
      ['r12909166', 'Antiguo Palacio de Gobierno', 'monument'],
    ]) {
      expect(porId.get(id)).toMatchObject({ name, cat });
    }
  });

  it('coordenadas Point dentro del bbox de la ciudad', () => {
    const [w, s, e, n] = PILOT_BBOX;
    for (const f of lugares.features) {
      expect(f.geometry.type).toBe('Point');
      const [lon, lat] = f.geometry.coordinates;
      expect(Number.isFinite(lon)).toBe(true);
      expect(Number.isFinite(lat)).toBe(true);
      expect(lon).toBeGreaterThanOrEqual(w);
      expect(lon).toBeLessThanOrEqual(e);
      expect(lat).toBeGreaterThanOrEqual(s);
      expect(lat).toBeLessThanOrEqual(n);
    }
  });

  it('duplicados mismo nombre y categoría fusionados dentro de 120 m', () => {
    for (let i = 0; i < lugares.features.length; i++) {
      const a = lugares.features[i];
      for (let j = i + 1; j < lugares.features.length; j++) {
        const b = lugares.features[j];
        if (a.properties.cat !== b.properties.cat) continue;
        if (a.properties.name !== b.properties.name) continue;
        if (a.properties.cat === 'fuel' && a.properties.name === 'Gasolinera') continue;
        expect(haversineM(a.geometry.coordinates, b.geometry.coordinates)).toBeGreaterThan(120);
      }
    }
  });

  it('conteos reportados por categoría coinciden con features y gzip < 60 KB', () => {
    expect(lugares.counts).toBeDefined();
    const counts = lugares.counts as Record<string, number>;
    for (const cat of REQUIRED_CATEGORIES) {
      expect(typeof counts[cat]).toBe('number');
      const actual = lugares.features.filter((f) => f.properties.cat === cat).length;
      expect(counts[cat]).toBe(actual);
      expect(actual).toBeGreaterThan(0);
    }
    const sum = Object.values(counts).reduce((acc, n) => acc + n, 0);
    expect(sum).toBe(lugares.features.length);
    expect(lugares.total).toBe(lugares.features.length);

    expect(lugares.attribution).toContain('OpenStreetMap');
    expect(lugares.attribution).toContain('ODbL');
    expect(lugares.license).toContain('ODbL');
    expect(lugares.timestamp_osm_base).toBe(osm.osm3s?.timestamp_osm_base);

    const raw = fs.readFileSync(new URL('../public/data/lugares.json', import.meta.url));
    const gz = zlib.gzipSync(raw, { level: 9 });
    expect(gz.byteLength).toBeLessThan(60 * 1024);
    expect(gz.byteLength).toBeLessThan(60_000);
  });
});

describe('src/places.ts · iconos canvas, capas symbol y orden', () => {
  it('todas las categorías tienen icono canvas dibujado a 2x con glifo blanco y color propio', () => {
    const colors = PLACE_CATEGORIES.map((c) => PLACE_CATEGORY_COLORS[c]);
    expect(colors.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    expect(new Set(colors).size).toBe(PLACE_CATEGORIES.length);

    const imageIds = PLACE_CATEGORIES.map(placeIconImageId);
    expect(new Set(imageIds).size).toBe(PLACE_CATEGORIES.length);

    const g = globalThis as unknown as { document?: unknown };
    const previous = g.document;
    const geometries = new Set<string>();
    try {
      for (const cat of PLACE_CATEGORIES) {
        let captured: MockCanvasOps | null = null;
        g.document = {
          createElement: () => ({
            width: 0,
            height: 0,
            getContext: () => {
              const { ctx, log } = makeRecordingContext();
              captured = log;
              return ctx;
            },
          }),
        };
        const img = renderPlaceIcon(cat);
        expect(img.width).toBe(56);
        expect(img.height).toBe(56);
        expect(img.data.byteLength).toBe(56 * 56 * 4);
        const log = captured as unknown as MockCanvasOps;
        expect(log).not.toBeNull();
        expect(log.arcs).toBeGreaterThanOrEqual(1); // round badge drawn
        expect(log.fills).toContain(PLACE_CATEGORY_COLORS[cat]);
        expect(log.fills.includes('#ffffff') || log.strokes.includes('#ffffff')).toBe(true);
        expect(log.ops).toContain('scale:2,2');
        // No emojis or external files involved in icon rendering.
        geometries.add(log.ops.join('|'));

        // Also verify direct drawPlaceIcon runs for the category.
        const direct = makeRecordingContext();
        drawPlaceIcon(direct.ctx, cat as PlaceCategory);
        expect(direct.log.ops.length).toBeGreaterThan(0);
      }
    } finally {
      if (previous === undefined) delete g.document;
      else g.document = previous;
    }
    expect(geometries.size).toBe(PLACE_CATEGORIES.length);
  });

  it('symbol layers: etiquetas debajo del icono en Manrope Regular con halo blanco, colisión y rank', () => {
    const defs = placesLayerDefinitions();
    expect(defs.map((l) => l.id)).toEqual([...PLACES_LAYER_IDS]);
    expect(PLACES_MAJOR_LAYER).toBe('places-major');
    expect(PLACES_SECONDARY_LAYER).toBe('places-secondary');

    for (const layer of defs) {
      expect(layer.type).toBe('symbol');
      if (layer.type !== 'symbol') continue;
      expect(layer.source).toBe(PLACES_SOURCE);
      const layout = layer.layout as Record<string, unknown>;
      const paint = layer.paint as Record<string, unknown>;
      expect(layout['icon-image']).toEqual(['concat', PLACES_ICON_PREFIX, ['get', 'cat']]);
      expect(layout['text-field']).toEqual(['get', 'name']);
      expect(layout['text-font']).toEqual(['Manrope Regular']);
      expect(layout['text-anchor']).toBe('top');
      const offset = layout['text-offset'] as number[];
      expect(offset[1]).toBeGreaterThan(0); // label under the icon
      expect(paint['text-halo-color']).toBe('#ffffff');
      expect(Number(paint['text-halo-width'])).toBeGreaterThan(0);
      expect(layout['icon-allow-overlap']).toBe(false);
      expect(layout['text-allow-overlap']).toBe(false);
      expect(layout['icon-ignore-placement']).toBe(false);
      expect(layout['text-ignore-placement']).toBe(false);
      expect(layout['symbol-sort-key']).toEqual(['get', 'rank']);
    }

    const major = defs.find((l) => l.id === PLACES_MAJOR_LAYER) as LayerSpecification;
    const secondary = defs.find((l) => l.id === PLACES_SECONDARY_LAYER) as LayerSpecification;
    expect(major.type).toBe('symbol');
    expect(secondary.type).toBe('symbol');
    if (major.type !== 'symbol' || secondary.type !== 'symbol') {
      throw new Error('Se esperaban capas symbol');
    }
    expect(major.minzoom).toBe(14);
    expect(secondary.minzoom).toBe(16);
    expect(major.filter).toEqual([
      'in',
      ['get', 'cat'],
      ['literal', ['mall', 'stadium', 'square', 'hospital', 'museum']],
    ]);
    expect(secondary.filter).toEqual([
      '!',
      ['in', ['get', 'cat'], ['literal', ['mall', 'stadium', 'square', 'hospital', 'museum']]],
    ]);
    expect(PLACES_MAJOR_CATEGORIES).toEqual(['mall', 'stadium', 'square', 'hospital', 'museum']);
  });

  it('installPlaces es idempotente, queda bajo etiquetas landmark y respeta setPlacesVisible', async () => {
    const styleOrder = [
      'paper',
      'roads-casing',
      'buildings-3d',
      'roads-label-major',
      'roads-label-local',
      'landmarks-halo',
      'landmarks-dot',
      'landmarks-label',
    ];
    const layers = new Map<string, Record<string, unknown>>();
    const state = {
      sources: new Map<string, Record<string, unknown>>(),
      images: new Map<string, unknown>(),
      addCalls: { source: 0, image: 0, layer: 0 },
    };
    const mockMap = {
      getSource: (id: string) => state.sources.get(id),
      addSource: (id: string, spec: Record<string, unknown>) => {
        state.addCalls.source++;
        state.sources.set(id, spec);
      },
      hasImage: (id: string) => state.images.has(id),
      addImage: (id: string, img: unknown) => {
        state.addCalls.image++;
        state.images.set(id, img);
      },
      getLayer: (id: string) => (styleOrder.includes(id) ? layers.get(id) ?? { id } : undefined),
      addLayer: (layer: { id: string; layout?: Record<string, unknown> }, before?: string) => {
        state.addCalls.layer++;
        layers.set(layer.id, { ...layer });
        const idx = before ? styleOrder.indexOf(before) : -1;
        if (idx >= 0) styleOrder.splice(idx, 0, layer.id);
        else styleOrder.push(layer.id);
      },
      moveLayer: (id: string, before?: string) => {
        const from = styleOrder.indexOf(id);
        if (from >= 0) styleOrder.splice(from, 1);
        const idx = before ? styleOrder.indexOf(before) : -1;
        if (idx >= 0) styleOrder.splice(idx, 0, id);
        else styleOrder.push(id);
      },
      setLayoutProperty: (id: string, prop: string, value: unknown) => {
        const existing = layers.get(id) ?? { id, layout: {} };
        const layout = { ...((existing.layout as Record<string, unknown>) ?? {}), [prop]: value };
        layers.set(id, { ...existing, layout });
      },
      getStyle: () => ({ layers: styleOrder.map((id) => ({ id })) }),
      on: () => undefined,
    };

    const previousFetch = globalThis.fetch;
    const fetchUrls: string[] = [];
    const fetchInits: Array<RequestInit | undefined> = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      fetchUrls.push(String(url));
      fetchInits.push(init);
      return {
        ok: true,
        status: 200,
        json: async () => lugares,
      };
    }) as unknown as typeof fetch;
    const dom = stubDocumentCanvas();
    const asMap = mockMap as unknown as Parameters<typeof installPlaces>[0];

    try {
      setPlacesVisible(asMap, false); // remembered before install
      const p1 = installPlaces(asMap);
      const p2 = installPlaces(asMap);
      expect(p1).toBe(p2);
      await p1;
      expect(fetchUrls).toEqual(['data/lugares.json']);
      expect(fetchInits[0]?.cache).not.toBe('force-cache');

      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.image).toBe(PLACE_CATEGORIES.length);
      expect(state.addCalls.layer).toBe(PLACES_LAYER_IDS.length);
      expect(String(state.sources.get(PLACES_SOURCE)?.attribution)).toBe(PLACES_ATTRIBUTION);

      for (const cat of PLACE_CATEGORIES) {
        expect(state.images.has(placeIconImageId(cat))).toBe(true);
      }
      expect(PLACE_CATEGORIES.every((cat) => state.images.has(placeIconImageId(cat)))).toBe(true);

      for (const id of PLACES_LAYER_IDS) {
        const layout = layers.get(id)?.layout as Record<string, unknown>;
        expect(layout.visibility).toBe('none');
      }
      setPlacesVisible(asMap, true);
      for (const id of PLACES_LAYER_IDS) {
        const layout = layers.get(id)?.layout as Record<string, unknown>;
        expect(layout.visibility).toBe('visible');
      }

      const landmarkIdx = Math.min(
        styleOrder.indexOf('landmarks-halo'),
        styleOrder.indexOf('landmarks-label'),
      );
      for (const id of PLACES_LAYER_IDS) {
        expect(styleOrder.indexOf(id)).toBeLessThan(landmarkIdx);
        expect(styleOrder.indexOf(id)).toBeGreaterThan(styleOrder.indexOf('roads-label-local'));
      }
      expect(styleOrder.indexOf(PLACES_MAJOR_LAYER)).toBeGreaterThan(styleOrder.indexOf(PLACES_SECONDARY_LAYER));

      // Repeat after resolution + manual order check stays idempotent and ordered.
      await installPlaces(asMap);
      ensurePlacesLayerOrder(asMap);
      expect(state.addCalls.source).toBe(1);
      expect(state.addCalls.image).toBe(PLACE_CATEGORIES.length);
      expect(state.addCalls.layer).toBe(PLACES_LAYER_IDS.length);
    } finally {
      globalThis.fetch = previousFetch;
      dom.restore();
    }
  });
});
