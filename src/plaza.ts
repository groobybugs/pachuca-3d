import type maplibregl from 'maplibre-gl';
import { sharedJson } from './data';
import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';

export const PLAZA_SOURCE = 'plaza-environment';
export const PAVER_IMAGE = 'cantera-pavers';
export const GRASS_IMAGE = 'park-grass';
// Cantera 256 px a pixelRatio 2: repetición de 128 CSS px; losas de 32x16 texels
// se dibujan como losas legibles de 16x8 CSS px (0.8–1.1 m a z20–z20.5) con junta de 1 CSS px.
export const PAVER_TEXTURE_PIXEL_RATIO = 2;
// Pasto 256 px a pixelRatio 1: repetición de ~256 CSS px en pantalla, escala visual estable z16–z20.
export const GRASS_TEXTURE_PIXEL_RATIO = 1;
export const TREE_CANOPY_IMAGE_IDS = ['tree-canopy-0', 'tree-canopy-1', 'tree-canopy-2', 'tree-canopy-3'] as const;

export const TREE_SPRITE_PX = 160;
export const TREE_CANOPY_PX = 112;
// Metros locales definidos en Mercator a la latitud del origen:
// 1 m Mercator = (512 * 2^z) / (2*pi*R) píxeles CSS a cualquier zoom.
export const PX_PER_MERC_M_Z0 = 512 / (2 * Math.PI * 6378137);

export const PLAZA_SOURCE_ATTRIBUTION = 'Árboles y áreas peatonales: © OpenStreetMap contributors (ODbL 1.0)';

export function pxPerMeterExpr(): ExpressionSpecification {
  // Interpolación exponencial base 2 exacta (v = v0 * 2^(z - z0)), con zoom como
  // entrada directa de interpolate para cumplir la regla top-level de MapLibre.
  return [
    'interpolate',
    ['exponential', 2],
    ['zoom'],
    14,
    PX_PER_MERC_M_Z0 * 2 ** 14,
    22,
    PX_PER_MERC_M_Z0 * 2 ** 22,
  ] as unknown as ExpressionSpecification;
}

/**
 * Tamaño de icono (factor sobre 160 px) para que el diámetro de copa del sprite
 * (112 px dentro de los 160 px del PNG) mida exactamente `crown_m` metros en z16–z19
 * (y en cualquier zoom por interpolación exponencial exacta 2^z).
 */
export function treeIconSizeExpr(): ExpressionSpecification {
  // Interpolación compuesta (zoom + feature): interpolate es la expresión exterior
  // y cada parada multiplica crown_m por el factor de escala exacto a ese zoom.
  const crown = ['coalesce', ['get', 'crown_m'], 10];
  const k14 = (PX_PER_MERC_M_Z0 * 2 ** 14) / TREE_CANOPY_PX;
  const k22 = (PX_PER_MERC_M_Z0 * 2 ** 22) / TREE_CANOPY_PX;
  return [
    'interpolate',
    ['exponential', 2],
    ['zoom'],
    14,
    ['*', crown, k14],
    22,
    ['*', crown, k22],
  ] as unknown as ExpressionSpecification;
}

export function meterLineWidthExpr(widthMeters: number): ExpressionSpecification {
  const k14 = widthMeters * PX_PER_MERC_M_Z0 * 2 ** 14;
  const k22 = widthMeters * PX_PER_MERC_M_Z0 * 2 ** 22;
  return [
    'interpolate',
    ['exponential', 2],
    ['zoom'],
    14,
    k14,
    22,
    k22,
  ] as unknown as ExpressionSpecification;
}

export const GROUND_LAYER_IDS = [
  'plaza-ground-border',
  'plaza-ground-field',
  'pedestrian-border',
  'pedestrian-field',
  'plaza-inlay',
  'plaza-border-hairline',
  'plaza-kerb',
] as const;

export const TREE_LAYER_IDS = [
  'plaza-trees-0',
  'plaza-trees-1',
  'plaza-trees-2',
  'plaza-trees-3',
] as const;

