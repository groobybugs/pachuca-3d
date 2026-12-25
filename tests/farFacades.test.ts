import { describe, expect, it } from 'vitest';
import type { FilterSpecification, Map as MapLibreMap } from 'maplibre-gl';
import {
  FAR_BUILDINGS_LAYER_ID,
  FAR_ROOFS_LAYER_ID,
  FAR_ROOF_IMAGE_IDS,
  FAR_TEXTURE_FILES,
  FAR_WALL_IMAGE_IDS,
  farRoofPatternExpression,
  farRoofsLayerDefinition,
  farWallPatternExpression,
  installFarFacades,
  setFarFacadesMode,
  syncRoofFilter,
} from '../src/farFacades';

// Node APIs are accessed at runtime with local typing (tsconfig only includes vite/client).
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fs = (await import('node:fs')) as {
  readFileSync: (p: string | URL) => Uint8Array;
  existsSync: (p: string | URL) => boolean;
};
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const moduleMod = (await import('node:module')) as {
  createRequire: (url: string) => ((id: string) => unknown) & { resolve: (id: string) => string };
};

interface StyleSpecLike {
  validateStyleMin: (style: Record<string, unknown>) => Array<{ message: string }>;
  createExpression: (expr: unknown) => { result: string; errors?: Array<{ message: string }> };
}

function loadStyleSpec(): StyleSpecLike | null {
  try {
    const rootRequire = moduleMod.createRequire(import.meta.url);
    const mlRequire = moduleMod.createRequire(rootRequire.resolve('maplibre-gl/package.json'));
    return mlRequire('@maplibre/maplibre-gl-style-spec') as StyleSpecLike;
  } catch {
    try {
      const rootRequire = moduleMod.createRequire(import.meta.url);
      return rootRequire('@maplibre/maplibre-gl-style-spec') as StyleSpecLike;
    } catch {
      return null;
    }
  }
}

interface FakeLayer {
  id: string;
  type: string;
  source?: string;
  'source-layer'?: string;
  minzoom?: number;
  filter?: FilterSpecification;
  paint: Record<string, unknown>;
  layout: Record<string, unknown>;
}

class FakeMap {
  layers = new Map<string, FakeLayer>();
  images = new Map<string, unknown>();
  filters = new Map<string, FilterSpecification | undefined>();
  calls = {
    loadImage: 0,
    addImage: 0,
    addLayer: 0,
    setPaintProperty: 0,
    setLayoutProperty: 0,
    setFilter: 0,
  };

  constructor() {
    this.layers.set(FAR_BUILDINGS_LAYER_ID, {
      id: FAR_BUILDINGS_LAYER_ID,
      type: 'fill-extrusion',
      source: 'city',
      'source-layer': 'buildings',
      minzoom: 12.5,
      paint: {
        'fill-extrusion-height': ['max', 2.5, ['coalesce', ['to-number', ['get', 'h'], 6], 6]],
      },
      layout: {},
    });
  }

  hasImage(id: string): boolean {
    return this.images.has(id);
  }

  async loadImage(url: string): Promise<{ data: { url: string } }> {
    this.calls.loadImage += 1;
    return { data: { url } };
  }

  addImage(id: string, data: unknown): void {
    this.calls.addImage += 1;
    if (this.images.has(id)) throw new Error(`duplicate image ${id}`);
    this.images.set(id, data);
  }

  addLayer(layer: FakeLayer): void {
    this.calls.addLayer += 1;
    if (this.layers.has(layer.id)) throw new Error(`duplicate layer ${layer.id}`);
    const copy = JSON.parse(JSON.stringify(layer)) as FakeLayer;
    copy.paint = { ...(copy.paint ?? {}) };
    copy.layout = { ...(copy.layout ?? {}) };
    this.layers.set(layer.id, copy);
  }

  getStyle(): { layers: FakeLayer[] } {
    const layers = this.layers as unknown as Map<string, FakeLayer> | FakeLayer[];
    return { layers: Array.isArray(layers) ? layers : [...layers.values()] };
  }

  getLayer(id: string): FakeLayer | undefined {
    return this.layers.get(id);
  }

  setPaintProperty(id: string, name: string, value: unknown): void {
    this.calls.setPaintProperty += 1;
    const layer = this.layers.get(id);
    if (layer) layer.paint[name] = value;
  }

  getPaintProperty(id: string, name: string): unknown {
    return this.layers.get(id)?.paint[name];
  }

  setLayoutProperty(id: string, name: string, value: unknown): void {
    this.calls.setLayoutProperty += 1;
    const layer = this.layers.get(id);
    if (layer) layer.layout[name] = value;
  }

