import type maplibregl from 'maplibre-gl';
import { sharedJson } from './data';
import type {
  ExpressionSpecification,
  LayerSpecification,
  SymbolLayerSpecification,
} from 'maplibre-gl';

export const PLACES_SOURCE = 'lugares-places';
export const PLACES_ATTRIBUTION =
  'Lugares: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API';

export const PLACE_CATEGORIES = [
  'mall',
  'supermarket',
  'market',
  'hospital',
  'school',
  'university',
  'theatre',
  'museum',
  'church',
  'stadium',
  'square',
  'government',
  'station',
  'fuel',
  'monument',
  'hotel',
  'library',
] as const;

export type PlaceCategory = (typeof PLACE_CATEGORIES)[number];

/** Categories shown from zoom 14; every other category appears from zoom 16. */
export const PLACES_MAJOR_CATEGORIES = [
  'mall',
  'stadium',
  'square',
  'hospital',
  'museum',
] as const satisfies readonly PlaceCategory[];

export const PLACES_MAJOR_LAYER = 'places-major';
export const PLACES_SECONDARY_LAYER = 'places-secondary';
/** Bottom-to-top order: major places render (and collide) above secondary ones. */
export const PLACES_LAYER_IDS = [PLACES_SECONDARY_LAYER, PLACES_MAJOR_LAYER] as const;

export const PLACE_ICON_LOGICAL_SIZE = 28;
export const PLACE_ICON_PIXEL_RATIO = 2;
export const PLACES_ICON_PREFIX = 'place-icon-';

/** One harmonious colour per category (representative UI styling, not OSM data). */
export const PLACE_CATEGORY_COLORS: Record<PlaceCategory, string> = {
  mall: '#c2693d',
  supermarket: '#b58228',
  market: '#9b9431',
  hospital: '#c6393e',
  school: '#3d94a0',
  university: '#3c68aa',
  theatre: '#a3447a',
  museum: '#835095',
  church: '#7d5a3c',
  stadium: '#388a64',
  square: '#5c8b41',
  government: '#4b4f8b',
  station: '#3676a1',
  fuel: '#576060',
  monument: '#6c5a87',
  hotel: '#994863',
  library: '#2b6e62',
};

export const PLACE_CATEGORY_LABELS: Record<PlaceCategory, string> = {
  mall: 'Centro comercial',
  supermarket: 'Supermercado',
  market: 'Mercado',
  hospital: 'Hospital',
  school: 'Escuela',
  university: 'Universidad',
  theatre: 'Teatro',
  museum: 'Museo',
  church: 'Iglesia',
  stadium: 'Estadio',
  square: 'Plaza',
  government: 'Gobierno',
  station: 'Estación',
  fuel: 'Gasolinera',
  monument: 'Monumento',
  hotel: 'Hotel',
  library: 'Biblioteca',
};

export function placeIconImageId(cat: PlaceCategory): string {
  return `${PLACES_ICON_PREFIX}${cat}`;
}

const WHITE = '#ffffff';

function circle(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
}

