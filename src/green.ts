import type maplibregl from 'maplibre-gl';
import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';
import { meterLineWidthExpr } from './plaza';
import { resolveLocalUrl } from './data';

export const GREEN_SOURCE = 'superficies';
export const GREEN_GRASS_IMAGE = 'green-grass-texture';
export const GREEN_WOOD_IMAGE = 'green-wood-texture';
export const GREEN_SCRUB_IMAGE = 'green-scrub-texture';
export const GREEN_PITCH_IMAGE = 'green-pitch-texture';

export const GREEN_SOURCE_ATTRIBUTION =
  'Áreas verdes y arbolado: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API';

export const GREEN_LAYER_IDS = [
  'green-grass-fill',
  'green-grass-pattern',
  'green-garden-fill',
  'green-garden-pattern',
  'green-scrub-fill',
  'green-scrub-pattern',
  'green-cemetery-fill',
  'green-cemetery-pattern',
  'green-woods-fill',
  'green-woods-pattern',
  'green-pitch-court-warm',
  'green-pitch-court-blue',
  'green-pitch-soccer-fill',
  'green-pitch-soccer-pattern',
  'green-edge',
  'green-pitch-edge',
] as const;

const ROAD_ANCHORS = [
  'roads-casing',
  'roads-local-casing',
  'roads-major',
  'roads-secondary',
  'roads-local',
  'roads-path',
];
const HARD_ANCHORS = ['buildings-3d', 'parks-label', 'roads-label-major', 'roads-label-local', 'landmarks-halo', 'landmarks-label'];

function kindFilter(kind: string): ExpressionSpecification {
  return ['==', ['get', 'kind'], kind] as unknown as ExpressionSpecification;
}

function pitchSportIn(sports: readonly string[]): ExpressionSpecification {
  return ['in', ['get', 'sport'], ['literal', [...sports]]] as unknown as ExpressionSpecification;
}

/** Flat (below zoom 15) and patterned (from zoom 15) green layers, under roads/buildings. */
export function greenLayerDefinitions(): LayerSpecification[] {
  const edgeOpacity = ['interpolate', ['linear'], ['zoom'], 12, 0, 14, 0.22, 16, 0.48] as unknown as ExpressionSpecification;
  const patternOpacity = [
    'interpolate',
    ['linear'],
    ['zoom'],
    15,
    0,
    15.6,
    1,
  ] as unknown as ExpressionSpecification;

  return [
    {
      id: 'green-grass-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('grass'),
      paint: { 'fill-color': '#aac591', 'fill-opacity': 0.9 },
    },
    {
      id: 'green-grass-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: kindFilter('grass'),
      paint: {
        'fill-pattern': GREEN_GRASS_IMAGE,
        'fill-opacity': patternOpacity,
      },
    },
    {
      id: 'green-garden-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('garden'),
      paint: { 'fill-color': '#b1c58d', 'fill-opacity': 0.92 },
    },
    {
      id: 'green-garden-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: kindFilter('garden'),
      paint: {
        'fill-pattern': GREEN_GRASS_IMAGE,
        'fill-opacity': patternOpacity,
      },
    },
    {
      id: 'green-scrub-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('scrub'),
      paint: { 'fill-color': '#b5b98b', 'fill-opacity': 0.9 },
    },
    {
      id: 'green-scrub-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: kindFilter('scrub'),
      paint: {
        'fill-pattern': GREEN_SCRUB_IMAGE,
        'fill-opacity': patternOpacity,
      },
    },
    {
      id: 'green-cemetery-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('cemetery'),
      paint: { 'fill-color': '#a0b096', 'fill-opacity': 0.9 },
    },
    {
      id: 'green-cemetery-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: kindFilter('cemetery'),
      paint: {
        'fill-pattern': GREEN_SCRUB_IMAGE,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 15.6, 0.38] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'green-woods-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('woods'),
      paint: { 'fill-color': '#88a374', 'fill-opacity': 0.93 },
    },
    {
      id: 'green-woods-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: kindFilter('woods'),
      paint: {
        'fill-pattern': GREEN_WOOD_IMAGE,
        'fill-opacity': patternOpacity,
      },
    },
    {
      id: 'green-pitch-court-warm',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: [
        'all',
        kindFilter('pitch'),
        ['any', ['!', ['has', 'sport']], pitchSportIn(['basketball', 'baseball', 'chess'])],
      ] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#c58a65', 'fill-opacity': 0.95 },
    },
    {
      id: 'green-pitch-court-blue',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: [
        'all',
        kindFilter('pitch'),
        ['has', 'sport'],
        ['!', pitchSportIn(['soccer', 'futsal', 'basketball', 'baseball', 'chess'])],
      ] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#8ea9bb', 'fill-opacity': 0.95 },
    },
    {
      id: 'green-pitch-soccer-fill',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: ['all', kindFilter('pitch'), pitchSportIn(['soccer', 'futsal'])] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#82aa70', 'fill-opacity': 0.95 },
    },
    {
      id: 'green-pitch-soccer-pattern',
      type: 'fill',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      minzoom: 15,
      filter: ['all', kindFilter('pitch'), pitchSportIn(['soccer', 'futsal'])] as unknown as ExpressionSpecification,
      paint: {
        'fill-pattern': GREEN_PITCH_IMAGE,
        'fill-opacity': patternOpacity,
      },
    },
    {
      id: 'green-edge',
      type: 'line',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: ['!=', ['get', 'kind'], 'pitch'] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'match',
          ['get', 'kind'],
          'grass', '#7f996c',
          'garden', '#8a9f6c',
          'scrub', '#969b6d',
          'cemetery', '#81937a',
          'woods', '#6d885e',
          '#7f996c',
        ] as unknown as ExpressionSpecification,
        'line-width': meterLineWidthExpr(0.18),
        'line-opacity': edgeOpacity,
      },
    },
    {
      id: 'green-pitch-edge',
      type: 'line',
      source: GREEN_SOURCE,
      'source-layer': 'verde',
      filter: kindFilter('pitch'),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#8f927a',
        'line-width': meterLineWidthExpr(0.16),
        'line-opacity': edgeOpacity,
      },
    },
  ];
}