  getFilter(id: string): FilterSpecification | undefined {
    return this.filters.has(id) ? this.filters.get(id) : this.layers.get(id)?.filter;
  }

  setFilter(id: string, filter?: FilterSpecification): void {
    this.calls.setFilter += 1;
    this.filters.set(id, filter);
    const layer = this.layers.get(id);
    if (layer) {
      if (filter === undefined) delete layer.filter;
      else layer.filter = filter;
    }
  }

  asMap(): MapLibreMap {
    return this as unknown as MapLibreMap;
  }
}

function expectValidExpressions(styleSpec: StyleSpecLike | null, style: Record<string, unknown>): void {
  if (!styleSpec) return;
  const errors = styleSpec.validateStyleMin(style);
  expect(errors.map((e) => e.message)).toEqual([]);
}

describe('far textures on disk', () => {
  it('ships 8 wall and 4 roof seamless-sized 64x64 PNGs under 80 KB total', () => {
    const files = Object.values(FAR_TEXTURE_FILES);
    expect(files).toHaveLength(12);
    expect(FAR_WALL_IMAGE_IDS).toHaveLength(8);
    expect(FAR_ROOF_IMAGE_IDS).toHaveLength(4);
    let total = 0;
    for (const file of files) {
      expect(file.startsWith('far_')).toBe(true);
      const url = new URL(`../pipeline/textures/${file.replace('.webp', '.png')}`, import.meta.url);
      expect(fs.existsSync(url)).toBe(true);
      expect(fs.existsSync(new URL(`../public/textures/${file}`, import.meta.url))).toBe(true);
      const bytes = fs.readFileSync(url);
      total += bytes.byteLength;
      expect(bytes[0]).toBe(0x89);
      expect(bytes[1]).toBe(0x50);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint32(16)).toBe(64);
      expect(view.getUint32(20)).toBe(64);
    }
    expect(total).toBeLessThan(80 * 1024);
  });
});

describe('far facades expressions and layer', () => {
  it('passes @maplibre/maplibre-gl-style-spec validation when available', () => {
    const styleSpec = loadStyleSpec();
    const buildings3d = {
      id: 'buildings-3d',
      type: 'fill-extrusion',
      source: 'city',
      'source-layer': 'buildings',
      minzoom: 12.5,
      paint: {
        'fill-extrusion-height': ['max', 2.5, ['coalesce', ['to-number', ['get', 'h'], 6], 6]],
        'fill-extrusion-pattern': farWallPatternExpression(),
      },
    };
    const roofs = JSON.parse(JSON.stringify(farRoofsLayerDefinition())) as Record<string, unknown>;
    const baseStyle = {
      version: 8,
      sources: {
        city: { type: 'vector', tiles: ['https://example.invalid/{z}/{x}/{y}.pbf'] },
      },
    };
    expectValidExpressions(styleSpec, { ...baseStyle, layers: [buildings3d, roofs] });

    if (styleSpec) {
      for (const expr of [
        farWallPatternExpression(),
        farRoofPatternExpression(),
        farRoofsLayerDefinition().paint && (farRoofsLayerDefinition() as { paint: Record<string, unknown> }).paint['fill-extrusion-base'],
        (farRoofsLayerDefinition() as { paint: Record<string, unknown> }).paint['fill-extrusion-height'],
      ]) {
        const compiled = styleSpec.createExpression(expr);
        expect(compiled.result).not.toBe('error');
        expect(compiled.errors ?? []).toEqual([]);
      }
    }

    const wall = farWallPatternExpression() as unknown as unknown[];
    const roof = farRoofPatternExpression() as unknown as unknown[];
    expect(wall[0]).toBe('match');
    expect(wall[1]).toEqual(['%', ['id'], 8]);
    expect(roof[0]).toBe('match');
    expect(roof[1]).toEqual(['%', ['id'], 8]);
    expect(new Set(FAR_WALL_IMAGE_IDS).size).toBe(8);
    expect(new Set(FAR_ROOF_IMAGE_IDS).size).toBe(4);
  });

  it('builds a 0.25 m roof cap above the buildings-3d height expression at minzoom 14', () => {
    const roofs = farRoofsLayerDefinition() as unknown as {
      id: string;
      type: string;
      source: string;
      'source-layer': string;
      minzoom: number;
      paint: Record<string, unknown>;
    };
    expect(roofs.id).toBe('buildings-roofs');
    expect(roofs.type).toBe('fill-extrusion');
    expect(roofs.source).toBe('city');
    expect(roofs['source-layer']).toBe('buildings');
    expect(roofs.minzoom).toBe(14);
    expect(roofs.paint['fill-extrusion-base']).toEqual([
      'max',
      2.5,
      ['coalesce', ['to-number', ['get', 'h'], 6], 6],
    ]);
    expect(roofs.paint['fill-extrusion-height']).toEqual([
      '+',
      ['max', 2.5, ['coalesce', ['to-number', ['get', 'h'], 6], 6]],
      0.25,
    ]);
    expect(roofs.paint['fill-extrusion-pattern']).toEqual(farRoofPatternExpression());
  });
});