function poly(ctx: CanvasRenderingContext2D, pts: ReadonlyArray<readonly [number, number]>): void {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

function fillPoly(ctx: CanvasRenderingContext2D, pts: ReadonlyArray<readonly [number, number]>, color: string): void {
  ctx.fillStyle = color;
  poly(ctx, pts);
  ctx.fill();
}

/**
 * Draws a round badge and a white vector glyph for `cat` in 28x28 logical units.
 * Pure Canvas2D primitives: no emojis, no text, no external images.
 * Glyphs are representative category pictograms.
 */
export function drawPlaceIcon(ctx: CanvasRenderingContext2D, cat: PlaceCategory): void {
  const color = PLACE_CATEGORY_COLORS[cat];
  // Subtle drop shadow, white rim, coloured badge.
  ctx.fillStyle = 'rgba(45, 32, 20, 0.22)';
  circle(ctx, 14, 14.7, 11.8);
  ctx.fill();
  ctx.fillStyle = WHITE;
  circle(ctx, 14, 14, 12);
  ctx.fill();
  ctx.fillStyle = color;
  circle(ctx, 14, 14, 10.7);
  ctx.fill();

  ctx.fillStyle = WHITE;
  ctx.strokeStyle = WHITE;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (cat) {
    case 'mall':
      // Shopping bag with handle.
      fillPoly(ctx, [[9, 11.2], [19, 11.2], [20, 20], [8, 20]], WHITE);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(14, 11.2, 2.5, Math.PI, 0);
      ctx.stroke();
      break;
    case 'supermarket':
      // Shopping cart basket + handle + wheels.
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(7.5, 9.8);
      ctx.lineTo(9.6, 10.6);
      ctx.lineTo(11, 16.6);
      ctx.lineTo(18.8, 16.6);
      ctx.lineTo(20.6, 12.2);
      ctx.lineTo(9.2, 12.2);
      ctx.stroke();
      circle(ctx, 12, 19.2, 1.35);
      ctx.fill();
      circle(ctx, 17.8, 19.2, 1.35);
      ctx.fill();
      break;
    case 'market':
      // Market stall awning + counter.
      fillPoly(ctx, [[7.4, 12], [9.6, 8.2], [18.4, 8.2], [20.6, 12]], WHITE);
      ctx.fillStyle = color;
      ctx.fillRect(12.1, 8.5, 1.2, 3.2);
      ctx.fillRect(14.7, 8.5, 1.2, 3.2);
      ctx.fillStyle = WHITE;
      ctx.fillRect(9, 12.8, 10, 7.2);
      ctx.fillStyle = color;
      ctx.fillRect(10.4, 14, 7.2, 4.8);
      break;
    case 'hospital':
      // Bold medical cross.
      ctx.fillRect(12.2, 7.4, 3.6, 13.2);
      ctx.fillRect(7.4, 12.2, 13.2, 3.6);
      break;
    case 'school':
      // Schoolhouse with pitched roof and doorway.
      fillPoly(ctx, [[6.8, 13.2], [14, 7.8], [21.2, 13.2]], WHITE);
      ctx.fillRect(8.8, 12.8, 10.4, 7.6);
      ctx.fillStyle = color;
      ctx.fillRect(12.6, 15.8, 2.8, 4.6);
      break;
    case 'university':
      // Graduation mortarboard cap with tassel.
      fillPoly(ctx, [[10.1, 12.4], [17.9, 12.4], [17.9, 16.6], [14, 18.3], [10.1, 16.6]], WHITE);
      fillPoly(ctx, [[14, 7.8], [21.2, 11.4], [14, 15], [6.8, 11.4]], WHITE);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(20.4, 11.6);
      ctx.lineTo(20.4, 17.6);
      ctx.stroke();
      circle(ctx, 20.4, 18, 1.1);
      ctx.fill();
      break;
    case 'theatre':
      // Two overlapping theatre masks with eyes and smile.
      ctx.beginPath();
      ctx.ellipse(11.8, 12, 3.7, 4.3, -0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(16.2, 15, 4, 4.5, 0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = color;
      circle(ctx, 14.7, 13.8, 0.75);
      ctx.fill();
      circle(ctx, 17.7, 13.8, 0.75);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(16.2, 15.6, 2, 0.2, Math.PI - 0.2);
      ctx.stroke();
      break;
    case 'museum':
      // Classical museum portico with columns.
      fillPoly(ctx, [[6.8, 11.8], [14, 7.2], [21.2, 11.8]], WHITE);
      ctx.fillRect(7.4, 12.2, 13.2, 1.5);
      ctx.fillRect(8.3, 14, 2.1, 4.6);
      ctx.fillRect(12.95, 14, 2.1, 4.6);
      ctx.fillRect(17.6, 14, 2.1, 4.6);
      ctx.fillRect(6.8, 19, 14.4, 1.8);
      break;
    case 'church':
      // Chapel silhouette with steeple cross and arched door cutout.
      ctx.fillRect(13.4, 4.3, 1.2, 4.6);
      ctx.fillRect(11.9, 5.5, 4.2, 1.2);
      ctx.fillRect(12.3, 8.8, 3.4, 2.4);
      fillPoly(ctx, [[8, 14], [14, 9.6], [20, 14]], WHITE);
      ctx.fillRect(9.4, 13.8, 9.2, 6.8);
      ctx.fillStyle = color;
      circle(ctx, 14, 17.2, 1.35);
      ctx.fill();
      ctx.fillRect(12.65, 17.2, 2.7, 3.4);
      break;
    case 'stadium':
      // Stadium bowl ring with pitch markings.
      ctx.beginPath();
      ctx.ellipse(14, 14, 7.1, 5.2, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.ellipse(14, 14, 4.7, 3, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = WHITE;
      ctx.fillRect(13.6, 11.2, 0.8, 5.6);
      circle(ctx, 14, 14, 0.9);
      ctx.fill();
      break;
    case 'square':
      // Plaza layout: four trees around a central fountain.
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(14, 7.4);
      ctx.lineTo(14, 20.6);
      ctx.moveTo(7.4, 14);
      ctx.lineTo(20.6, 14);
      ctx.stroke();
      circle(ctx, 14, 14, 2.2);
      ctx.fill();
      ctx.fillStyle = color;
      circle(ctx, 14, 14, 0.9);
      ctx.fill();
      ctx.fillStyle = WHITE;
      for (const [x, y] of [[9.4, 9.4], [18.6, 9.4], [9.4, 18.6], [18.6, 18.6]] as const) {
        circle(ctx, x, y, 1.8);
        ctx.fill();
      }
      break;
    case 'government':
      // Civic hall with columns and flag on the roof.
      fillPoly(ctx, [[7, 13.4], [14, 9.4], [21, 13.4]], WHITE);
      ctx.fillRect(8.4, 13.8, 1.8, 4.4);
      ctx.fillRect(11.3, 13.8, 1.8, 4.4);
      ctx.fillRect(14.3, 13.8, 1.8, 4.4);
      ctx.fillRect(17.2, 13.8, 1.8, 4.4);
      ctx.fillRect(7.4, 18.4, 13.2, 2);
      ctx.fillRect(13.4, 4.8, 1, 4.8);
      fillPoly(ctx, [[14.4, 5], [18.6, 6.4], [14.4, 7.8]], WHITE);
      break;
    case 'station':
      // Station bus/train front with windshield and lights.
      fillPoly(ctx, [[9.6, 7.4], [18.4, 7.4], [19.6, 8.6], [19.6, 18.4], [8.4, 18.4], [8.4, 8.6]], WHITE);
      ctx.fillStyle = color;
      ctx.fillRect(9.8, 9.8, 8.4, 4.8);
      circle(ctx, 10.8, 16.5, 0.85);
      ctx.fill();
      circle(ctx, 17.2, 16.5, 0.85);
      ctx.fill();
      ctx.fillStyle = WHITE;
      ctx.fillRect(9.2, 18.4, 2, 1.8);
      ctx.fillRect(16.8, 18.4, 2, 1.8);
      break;
    case 'fuel':
      // Fuel pump with display cutout and nozzle hose.
      ctx.fillRect(8.2, 8, 7.6, 11);
      ctx.fillRect(7.2, 19, 9.6, 1.8);
      ctx.fillStyle = color;
      ctx.fillRect(9.5, 9.4, 5, 3.6);
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(15.8, 10.4);
      ctx.lineTo(19.4, 10.4);
      ctx.lineTo(19.4, 17.4);
      ctx.stroke();
      ctx.fillStyle = WHITE;
      fillPoly(ctx, [[18.4, 8.2], [20.4, 9.6], [20.4, 11.6], [18.4, 11.2]], WHITE);
      break;
    case 'monument':
      // Obelisk on a stepped pedestal.
      fillPoly(ctx, [[12.1, 16], [12.7, 7.6], [14, 5.4], [15.3, 7.6], [15.9, 16]], WHITE);
      fillPoly(ctx, [[10.6, 16.2], [17.4, 16.2], [18.3, 18.6], [9.7, 18.6]], WHITE);
      ctx.fillRect(8.6, 18.8, 10.8, 1.6);
      break;
    case 'hotel':
      // Bed with headboard and pillow.
      ctx.fillRect(7, 8.8, 1.8, 10.6);
      ctx.fillRect(8.8, 13.4, 12.2, 4.4);
      ctx.fillRect(9.6, 11.2, 4.4, 2.2);
      ctx.fillRect(7, 19.4, 1.8, 1.6);
      ctx.fillRect(19.2, 19.4, 1.8, 1.6);
      break;
    case 'library':
      // Open book with spine and page lines.
      fillPoly(ctx, [[14, 9.8], [7.8, 8.2], [7.8, 17.6], [14, 19.2]], WHITE);
      fillPoly(ctx, [[14, 9.8], [20.2, 8.2], [20.2, 17.6], [14, 19.2]], WHITE);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(14, 10);
      ctx.lineTo(14, 19);
      for (const y of [11.8, 14, 16.2]) {
        ctx.moveTo(9.2, y - 0.5);
        ctx.lineTo(12.5, y + 0.3);
        ctx.moveTo(15.5, y + 0.3);
        ctx.lineTo(18.8, y - 0.5);
      }
      ctx.stroke();
      break;
  }
}

export interface PlaceIconBitmap {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Renders one icon on an offscreen canvas at 2x pixel ratio (56x56 px). */
export function renderPlaceIcon(cat: PlaceCategory, pixelRatio = PLACE_ICON_PIXEL_RATIO): PlaceIconBitmap {
  const logical = PLACE_ICON_LOGICAL_SIZE;
  const size = Math.round(logical * pixelRatio);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(`Canvas 2D no disponible para icono ${cat}`);
  ctx.scale(pixelRatio, pixelRatio);
  drawPlaceIcon(ctx, cat);
  return { width: size, height: size, data: ctx.getImageData(0, 0, size, size).data };
}

const isMajorFilter = [
  'in',
  ['get', 'cat'],
  ['literal', [...PLACES_MAJOR_CATEGORIES]],
] as unknown as ExpressionSpecification;

const notMajorFilter = [
  '!',
  isMajorFilter,
] as unknown as ExpressionSpecification;

/** Symbol layer definitions: labels under icons, collision on, priority by rank. */
export function placesLayerDefinitions(visible = true): LayerSpecification[] {
  const visibility: 'visible' | 'none' = visible ? 'visible' : 'none';
  const commonLayout: SymbolLayerSpecification['layout'] = {
    'icon-image': [
      'concat',
      PLACES_ICON_PREFIX,
      ['get', 'cat'],
    ] as unknown as ExpressionSpecification,
    'icon-size': [
      'interpolate',
      ['linear'],
      ['zoom'],
      14,
      0.78,
      17,
      0.92,
      20,
      1,
    ] as unknown as ExpressionSpecification,
    'icon-anchor': 'center',
    'icon-allow-overlap': false,
    'icon-ignore-placement': false,
    'icon-optional': false,
    'text-field': ['get', 'name'] as unknown as ExpressionSpecification,
    'text-font': ['Manrope Regular'],
    'text-size': [
      'interpolate',
      ['linear'],
      ['zoom'],
      14,
      10.5,
      16,
      11.5,
      18,
      12.5,
    ] as unknown as ExpressionSpecification,
    'text-offset': [0, 1.35],
    'text-anchor': 'top',
    'text-max-width': 11,
    'text-padding': 4,
    'text-allow-overlap': false,
    'text-ignore-placement': false,
    'text-optional': false,
    'text-keep-upright': true,
    'symbol-sort-key': ['get', 'rank'] as unknown as ExpressionSpecification,
    visibility,
  };

  const commonPaint: SymbolLayerSpecification['paint'] = {
    'icon-opacity': 1,
    'text-color': '#2f261d',
    'text-halo-color': WHITE,
    'text-halo-width': 2,
    'text-halo-blur': 0.25,
  };

  return [
    {
      id: PLACES_SECONDARY_LAYER,
      type: 'symbol',
      source: PLACES_SOURCE,
      minzoom: 16,
      filter: notMajorFilter,
      layout: commonLayout,
      paint: commonPaint,
    },
    {
      id: PLACES_MAJOR_LAYER,
      type: 'symbol',
      source: PLACES_SOURCE,
      minzoom: 14,
      filter: isMajorFilter,
      layout: commonLayout,
      paint: commonPaint,
    },
  ];
}

const LANDMARK_LABEL_ANCHORS = ['landmarks-halo', 'landmarks-label', 'landmarks-dot'];
const FALLBACK_ANCHORS = ['roads-label-local', 'roads-label-major', 'parks-label', 'buildings-3d'];

/**
 * Preferred insertion anchor: immediately below landmark layers so landmark
 * labels always sit above places in render order and collision priority.
 */
export function findPlacesAnchor(map: maplibregl.Map): string | undefined {
  for (const id of LANDMARK_LABEL_ANCHORS) {
    if (map.getLayer(id)) return id;
  }
  for (const id of FALLBACK_ANCHORS) {
    if (map.getLayer(id)) return id;
  }
  return undefined;
}

/** Keeps place symbol layers contiguous and below landmark labels. Safe to call repeatedly. */
export function ensurePlacesLayerOrder(map: maplibregl.Map): void {
  if (!map.getSource(PLACES_SOURCE)) return;
  const anchor = findPlacesAnchor(map);
  let styleLayers = map.getStyle().layers.map((l) => l.id);
  let cursor = -1;
  for (const id of PLACES_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    const myIdx = styleLayers.indexOf(id);
    const anchorIdx = anchor ? styleLayers.indexOf(anchor) : styleLayers.length;
    const needsMove = myIdx < cursor || myIdx >= anchorIdx || (cursor >= 0 && myIdx !== cursor + 1);
    if (needsMove) {
      if (anchor) map.moveLayer(id, anchor);
      else map.moveLayer(id);
    }
    styleLayers = map.getStyle().layers.map((l) => l.id);
    cursor = styleLayers.indexOf(id);
  }
}

const INSTALL_FLAG = '__placesInstallPromise';
const ORDER_FLAG = '__placesOrderListener';
const VISIBLE_FLAG = '__placesVisible';

export interface PlacesInstallOptions {
  geojsonUrl?: string;
}

export function isPlacesVisible(map: maplibregl.Map): boolean {
  return (map as unknown as Record<string, unknown>)[VISIBLE_FLAG] !== false;
}

/** Toggles visibility of all place symbol layers (idempotent, remembered for install). */
export function setPlacesVisible(map: maplibregl.Map, visible: boolean): void {
  (map as unknown as Record<string, unknown>)[VISIBLE_FLAG] = Boolean(visible);
  const value = visible ? 'visible' : 'none';
  for (const id of PLACES_LAYER_IDS) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', value);
    }
  }
}

/**
 * Installs real places source, canvas-drawn category icons and symbol layers.
 * Idempotent (same in-flight/resolved Promise on repeated calls).
 */
export function installPlaces(map: maplibregl.Map, options: PlacesInstallOptions = {}): Promise<void> {
  const store = map as unknown as Record<string, unknown>;
  const existing = store[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const geojsonUrl = options.geojsonUrl ?? 'data/lugares.json';

  type PlacesGeoJSON = { type: 'FeatureCollection'; features: unknown[] };
  const ensureIconsAndLayers = (geojson: PlacesGeoJSON): void => {
    const visible = isPlacesVisible(map);
    if (!map.getSource(PLACES_SOURCE)) {
      map.addSource(PLACES_SOURCE, {
        type: 'geojson',
        data: geojson,
        attribution: PLACES_ATTRIBUTION,
      });
    }

    for (const cat of PLACE_CATEGORIES) {
      const imageId = placeIconImageId(cat);
      if (!map.hasImage(imageId)) {
        map.addImage(imageId, renderPlaceIcon(cat), { pixelRatio: PLACE_ICON_PIXEL_RATIO });
      }
    }

    for (const layer of placesLayerDefinitions(visible)) {
      if (map.getLayer(layer.id)) continue;
      const anchor = findPlacesAnchor(map);
      if (anchor) map.addLayer(layer, anchor);
      else map.addLayer(layer);
    }

    setPlacesVisible(map, visible);
    ensurePlacesLayerOrder(map);
  };

  const promise = (async () => {
    const geojson = (await sharedJson(geojsonUrl)) as PlacesGeoJSON;

    ensureIconsAndLayers(geojson);

    if (!store[ORDER_FLAG]) {
      store[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(PLACES_SOURCE)) return;
          try {
            ensureIconsAndLayers(geojson);
          } catch {
            // Style in transition (setStyle); do not block rendering.
          }
        });
      });
    }
  })().catch((err) => {
    delete store[INSTALL_FLAG];
    throw err;
  });

  store[INSTALL_FLAG] = promise;
  return promise;
}