function findAnchor(map: maplibregl.Map): string | undefined {
  for (const id of [...ROAD_ANCHORS, ...HARD_ANCHORS]) {
    if (map.getLayer(id)) return id;
  }
  return undefined;
}

/**
 * Keeps the green group contiguous and below roads/buildings, above parks,
 * and always below labels. Safe to call repeatedly.
 */
export function ensureGreenLayerOrder(map: maplibregl.Map): void {
  if (!map.getSource(GREEN_SOURCE)) return;
  const anchor = findAnchor(map);
  const styleLayers = map.getStyle().layers.map((l) => l.id);
  let cursor = -1;
  for (const id of GREEN_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    const myIdx = styleLayers.indexOf(id);
    const anchorIdx = anchor ? styleLayers.indexOf(anchor) : styleLayers.length;
    const needsMove = myIdx < cursor || myIdx >= anchorIdx || (cursor >= 0 && myIdx !== cursor + 1);
    if (needsMove) {
      if (anchor) map.moveLayer(id, anchor);
      else map.moveLayer(id);
    }
    const updated = map.getStyle().layers.map((l) => l.id);
    cursor = updated.indexOf(id);
    styleLayers.length = 0;
    styleLayers.push(...updated);
  }
}

export interface GreenInstallOptions {
  textureUrls?: {
    grass?: string;
    wood?: string;
    scrub?: string;
    pitch?: string;
  };
}

const INSTALL_FLAG = '__greenEnvironmentPromise';
const ORDER_FLAG = '__greenOrderListener';

async function loadDrawable(url: string): Promise<ImageBitmap | HTMLImageElement> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} al cargar textura local ${url}`);
  const blob = await res.blob();
  if (typeof globalThis.createImageBitmap === 'function') {
    return globalThis.createImageBitmap(blob);
  }
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const obj = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(obj);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(obj);
      reject(new Error(`No se pudo decodificar textura ${url}`));
    };
    img.src = obj;
  });
}

/**
 * Installs the shared 'superficies' vector source, green textures and fill/line layers.
 * Idempotent when called on style ready and load.
 */
export function installGreen(map: maplibregl.Map, options: GreenInstallOptions = {}): Promise<void> {
  const existing = (map as unknown as Record<string, unknown>)[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const textureUrls = {
    grass: options.textureUrls?.grass ?? 'textures/grass.webp',
    wood: options.textureUrls?.wood ?? 'textures/wood.webp',
    scrub: options.textureUrls?.scrub ?? 'textures/scrub.webp',
    pitch: options.textureUrls?.pitch ?? 'textures/pitch.webp',
  };

  const promise = (async () => {
    const [grassImg, woodImg, scrubImg, pitchImg] = await Promise.all([
      loadDrawable(textureUrls.grass),
      loadDrawable(textureUrls.wood),
      loadDrawable(textureUrls.scrub),
      loadDrawable(textureUrls.pitch),
    ]);

    if (!map.getSource(GREEN_SOURCE)) {
      const pmtilesUrl = resolveLocalUrl(
        'data/superficies.pmtiles',
        typeof document !== 'undefined' ? document.baseURI : 'http://localhost/',
      );
      map.addSource(GREEN_SOURCE, {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        maxzoom: 16,
        attribution: GREEN_SOURCE_ATTRIBUTION,
      });
    }

    const images: Array<[string, ImageBitmap | HTMLImageElement]> = [
      [GREEN_GRASS_IMAGE, grassImg],
      [GREEN_WOOD_IMAGE, woodImg],
      [GREEN_SCRUB_IMAGE, scrubImg],
      [GREEN_PITCH_IMAGE, pitchImg],
    ];
    for (const [id, img] of images) {
      if (!map.hasImage(id)) {
        map.addImage(id, img as Parameters<maplibregl.Map['addImage']>[1], { pixelRatio: 1 });
      }
    }

    const anchor = findAnchor(map);
    for (const layer of greenLayerDefinitions()) {
      if (map.getLayer(layer.id)) continue;
      if (anchor) map.addLayer(layer, anchor);
      else map.addLayer(layer);
    }

    ensureGreenLayerOrder(map);

    if (!(map as unknown as Record<string, unknown>)[ORDER_FLAG]) {
      (map as unknown as Record<string, unknown>)[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(GREEN_SOURCE)) return;
          try {
            ensureGreenLayerOrder(map);
          } catch {
            // Style in transition (setStyle); do not block rendering.
          }
        });
      });
    }
  })().catch((err) => {
    delete (map as unknown as Record<string, unknown>)[INSTALL_FLAG];
    throw err;
  });

  (map as unknown as Record<string, unknown>)[INSTALL_FLAG] = promise;
  return promise;
}
