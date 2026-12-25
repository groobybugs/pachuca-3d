import type maplibregl from 'maplibre-gl';
import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';
import { resolveLocalUrl } from './data';

export const GROUND_SOURCE = 'superficies';
export const GROUND_ASPHALT_IMAGE = 'ground-asphalt-texture';
export const GROUND_PAVING_IMAGE = 'ground-paving-texture';
export const GROUND_RUBBER_IMAGE = 'ground-rubber-texture';
export const GROUND_TEXTURE_PIXEL_RATIO = 2;

export const GROUND_SOURCE_ATTRIBUTION =
  'Superficies de suelo: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API';

export const GROUND_LAYER_IDS = [
  'ground-water-fill',
  'ground-pool-fill',
  'ground-track-fill',
  'ground-playground-fill',
  'ground-square-fill',
  'ground-parking-fill',
  'ground-playground-pattern',
  'ground-square-pattern',
  'ground-parking-pattern',
  'ground-water-edge',
  'ground-track-lane-lines',
  'ground-stall-lines',
] as const;

export const GROUND_STALL_MINZOOM = 17;

// First anchor wins: roads-path sits immediately after parks-outline/parks-fill in style.ts,
// so inserting before it keeps every ground surface above parks and below all roads/buildings.
const ROAD_ANCHORS = [
  'roads-path',
  'roads-kerb',
  'roads-casing',
  'roads-local-kerb',
  'roads-local-casing',
  'roads-major',
  'roads-secondary',
  'roads-local',
  'roads-pedestrian',
];
const HARD_ANCHORS = [
  'buildings-3d',
  'parks-label',
  'roads-label-major',
  'roads-label-local',
  'landmarks-halo',
  'landmarks-label',
];

function kindFilter(kind: string): ExpressionSpecification {
  return ['==', ['get', 'kind'], kind] as unknown as ExpressionSpecification;
}

