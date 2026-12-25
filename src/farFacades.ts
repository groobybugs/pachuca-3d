import type {
  ExpressionSpecification,
  FilterSpecification,
  LayerSpecification,
  Map as MapLibreMap,
} from 'maplibre-gl';

export const FAR_BUILDINGS_LAYER_ID = 'buildings-3d';
export const FAR_ROOFS_LAYER_ID = 'buildings-roofs';
export const FAR_SOURCE_ID = 'city';
export const FAR_SOURCE_LAYER = 'buildings';
export const FAR_ROOFS_MINZOOM = 14;

export type FarFacadesMode = 'facades' | 'heights';

export const FAR_WALL_IMAGE_IDS = [
  'far-wall-ivory',
  'far-wall-sand',
  'far-wall-terracotta',
  'far-wall-pink',
  'far-wall-yellow',
  'far-wall-blue',
  'far-wall-sage',
  'far-wall-block',
] as const;

export const FAR_ROOF_IMAGE_IDS = [
  'far-roof-concrete',
  'far-roof-waterproofing',
  'far-roof-zinc',
  'far-roof-membrane',
] as const;

export const FAR_TEXTURE_FILES: Record<string, string> = {
  'far-wall-ivory': 'far_wall_ivory.webp',
  'far-wall-sand': 'far_wall_sand.webp',
  'far-wall-terracotta': 'far_wall_terracotta.webp',
  'far-wall-pink': 'far_wall_pink.webp',
  'far-wall-yellow': 'far_wall_yellow.webp',
  'far-wall-blue': 'far_wall_blue.webp',
  'far-wall-sage': 'far_wall_sage.webp',
  'far-wall-block': 'far_wall_block.webp',
  'far-roof-concrete': 'far_roof_concrete.webp',
  'far-roof-waterproofing': 'far_roof_waterproofing.webp',
  'far-roof-zinc': 'far_roof_zinc.webp',
  'far-roof-membrane': 'far_roof_membrane.webp',
};

function buildingHeightExpr(): ExpressionSpecification {
  return [
    'max',
    2.5,
    ['coalesce', ['to-number', ['get', 'h'], 6], 6],
  ] as unknown as ExpressionSpecification;
}

export function farWallPatternExpression(): ExpressionSpecification {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = FAR_WALL_IMAGE_IDS;
  return [
    'match',
    ['%', ['id'], 8],
    0,
    w0,
    1,
    w1,
    2,
    w2,
    3,
    w3,
    4,
    w4,
    5,
    w5,
    6,
    w6,
    w7,
  ] as unknown as ExpressionSpecification;
}

export function farRoofPatternExpression(): ExpressionSpecification {
  const [r0, r1, r2, r3] = FAR_ROOF_IMAGE_IDS;
  return ['match', ['%', ['id'], 8], [0, 3, 6], r0, 1, r1, 5, r2, r3] as unknown as ExpressionSpecification;
}

export function farRoofHeightExpression(): ExpressionSpecification {
  return ['+', buildingHeightExpr(), 0.25] as unknown as ExpressionSpecification;
}

export function farRoofsLayerDefinition(filter?: FilterSpecification): LayerSpecification {
  const layer: LayerSpecification = {
    id: FAR_ROOFS_LAYER_ID,
    type: 'fill-extrusion',
    source: FAR_SOURCE_ID,
    'source-layer': FAR_SOURCE_LAYER,
    minzoom: FAR_ROOFS_MINZOOM,
    paint: {
      'fill-extrusion-color': '#ffffff',
      'fill-extrusion-base': buildingHeightExpr(),
      'fill-extrusion-height': farRoofHeightExpression(),
      'fill-extrusion-pattern': farRoofPatternExpression(),
      'fill-extrusion-opacity': [
        'interpolate',
        ['linear'],
        ['zoom'],
        12.5,
        0.35,
        14.5,
        0.96,
      ] as unknown as ExpressionSpecification,
      'fill-extrusion-vertical-gradient': false,
    },
  };
  if (filter !== undefined) {
    layer.filter = cloneFilter(filter);
  }
  return layer;
}

function cloneFilter(filter: FilterSpecification): FilterSpecification {
  return JSON.parse(JSON.stringify(filter)) as FilterSpecification;
}