export function plazaLayerDefinitions(): LayerSpecification[] {
  const ground: LayerSpecification[] = [
    {
      id: 'plaza-ground-border',
      type: 'fill',
      source: PLAZA_SOURCE,
      filter: ['all', ['==', ['get', 'kind'], 'plaza'], ['==', ['get', 'part'], 'border']] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#c6b8a1', 'fill-opacity': 0.92 },
    },
    {
      id: 'plaza-ground-field',
      type: 'fill',
      source: PLAZA_SOURCE,
      filter: ['all', ['==', ['get', 'kind'], 'plaza'], ['==', ['get', 'part'], 'field']] as unknown as ExpressionSpecification,
      paint: {
        'fill-color': '#d3c9b7',
        'fill-pattern': PAVER_IMAGE,
        'fill-opacity': 0.97,
      },
    },
    {
      id: 'pedestrian-border',
      type: 'fill',
      source: PLAZA_SOURCE,
      filter: ['all', ['==', ['get', 'kind'], 'pedestrian'], ['==', ['get', 'part'], 'border']] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#bfb09a', 'fill-opacity': 0.95 },
    },
    {
      id: 'pedestrian-field',
      type: 'fill',
      source: PLAZA_SOURCE,
      filter: ['all', ['==', ['get', 'kind'], 'pedestrian'], ['==', ['get', 'part'], 'field']] as unknown as ExpressionSpecification,
      paint: {
        'fill-color': '#d6ccb9',
        'fill-pattern': PAVER_IMAGE,
        'fill-opacity': 1,
      },
    },
    {
      id: 'plaza-inlay',
      type: 'fill',
      source: PLAZA_SOURCE,
      filter: ['==', ['get', 'part'], 'inlay'] as unknown as ExpressionSpecification,
      paint: { 'fill-color': '#a97f60', 'fill-opacity': 0.42 },
    },
    {
      id: 'plaza-border-hairline',
      type: 'line',
      source: PLAZA_SOURCE,
      filter: ['==', ['get', 'part'], 'border'] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#aa9a80',
        'line-width': meterLineWidthExpr(0.16),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 16, 0.62, 19, 0.85] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'plaza-kerb',
      type: 'line',
      source: PLAZA_SOURCE,
      filter: ['==', ['get', 'part'], 'kerb'] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#9d8d74',
        'line-width': meterLineWidthExpr(0.24),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 13.5, 0, 15.5, 0.6, 18, 0.78] as unknown as ExpressionSpecification,
      },
    },
  ];

  // Símbolos 2D únicamente: ocultos por defecto (la app inicia en 3D, donde los árboles
  // 3D reales del distrito los reemplazan). En 2D setTreeSymbolsVisible(map, true) los muestra.
  const trees: LayerSpecification[] = TREE_LAYER_IDS.map((id, tone): LayerSpecification => ({
    id,
    type: 'symbol',
    source: PLAZA_SOURCE,
    minzoom: 15,
    filter: ['all', ['==', ['get', 'kind'], 'tree'], ['==', ['get', 'tone'], tone]] as unknown as ExpressionSpecification,
    layout: {
      visibility: 'none',
      'icon-image': TREE_CANOPY_IMAGE_IDS[tone],
      'icon-size': treeIconSizeExpr(),
      'icon-anchor': 'center',
      // Todos los 127 árboles visibles en 2D; ignore-placement evita que sus cajas
      // entren al índice de colisión de las etiquetas (nunca suprimen texto).
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-optional': false,
      'icon-padding': 0,
      'icon-rotation-alignment': 'viewport',
      'icon-keep-upright': true,
      'symbol-sort-key': 20,
    },
    paint: {
      'icon-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 15.8, 1] as unknown as ExpressionSpecification,
    },
  }));

  return [...ground, ...trees];
}

/**
 * Muestra u oculta las copas de árbol en símbolos 2D (solo para vista 2D; ocultas en 3D).
 * No modifica otros tipos de capa ni filtros; segura si alguna capa aún no existe.
 */
export function setTreeSymbolsVisible(map: maplibregl.Map, visible: boolean): void {
  const value = visible ? 'visible' : 'none';
  for (const id of TREE_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    // Sin cambio real no se toca el estilo: evita un ciclo styledata -> estado -> estilo.
    if (map.getLayoutProperty(id, 'visibility') !== (value)) map.setLayoutProperty(id, 'visibility', value);
  }
}