/** Ground surface fill/pattern/line layers: above parks, below roads and buildings. */
export function groundLayerDefinitions(): LayerSpecification[] {
  const lineOpacity = [
    'interpolate',
    ['linear'],
    ['zoom'],
    13,
    0.65,
    16,
    0.95,
  ] as unknown as ExpressionSpecification;

  return [
    {
      id: 'ground-water-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('water'),
      paint: { 'fill-color': '#4e9f98', 'fill-opacity': 0.92 },
    },
    {
      id: 'ground-pool-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('pool'),
      paint: { 'fill-color': '#38cfc2', 'fill-opacity': 0.95 },
    },
    {
      id: 'ground-track-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('track'),
      paint: { 'fill-color': '#b54f3a', 'fill-opacity': 0.96 },
    },
    {
      id: 'ground-playground-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('playground'),
      paint: { 'fill-color': '#ce7b5f', 'fill-opacity': 0.95 },
    },
    {
      id: 'ground-square-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('square'),
      paint: { 'fill-color': '#d6c6a6', 'fill-opacity': 0.96 },
    },
    {
      id: 'ground-parking-fill',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('parking'),
      paint: { 'fill-color': '#807e7b', 'fill-opacity': 0.95 },
    },
    {
      id: 'ground-playground-pattern',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      minzoom: 14,
      filter: kindFilter('playground'),
      paint: {
        'fill-pattern': GROUND_RUBBER_IMAGE,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 14.8, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'ground-square-pattern',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      minzoom: 14,
      filter: kindFilter('square'),
      paint: {
        'fill-pattern': GROUND_PAVING_IMAGE,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 14.8, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'ground-parking-pattern',
      type: 'fill',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      minzoom: 15,
      filter: kindFilter('parking'),
      paint: {
        'fill-pattern': GROUND_ASPHALT_IMAGE,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 15.8, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'ground-water-edge',
      type: 'line',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      filter: kindFilter('water'),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#9adad1',
        'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.2, 16, 2.4, 19, 4.0] as unknown as ExpressionSpecification,
        'line-opacity': lineOpacity,
      },
    },
    {
      id: 'ground-track-lane-lines',
      type: 'line',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      minzoom: 15,
      filter: kindFilter('track_lane'),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#f3ecdc',
        'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.7, 18, 1.5, 20, 2.2] as unknown as ExpressionSpecification,
        'line-opacity': 0.85,
      },
    },
    {
      id: 'ground-stall-lines',
      type: 'line',
      source: GROUND_SOURCE,
      'source-layer': 'suelos',
      minzoom: GROUND_STALL_MINZOOM,
      filter: kindFilter('stall'),
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': '#f2eee2',
        'line-width': ['interpolate', ['linear'], ['zoom'], 17, 1.1, 20, 2.4] as unknown as ExpressionSpecification,
        'line-opacity': 0.92,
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
 * Keeps the ground-surface group contiguous and below roads/buildings and above parks.
 * Safe to call repeatedly.
 */
export function ensureGroundLayerOrder(map: maplibregl.Map): void {
  if (!map.getSource(GROUND_SOURCE)) return;
  const anchor = findAnchor(map);
  const styleLayers = map.getStyle().layers.map((l) => l.id);
  let cursor = -1;
  for (const id of GROUND_LAYER_IDS) {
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

export interface GroundInstallOptions {
  textureUrls?: {
    asphalt?: string;
    paving?: string;
    rubber?: string;
  };
}

const INSTALL_FLAG = '__groundSurfacesPromise';
const ORDER_FLAG = '__groundOrderListener';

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
 * Installs the shared 'superficies' vector source, seamless Pillow textures and ground layers.
 * Idempotent when called on style ready and load. Follows the src/green.ts install pattern.
 */
export function installGround(map: maplibregl.Map, options: GroundInstallOptions = {}): Promise<void> {
  const existing = (map as unknown as Record<string, unknown>)[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const textureUrls = {
    asphalt: options.textureUrls?.asphalt ?? 'textures/ground_asphalt.webp',
    paving: options.textureUrls?.paving ?? 'textures/ground_paving.webp',
    rubber: options.textureUrls?.rubber ?? 'textures/ground_rubber.webp',
  };

  const promise = (async () => {
    const [asphaltImg, pavingImg, rubberImg] = await Promise.all([
      loadDrawable(textureUrls.asphalt),
      loadDrawable(textureUrls.paving),
      loadDrawable(textureUrls.rubber),
    ]);

    if (!map.getSource(GROUND_SOURCE)) {
      const pmtilesUrl = resolveLocalUrl(
        'data/superficies.pmtiles',
        typeof document !== 'undefined' ? document.baseURI : 'http://localhost/',
      );
      map.addSource(GROUND_SOURCE, {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        maxzoom: 16,
        attribution: GROUND_SOURCE_ATTRIBUTION,
      });
    }

    const images: Array<[string, ImageBitmap | HTMLImageElement]> = [
      [GROUND_ASPHALT_IMAGE, asphaltImg],
      [GROUND_PAVING_IMAGE, pavingImg],
      [GROUND_RUBBER_IMAGE, rubberImg],
    ];
    for (const [id, img] of images) {
      if (!map.hasImage(id)) {
        map.addImage(id, img as Parameters<maplibregl.Map['addImage']>[1], { pixelRatio: GROUND_TEXTURE_PIXEL_RATIO });
      }
    }

    const anchor = findAnchor(map);
    for (const layer of groundLayerDefinitions()) {
      if (map.getLayer(layer.id)) continue;
      if (anchor) map.addLayer(layer, anchor);
      else map.addLayer(layer);
    }

    ensureGroundLayerOrder(map);

    if (!(map as unknown as Record<string, unknown>)[ORDER_FLAG]) {
      (map as unknown as Record<string, unknown>)[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(GROUND_SOURCE)) return;
          try {
            ensureGroundLayerOrder(map);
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