describe('installFarFacades, modes and filter sync', () => {
  it('installs images and layers idempotently across concurrent and repeated calls', async () => {
    const fake = new FakeMap();
    const map = fake.asMap();
    await Promise.all([installFarFacades(map), installFarFacades(map)]);
    await installFarFacades(map);

    expect(fake.calls.loadImage).toBe(12);
    expect(fake.calls.addImage).toBe(12);
    expect(fake.images.size).toBe(12);
    expect(fake.calls.addLayer).toBe(1);
    expect(fake.getLayer(FAR_ROOFS_LAYER_ID)).toBeDefined();
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toEqual(farWallPatternExpression());
    expect(fake.getLayer(FAR_ROOFS_LAYER_ID)?.layout.visibility).toBe('visible');

    expectValidExpressions(loadStyleSpec(), {
      version: 8,
      sources: { city: { type: 'vector', tiles: ['https://example.invalid/{z}/{x}/{y}.pbf'] } },
      layers: [
        {
          id: 'buildings-3d',
          type: 'fill-extrusion',
          source: 'city',
          'source-layer': 'buildings',
          paint: {
            'fill-extrusion-height': fake.getPaintProperty('buildings-3d', 'fill-extrusion-height'),
            'fill-extrusion-pattern': fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern'),
          },
        },
        fake.getLayer('buildings-roofs'),
      ],
    });
  });

  it('switches between facades and heights and restores everything', async () => {
    const fake = new FakeMap();
    const map = fake.asMap();
    await installFarFacades(map);

    setFarFacadesMode(map, 'heights');
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toBeUndefined();
    expect(fake.getLayer('buildings-roofs')?.layout.visibility).toBe('none');

    setFarFacadesMode(map, 'heights');
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toBeUndefined();
    expect(fake.getLayer('buildings-roofs')?.layout.visibility).toBe('none');

    await installFarFacades(map);
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toBeUndefined();
    expect(fake.getLayer('buildings-roofs')?.layout.visibility).toBe('none');

    setFarFacadesMode(map, 'facades');
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toEqual(farWallPatternExpression());
    expect(fake.getLayer('buildings-roofs')?.layout.visibility).toBe('visible');

    setFarFacadesMode(map, 'facades');
    expect(fake.getPaintProperty('buildings-3d', 'fill-extrusion-pattern')).toEqual(farWallPatternExpression());
    expect(fake.getLayer('buildings-roofs')?.layout.visibility).toBe('visible');
  });

  it('keeps roof filter equal to buildings-3d and only updates it on change', async () => {
    const fake = new FakeMap();
    const initialFilter = ['!=', ['get', 'source'], 'close'] as unknown as FilterSpecification;
    fake.filters.set('buildings-3d', initialFilter);
    const map = fake.asMap();
    await installFarFacades(map);

    expect(fake.getFilter('buildings-roofs')).toEqual(fake.getFilter('buildings-3d'));
    const callsAfterInstall = fake.calls.setFilter;

    syncRoofFilter(map);
    syncRoofFilter(map);
    expect(fake.calls.setFilter).toBe(callsAfterInstall);
    expect(fake.getFilter('buildings-roofs')).toEqual(fake.getFilter('buildings-3d'));

    const nextFilter = ['all', ['!=', ['get', 'source'], 'close'], ['has', 'h']] as unknown as FilterSpecification;
    fake.filters.set('buildings-3d', nextFilter);
    syncRoofFilter(map);
    expect(fake.getFilter('buildings-roofs')).toEqual(nextFilter);
    expect(fake.calls.setFilter).toBe(callsAfterInstall + 1);

    syncRoofFilter(map);
    expect(fake.calls.setFilter).toBe(callsAfterInstall + 1);

    fake.filters.set('buildings-3d', undefined);
    syncRoofFilter(map);
    expect(fake.getFilter('buildings-roofs') ?? undefined).toBe(fake.getFilter('buildings-3d'));
    expect(fake.calls.setFilter).toBe(callsAfterInstall + 2);

    syncRoofFilter(map);
    expect(fake.calls.setFilter).toBe(callsAfterInstall + 2);
  });
});