const LABEL_ANCHORS = [
  'parks-label',
  'roads-label-major',
  'roads-label-local',
  'landmarks-halo',
  'landmarks-label',
];

const ORDER_FLAG = '__plazaOrderListener';

/**
 * Mantiene los rellenos de plaza por encima de calles/parques (para que líneas
 * peatonales discontinuas no rayen el cantera) y debajo de extrusiones, etiquetas
 * y modelos 3D. Las copas de árbol (solo 2D) quedan dibujadas debajo de todas las
 * etiquetas y usan icon-ignore-placement para nunca competir por colisión con texto.
 */
export function ensurePlazaLayerOrder(map: maplibregl.Map): void {
  const groundBefore: string | undefined =
    (map.getLayer('buildings-3d') && 'buildings-3d') ||
    (map.getLayer('landmarks-halo') && 'landmarks-halo') ||
    undefined;

  for (const id of GROUND_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    if (groundBefore && groundBefore === id) continue;
    // Mover si la capa no está ya antes del ancla correcta y por encima de roads-path.
    const styleLayers = map.getStyle().layers.map((l) => l.id);
    const myIdx = styleLayers.indexOf(id);
    const anchorIdx = groundBefore ? styleLayers.indexOf(groundBefore) : styleLayers.length;
    const roadsPathIdx = styleLayers.indexOf('roads-path');
    const tooLow = roadsPathIdx >= 0 && myIdx < roadsPathIdx;
    const tooHigh = Boolean(groundBefore) && myIdx >= anchorIdx;
    if (tooLow || tooHigh || !groundBefore) {
      map.moveLayer(id, groundBefore);
    }
  }

  // Árboles: debajo de la primera capa de etiquetas disponible, encima de plaza.
  const treeAnchor = LABEL_ANCHORS.find((lid) => Boolean(map.getLayer(lid)));
  for (const id of TREE_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    if (!treeAnchor) {
      map.moveLayer(id);
      continue;
    }
    const allLayers = map.getStyle().layers.map((l) => l.id);
    const myIdx = allLayers.indexOf(id);
    const anchorIdx = allLayers.indexOf(treeAnchor);
    // Debe quedar estrictamente antes de la primera etiqueta (y después de ground).
    if (myIdx >= anchorIdx || myIdx < allLayers.indexOf('plaza-kerb')) {
      map.moveLayer(id, treeAnchor);
    }
  }
}

export interface PlazaInstallOptions {
  geojsonUrl: string;
  paverTextureUrl: string;
  grassTextureUrl?: string;
  treeTextureUrls: readonly string[];
}

const INSTALL_FLAG = '__plazaEnvironmentPromise';
const IMAGE_GUARD_FLAG = '__plazaImageGuard';