function filterKey(filter: FilterSpecification | undefined | null): string {
  return JSON.stringify(filter ?? null);
}

function readFilter(map: MapLibreMap, layerId: string): FilterSpecification | undefined {
  return (map.getFilter(layerId) ?? undefined) as FilterSpecification | undefined;
}

function textureUrl(fileName: string): string {
  const base = (import.meta.env?.BASE_URL || './').replace(/\/?$/, '/');
  return `${base}textures/${fileName}`;
}

const installPromises = new WeakMap<object, Promise<void>>();
const modes = new WeakMap<object, FarFacadesMode>();
const lastRoofFilterKeys = new WeakMap<object, string>();

async function loadMissingImages(map: MapLibreMap): Promise<void> {
  await Promise.all(
    Object.entries(FAR_TEXTURE_FILES).map(async ([imageId, fileName]) => {
      if (map.hasImage(imageId)) return;
      const image = await map.loadImage(textureUrl(fileName));
      if (!map.hasImage(imageId)) {
        map.addImage(imageId, image.data, { pixelRatio: 1 });
      }
    }),
  );
}

export function installFarFacades(map: MapLibreMap): Promise<void> {
  const running = installPromises.get(map);
  if (running) return running;
  const promise = doInstallFarFacades(map).catch((error: unknown) => {
    installPromises.delete(map);
    throw error;
  });
  installPromises.set(map, promise);
  return promise;
}

async function doInstallFarFacades(map: MapLibreMap): Promise<void> {
  await loadMissingImages(map);
  const mode = modes.get(map) ?? 'facades';

  if (!map.getLayer(FAR_ROOFS_LAYER_ID)) {
    const initialFilter = map.getLayer(FAR_BUILDINGS_LAYER_ID)
      ? readFilter(map, FAR_BUILDINGS_LAYER_ID)
      : undefined;
    // Justo encima de los muros y debajo de rótulos y capas 3D.
    const order = map.getStyle()?.layers ?? [];
    const above = order[order.findIndex((l) => l.id === FAR_BUILDINGS_LAYER_ID) + 1]?.id;
    map.addLayer(farRoofsLayerDefinition(initialFilter), above);
    lastRoofFilterKeys.set(map, filterKey(initialFilter));
  }

  if (map.getLayer(FAR_BUILDINGS_LAYER_ID)) {
    map.setPaintProperty(
      FAR_BUILDINGS_LAYER_ID,
      'fill-extrusion-pattern',
      mode === 'facades' ? farWallPatternExpression() : undefined,
    );
  }
  map.setLayoutProperty(FAR_ROOFS_LAYER_ID, 'visibility', mode === 'facades' ? 'visible' : 'none');
}

export function setFarFacadesMode(map: MapLibreMap, mode: FarFacadesMode): void {
  modes.set(map, mode);
  if (map.getLayer(FAR_BUILDINGS_LAYER_ID)) {
    map.setPaintProperty(
      FAR_BUILDINGS_LAYER_ID,
      'fill-extrusion-pattern',
      mode === 'facades' ? farWallPatternExpression() : undefined,
    );
  }
  if (map.getLayer(FAR_ROOFS_LAYER_ID)) {
    map.setLayoutProperty(FAR_ROOFS_LAYER_ID, 'visibility', mode === 'facades' ? 'visible' : 'none');
  }
}

export function syncRoofFilter(map: MapLibreMap): void {
  if (!map.getLayer(FAR_BUILDINGS_LAYER_ID) || !map.getLayer(FAR_ROOFS_LAYER_ID)) return;
  const filter = readFilter(map, FAR_BUILDINGS_LAYER_ID);
  const key = filterKey(filter);
  const lastKey = lastRoofFilterKeys.get(map);
  if (lastKey !== undefined) {
    if (lastKey === key) return;
  } else if (filterKey(readFilter(map, FAR_ROOFS_LAYER_ID)) === key) {
    lastRoofFilterKeys.set(map, key);
    return;
  }
  map.setFilter(FAR_ROOFS_LAYER_ID, filter ? cloneFilter(filter) : undefined);
  lastRoofFilterKeys.set(map, key);
}