async function loadDrawable(url: string): Promise<ImageBitmap | HTMLImageElement> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} al cargar textura local ${url}`);
  const blob = await res.blob();
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob);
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
 * Instala fuentes, texturas y capas de plaza + árboles reales en el mapa.
 * Seguro llamar tanto en `style ready` como en `load` (idempotente).
 */
export function installPlazaEnvironment(
  map: maplibregl.Map,
  options: PlazaInstallOptions,
): Promise<void> {
  const existing = (map as unknown as Record<string, unknown>)[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const grassUrl = options.grassTextureUrl ?? options.paverTextureUrl.replace(/cantera_pavers\.webp$/, 'grass.webp');

  const promise = (async () => {
    const [geojson, paverDrawable, grassDrawable] = await Promise.all([
      sharedJson(options.geojsonUrl) as Promise<{ type: 'FeatureCollection'; features: unknown[] }>,
      loadDrawable(options.paverTextureUrl),
      loadDrawable(grassUrl),
    ]);

    // Las copas planas solo se ven en 2D; se bajan la primera vez que el mapa las pide.
    let treeDrawables: Promise<void> | null = null;
    const loadTreeImages = () => {
      treeDrawables ??= Promise.all(options.treeTextureUrls.slice(0, 4).map(loadDrawable))
        .then((drawables) => drawables.forEach((img, i) => {
          const id = TREE_CANOPY_IMAGE_IDS[i];
          if (!map.hasImage(id)) map.addImage(id, img as Parameters<maplibregl.Map['addImage']>[1], { pixelRatio: 1 });
        }))
        .catch((err) => {
          treeDrawables = null;
          console.warn('Copas de árbol 2D no disponibles', err);
        });
    };

    const ensureImages = () => {
      if (!map.hasImage(PAVER_IMAGE)) {
        map.addImage(PAVER_IMAGE, paverDrawable as Parameters<maplibregl.Map['addImage']>[1], {
          pixelRatio: PAVER_TEXTURE_PIXEL_RATIO,
        });
      }
      if (!map.hasImage(GRASS_IMAGE)) {
        map.addImage(GRASS_IMAGE, grassDrawable as Parameters<maplibregl.Map['addImage']>[1], {
          pixelRatio: GRASS_TEXTURE_PIXEL_RATIO,
        });
      }
    };

    if (!map.getSource(PLAZA_SOURCE)) {
      map.addSource(PLAZA_SOURCE, {
        type: 'geojson',
        data: geojson,
        attribution: PLAZA_SOURCE_ATTRIBUTION,
      });
    }

    ensureImages();

    // Si una capa (p. ej. parks-fill) pide el patrón antes de que termine la carga,
    // MapLibre emite styleimagemissing: reponemos la imagen local ya decodificada.
    const mapState = map as unknown as Record<string, unknown>;
    if (!mapState[IMAGE_GUARD_FLAG]) {
      mapState[IMAGE_GUARD_FLAG] = true;
      map.on('styleimagemissing', (ev: { id: string }) => {
        try {
          if (ev.id === PAVER_IMAGE || ev.id === GRASS_IMAGE) ensureImages();
          else if ((TREE_CANOPY_IMAGE_IDS as readonly string[]).includes(ev.id)) loadTreeImages();
        } catch {
          // Estilo en transición: no interrumpir render.
        }
      });
    }

    // Garantizar que parks-fill (polígonos reales OSM) use la textura de pasto aunque
    // la capa ya existiera en el mapa antes de la instalación.
    const syncParkPattern = () => {
      if (!map.getLayer('parks-fill')) return;
      const cur = map.getPaintProperty('parks-fill', 'fill-pattern');
      if (JSON.stringify(cur) !== JSON.stringify(GRASS_IMAGE)) {
        map.setPaintProperty('parks-fill', 'fill-pattern', GRASS_IMAGE);
      }
    };
    try {
      syncParkPattern();
    } catch {
      // parks-fill aún no disponible: cityLayerDefinitions() ya declara fill-pattern.
    }

    const groundBefore: string | undefined =
      (map.getLayer('buildings-3d') && 'buildings-3d') ||
      (map.getLayer('landmarks-halo') && 'landmarks-halo') ||
      undefined;
    const layers = plazaLayerDefinitions();
    for (const layer of layers) {
      if (map.getLayer(layer.id)) continue;
      const isTree = layer.type === 'symbol';
      const anchor = isTree ? LABEL_ANCHORS.find((l) => Boolean(map.getLayer(l))) : groundBefore;
      map.addLayer(layer, anchor);
    }

    ensurePlazaLayerOrder(map);

    if (!(map as unknown as Record<string, unknown>)[ORDER_FLAG]) {
      (map as unknown as Record<string, unknown>)[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(PLAZA_SOURCE)) return;
          try {
            ensureImages();
            ensurePlazaLayerOrder(map);
          } catch {
            // Estilo en transición (setStyle); no bloquear render.
          }
        });
      });
    }
  })();

  (map as unknown as Record<string, unknown>)[INSTALL_FLAG] = promise;
  return promise.catch((err) => {
    delete (map as unknown as Record<string, unknown>)[INSTALL_FLAG];
    throw err;
  });
}

export const ATLAS_DETAIL_EVENT = 'atlas-detail';

/**
 * Evento de contrato para el distrito 3D:
 *   new CustomEvent('atlas-detail', { detail: boolean })  // true = fachadas
 */
export function createAtlasDetailEvent(detail: boolean): CustomEvent<boolean> {
  return new CustomEvent<boolean>(ATLAS_DETAIL_EVENT, { detail: Boolean(detail) });
}
