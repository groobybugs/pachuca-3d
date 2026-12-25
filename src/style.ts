import type {
  ExpressionSpecification,
  LayerSpecification,
  StyleSpecification,
} from 'maplibre-gl';
interface PointGeometry {
  type: 'Point';
  coordinates: number[];
}
interface LineGeometry {
  type: 'LineString';
  coordinates: number[][];
}
interface SimpleFeature<G> {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: G;
}
interface FeatureCollection<G> {
  type: 'FeatureCollection';
  features: Array<SimpleFeature<G>>;
}
type Point = PointGeometry;
import { HEIGHT_COLORS, PILOT_BBOX, ROAD_CLASSES } from './data';
import { unlessCovered } from './farFacades';
import { GRASS_IMAGE } from './plaza';
import {
  BUS_CASING_WIDTH_M,
  busLaneMExpr,
  PEDESTRIAN_KERB_WIDTH_M,
  PEDESTRIAN_WIDTH_M,
  STREET_COLORS,
  STREETS_DETAIL_ZOOM,
  busCorridorFilterExpr,
  localAsphaltMExpr,
  localCasingMExpr,
  localKerbMExpr,
  majorAsphaltMExpr,
  majorSecondaryCasingMExpr,
  majorSecondaryKerbMExpr,
  meterWidthExpr,
  notBusCorridorExpr,
  pathWidthMExpr,
  secondaryAsphaltMExpr,
  twoWayAvenueFilterExpr,
} from './streets';
import type { BBox, Landmark } from './types';

export { STREET_COLORS } from './streets';

// Tierra urbana cálida: arena ocre con matiz oliva muy sutil. Contrasta con banquetas
// #d9d2c6, asfalto gris cálido y parques verdes sin verse beige plano.
export const GROUND_COLOR = '#c9bfa3';

// Tonos de los muros lejanos (pipeline/far_textures.py) para muestras de leyenda.
export const FACADE_SWATCH_COLORS = {
  marfil: '#ebe5d6',
  ladrillo: '#ce9476',
  durazno: '#e8d8a0',
  gris: '#c3d5df',
} as const;

export const CITY_SOURCE = 'city';
export const LANDMARKS_SOURCE = 'landmarks';
export const DEM_SOURCE = 'terrain-dem';

// Override documentado del build piloto: huella extruida del Reloj (centroide real y feature id PMTiles).
// Solo se aplica en el filtro de buildings-3d cuando el modelo GLB real del reloj ya cargó (ver map.ts).
export const CLOCK_BUILDING_FEATURE_ID = 81099;
export const CLOCK_BUILDING_CENTROID: [number, number] = [-98.7318009, 20.1275717];
export const CLOCK_BUILDING_FILTER = ['!=', ['id'], CLOCK_BUILDING_FEATURE_ID] as unknown as ExpressionSpecification;

const clsExpr = ['coalesce', ['get', 'class'], ''] as unknown as ExpressionSpecification;

export const roadGroupExpr: ExpressionSpecification = [
  'match',
  clsExpr,
  ROAD_CLASSES.major,
  'major',
  ROAD_CLASSES.secondary,
  'secondary',
  ROAD_CLASSES.path,
  'path',
  'local',
] as unknown as ExpressionSpecification;

const filterGroup = (groups: string[]) =>
  ['in', roadGroupExpr, ['literal', groups]] as unknown as ExpressionSpecification;

const NON_STREET_LOCAL_CLASSES = ['platform', 'construction', 'ladder', 'services'];

function localLineFilter(): ExpressionSpecification {
  return [
    'all',
    filterGroup(['local']),
    notBusCorridorExpr,
    ['!', ['in', ['get', 'class'], ['literal', NON_STREET_LOCAL_CLASSES]]],
  ] as unknown as ExpressionSpecification;
}

function namedStreetLabelFilter(groups: string[]): ExpressionSpecification {
  return [
    'all',
    ['has', 'name'],
    ['!=', ['get', 'name'], ''],
    filterGroup(groups),
    notBusCorridorExpr,
    ['!=', ['get', 'class'], 'platform'],
    ['!', ['in', ['get', 'class'], ['literal', ['motorway_link', 'trunk_link', 'primary_link']]]],
  ] as unknown as ExpressionSpecification;
}

export function graticuleGeoJSON(bbox: BBox = PILOT_BBOX): { type: 'FeatureCollection'; features: Array<SimpleFeature<LineGeometry | Point>> } {
  const [w, s, e, n] = bbox;
  const spanX = (e - w) * 1.6;
  const spanY = (n - s) * 1.6;
  const gw = Math.max(-179, w - spanX * 0.25);
  const ge = Math.min(179, e + spanX * 0.25);
  const gs = Math.max(-85, s - spanY * 0.25);
  const gn = Math.min(85, n + spanY * 0.25);
  const lines: Array<SimpleFeature<LineGeometry>> = [];
  const step = 0.0025;
  for (let lon = Math.ceil(gw / step) * step; lon <= ge; lon += step) {
    const rounded = Number(lon.toFixed(4));
    const major = Math.abs(Math.round(lon / 0.01) - lon / 0.01) < 1e-6;
    lines.push({
      type: 'Feature',
      properties: {
        kind: major ? 'major' : 'minor',
        label: major ? `${Math.abs(rounded).toFixed(2)}° ${rounded < 0 ? 'O' : 'E'}` : '',
      },
      geometry: { type: 'LineString', coordinates: [[rounded, gs], [rounded, gn]] },
    });
  }
  for (let lat = Math.ceil(gs / step) * step; lat <= gn; lat += step) {
    const rounded = Number(lat.toFixed(4));
    const major = Math.abs(Math.round(lat / 0.01) - lat / 0.01) < 1e-6;
    lines.push({
      type: 'Feature',
      properties: {
        kind: major ? 'major' : 'minor',
        label: major ? `${Math.abs(rounded).toFixed(2)}° ${rounded < 0 ? 'S' : 'N'}` : '',
      },
      geometry: { type: 'LineString', coordinates: [[gw, rounded], [ge, rounded]] },
    });
  }
  return { type: 'FeatureCollection' as const, features: lines };
}

export function landmarksGeoJSON(items: Landmark[]): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: items.map((l, i) => ({
      type: 'Feature',
      id: i,
      properties: {
        id: l.id,
        name: l.name,
        model: l.model,
        sort: l.model ? 0 : 1,
      },
      geometry: { type: 'Point', coordinates: [l.center[0], l.center[1]] },
    })),
  };
}

// Color map original por fuente de altura (preservado bajo el modo «Alturas»).
export const BUILDING_HEIGHT_COLOR: ExpressionSpecification = [
  'match',
  ['coalesce', ['get', 'source'], ''],
  'measured',
  HEIGHT_COLORS.measured,
  'floors',
  HEIGHT_COLORS.floors,
  'inegi',
  HEIGHT_COLORS.inegi,
  'google',
  HEIGHT_COLORS.google,
  'estimated',
  HEIGHT_COLORS.estimated,
  HEIGHT_COLORS.unknown,
] as unknown as ExpressionSpecification;

// Mezcla arquitectónica contenida para edificios lejanos en modo «Fachadas»:
// marfil, arena clara, durazno pálido y gris suave predominan; ladrillo tenue solo
// ocasionalmente (1 de 12). Luminancia alineada con WALL_STYLES de src/finishes.ts
// (sin azules ajenos ni naranjas saturados junto a las fachadas suaves).
// Determinista por id de huella (sin azar en tiempo de ejecución).
export const BUILDING_FACADE_FAR_COLOR: ExpressionSpecification = [
  'match',
  ['%', ['to-number', ['coalesce', ['id'], 0], 0], 12],
  0, '#e3dac7', // marfil cantera (base cantera-ivory)
  1, '#dcd0ba', // arena clara
  2, '#ecd2c3', // durazno pálido
  3, '#d3d2cc', // gris suave cálido
  4, '#e5dcc9', // marfil hueso
  5, '#d6a99a', // ladrillo tenue ocasional (base faded-terracotta)
  6, '#dfd5c1', // arena piedra clara
  7, '#e9e1d1', // marfil claro
  8, '#d6d5cf', // gris perla suave
  9, '#edd4c4', // durazno pálido cálido
  10, '#d8ccb4', // arena suave tostada
  11, '#e2d9c8', // marfil piedra
  '#e7dfd0', // marfil neutro de respaldo
] as unknown as ExpressionSpecification;

// Color plano de parques bajo z15 y base del crossfade hacia textura en z15–z16.2.
export const PARKS_FLAT_COLOR = '#b6cd9f';
// Línea de borde de parque ligeramente más oscura que el relleno texturizado.
export const PARKS_EDGE_COLOR = '#768f61';

export function cityLayerDefinitions(): LayerSpecification[] {
  return [
    {
      id: 'parks-fill-flat',
      type: 'fill',
      source: CITY_SOURCE,
      'source-layer': 'parks',
      paint: {
        'fill-color': PARKS_FLAT_COLOR,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 11, 0.76, 16, 0.92] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'parks-fill',
      type: 'fill',
      source: CITY_SOURCE,
      'source-layer': 'parks',
      // Solo polígonos reales de source-layer 'parks'; textura solo en z >= 15.
      minzoom: 15,
      paint: {
        'fill-color': PARKS_FLAT_COLOR,
        'fill-pattern': GRASS_IMAGE,
        // Fundido suave sobre el color plano opaco de parks-fill-flat.
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 16.2, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'parks-outline',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'parks',
      layout: { 'line-join': 'round' },
      paint: {
        'line-color': PARKS_EDGE_COLOR,
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 16, 1.2] as unknown as ExpressionSpecification,
        'line-opacity': 0.8,
      },
    },
    {
      id: 'roads-path',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 15,
      filter: ['all', filterGroup(['path']), ['!=', ['get', 'class'], 'pedestrian']] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.path,
        'line-width': meterWidthExpr(pathWidthMExpr),
        'line-dasharray': [1.8, 1.6],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0.3, 16.5, 0.72] as unknown as ExpressionSpecification,
      },
    },
    {
      // Guarnición exterior delgada bajo banquetas (#a69c8c asoma 0.4 m por lado).
      id: 'roads-kerb',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 14,
      filter: ['all', filterGroup(['major', 'secondary']), notBusCorridorExpr] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.kerb,
        'line-width': meterWidthExpr(majorSecondaryKerbMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15.2, 0.7, 16, 0.88] as unknown as ExpressionSpecification,
      },
    },
    {
      // Banquetas como carcasa clara (#d9d2c6) en anchura real métrica.
      id: 'roads-casing',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      filter: ['all', filterGroup(['major', 'secondary']), notBusCorridorExpr] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['zoom'],
          14, STREET_COLORS.sidewalkHierarchy, STREETS_DETAIL_ZOOM, STREET_COLORS.sidewalk,
        ] as unknown as ExpressionSpecification,
        'line-width': meterWidthExpr(majorSecondaryCasingMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 13.5, 0.35, 14.8, 0.78, STREETS_DETAIL_ZOOM, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-local-kerb',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 14.5,
      filter: localLineFilter(),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.kerb,
        'line-width': meterWidthExpr(localKerbMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 14.5, 0, 15.5, 0.5, 16.5, 0.72] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-local-casing',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 13,
      filter: localLineFilter(),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['zoom'],
          13, STREET_COLORS.sidewalkHierarchy, STREETS_DETAIL_ZOOM, STREET_COLORS.sidewalk,
        ] as unknown as ExpressionSpecification,
        'line-width': meterWidthExpr(localCasingMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0.45, 15, 0.8, STREETS_DETAIL_ZOOM, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-bus-casing',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 14,
      filter: busCorridorFilterExpr,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.sidewalk,
        'line-width': meterWidthExpr(BUS_CASING_WIDTH_M),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0.45, 15.2, 0.95] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-pedestrian-kerb',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 15,
      filter: ['==', ['get', 'class'], 'pedestrian'] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.pedestrianKerb,
        'line-width': meterWidthExpr(PEDESTRIAN_KERB_WIDTH_M),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 15.6, 0.9] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-pedestrian',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 15,
      filter: ['==', ['get', 'class'], 'pedestrian'] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.pedestrianPaving,
        'line-width': meterWidthExpr(PEDESTRIAN_WIDTH_M),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, STREETS_DETAIL_ZOOM, 0.98] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-major',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      filter: ['all', filterGroup(['major']), notBusCorridorExpr] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['zoom'],
          14.5, STREET_COLORS.avenueGold, STREETS_DETAIL_ZOOM, STREET_COLORS.asphaltMajor,
        ] as unknown as ExpressionSpecification,
        'line-width': meterWidthExpr(majorAsphaltMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 11, 0.92, 13, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-secondary',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      filter: ['all', filterGroup(['secondary']), notBusCorridorExpr] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['zoom'],
          14.5, STREET_COLORS.secondaryPeach, STREETS_DETAIL_ZOOM, STREET_COLORS.asphaltSecondary,
        ] as unknown as ExpressionSpecification,
        'line-width': meterWidthExpr(secondaryAsphaltMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 13.5, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      id: 'roads-local',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      filter: localLineFilter(),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['zoom'],
          14.8, STREET_COLORS.localWhite, 15.8, STREET_COLORS.asphaltLocal,
        ] as unknown as ExpressionSpecification,
        'line-width': meterWidthExpr(localAsphaltMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 0.45, 14.5, 1] as unknown as ExpressionSpecification,
      },
    },
    {
      // Corredor Tuzobús en carril terracota distintivo (por nombre y class=busway).
      id: 'roads-bus-corridor',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 13.5,
      filter: busCorridorFilterExpr,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.busLane,
        'line-width': meterWidthExpr(busLaneMExpr),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 13.5, 0.65, 15, 0.96] as unknown as ExpressionSpecification,
      },
    },
    {
      // Líneas centrales discontinuas solo en vialidades mayores a escala de calle.
      id: 'roads-centerline-major',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: STREETS_DETAIL_ZOOM,
      filter: [
        'all',
        filterGroup(['major']),
        notBusCorridorExpr,
        ['!', ['in', ['get', 'class'], ['literal', ['motorway_link', 'trunk_link', 'primary_link']]]],
      ] as unknown as ExpressionSpecification,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.laneDash,
        'line-width': ['interpolate', ['linear'], ['zoom'], 15.5, 0.7, 18, 1.4, 20, 2] as unknown as ExpressionSpecification,
        'line-dasharray': [3, 5],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], STREETS_DETAIL_ZOOM, 0, 16.4, 0.78] as unknown as ExpressionSpecification,
      },
    },
    {
      // Tinte amarillo de mediana SOLO si el dato trae oneway=no y lanes>=2 explícitos.
      // Las teselas actuales solo incluyen name y class: no se inventa sentido vial.
      id: 'roads-median-two-way',
      type: 'line',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: STREETS_DETAIL_ZOOM,
      filter: twoWayAvenueFilterExpr,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': STREET_COLORS.medianYellow,
        'line-width': ['interpolate', ['linear'], ['zoom'], 15.5, 0.9, 18, 1.6] as unknown as ExpressionSpecification,
        'line-dasharray': [4, 3],
        'line-opacity': 0.85,
      },
    },
    {
      id: 'buildings-3d',
      type: 'fill-extrusion',
      source: CITY_SOURCE,
      'source-layer': 'buildings',
      minzoom: 12.5,
      paint: {
        'fill-extrusion-color': BUILDING_HEIGHT_COLOR,
        'fill-extrusion-base': unlessCovered(0),
        'fill-extrusion-height': unlessCovered(['max', 2.5, ['coalesce', ['to-number', ['get', 'h'], 6], 6]]),
        'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 0.35, 14.5, 0.96] as unknown as ExpressionSpecification,
        'fill-extrusion-vertical-gradient': true,
      },
    },
    {
      id: 'parks-label',
      type: 'symbol',
      source: CITY_SOURCE,
      'source-layer': 'parks',
      minzoom: 13.5,
      filter: ['has', 'name'] as unknown as ExpressionSpecification,
      layout: {
        'text-field': ['get', 'name'] as unknown as ExpressionSpecification,
        'text-font': ['Source Serif Semibold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 13.5, 10.5, 17, 13] as unknown as ExpressionSpecification,
        'text-letter-spacing': 0.03,
      },
      paint: {
        'text-color': '#4d6343',
        'text-halo-color': 'rgba(246, 243, 234, 0.92)',
        'text-halo-width': 1.4,
      },
    },
    {
      id: 'roads-label-major',
      type: 'symbol',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 14,
      filter: namedStreetLabelFilter(['major']),
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 780,
        'text-field': ['get', 'name'] as unknown as ExpressionSpecification,
        'text-font': ['Manrope Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10.5, 17, 12, 20, 13.5] as unknown as ExpressionSpecification,
        'text-letter-spacing': 0.03,
        'text-max-angle': 30,
        'text-keep-upright': true,
        'text-padding': 4,
      },
      paint: {
        'text-color': '#26211c',
        'text-halo-color': 'rgba(255, 254, 250, 0.96)',
        'text-halo-width': 1.9,
        'text-halo-blur': 0.2,
      },
    },
    {
      id: 'roads-label-local',
      type: 'symbol',
      source: CITY_SOURCE,
      'source-layer': 'roads',
      minzoom: 15,
      filter: namedStreetLabelFilter(['secondary', 'local']),
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 700,
        'text-field': ['get', 'name'] as unknown as ExpressionSpecification,
        'text-font': ['Manrope Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 15, 10.5, 18, 12.5] as unknown as ExpressionSpecification,
        'text-letter-spacing': 0.025,
        'text-max-angle': 30,
        'text-keep-upright': true,
        'text-padding': 4,
      },
      paint: {
        'text-color': '#2f2923',
        'text-halo-color': 'rgba(255, 254, 250, 0.96)',
        'text-halo-width': 1.8,
        'text-halo-blur': 0.2,
      },
    },
  ];
}

export function landmarkLayers(): LayerSpecification[] {
  return [
    {
      id: 'landmarks-halo',
      type: 'circle',
      source: LANDMARKS_SOURCE,
      paint: {
        'circle-radius': ['case', ['boolean', ['feature-state', 'selected'], false], 12, 9.5] as unknown as ExpressionSpecification,
        'circle-color': '#fffaf0',
        'circle-stroke-color': 'rgba(88, 66, 46, 0.35)',
        'circle-stroke-width': 1,
        'circle-opacity': 0.95,
      },
    },
    {
      id: 'landmarks-dot',
      type: 'circle',
      source: LANDMARKS_SOURCE,
      paint: {
        'circle-radius': ['case', ['boolean', ['feature-state', 'selected'], false], 6.5, ['get', 'model'], 5, 4] as unknown as ExpressionSpecification,
        'circle-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#9e3b22', ['get', 'model'], '#b85135', '#5d7352'] as unknown as ExpressionSpecification,
        'circle-stroke-color': '#fffaf0',
        'circle-stroke-width': 1.2,
      },
    },
    {
      id: 'landmarks-label',
      type: 'symbol',
      source: LANDMARKS_SOURCE,
      minzoom: 13,
      layout: {
        'text-field': ['get', 'name'] as unknown as ExpressionSpecification,
        'text-font': ['Source Serif Semibold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 11.5, 16, 13.5, 18, 15] as unknown as ExpressionSpecification,
        'text-offset': [0, 1.15],
        'text-anchor': 'top',
        'text-max-width': 12,
        'text-letter-spacing': 0.01,
        'symbol-sort-key': ['get', 'sort'] as unknown as ExpressionSpecification,
      },
      paint: {
        'text-color': '#35291e',
        'text-halo-color': 'rgba(251, 247, 238, 0.96)',
        'text-halo-width': 2.2,
      },
    },
  ];
}

export function buildBaseStyle(
  bbox: BBox,
  landmarks: Landmark[],
): StyleSpecification {
  return {
    version: 8,
    name: 'Pachuca · Atlas Cartográfico',
    // Sin URL de glifos remotos: MapLibre dibuja localmente con TinySDF usando text-font locales.
    light: {
      anchor: 'viewport',
      color: '#ffedd2',
      intensity: 0.42,
      position: [1.5, 210, 48],
    },
    sky: {
      'sky-color': [
        'interpolate', ['linear'], ['zoom'],
        11, '#5b97d6', 18, '#7bb5e6',
      ] as unknown as ExpressionSpecification,
      'horizon-color': [
        'interpolate', ['linear'], ['zoom'],
        11, '#f2cfa4', 18, '#f5dfc3',
      ] as unknown as ExpressionSpecification,
      'fog-color': '#ecdcc5',
      'fog-ground-blend': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 17, 0.32] as unknown as ExpressionSpecification,
      'horizon-fog-blend': 0.8,
      'sky-horizon-blend': 0.85,
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 18, 0.45] as unknown as ExpressionSpecification,
    },
    sources: {
      graticule: {
        type: 'geojson',
        data: graticuleGeoJSON(bbox),
      },
      [LANDMARKS_SOURCE]: {
        type: 'geojson',
        data: landmarksGeoJSON(landmarks),
      },
    },
    layers: [
      {
        id: 'paper',
        type: 'background',
        paint: { 'background-color': GROUND_COLOR },
      },
      {
        id: 'graticule-minor',
        type: 'line',
        source: 'graticule',
        filter: ['==', ['get', 'kind'], 'minor'] as unknown as ExpressionSpecification,
        paint: {
          'line-color': '#b3a586',
          'line-width': 0.65,
          'line-opacity': ['interpolate', ['linear'], ['zoom'], 11, 0.2, 16, 0.32] as unknown as ExpressionSpecification,
        },
      },
      {
        id: 'graticule-major',
        type: 'line',
        source: 'graticule',
        filter: ['==', ['get', 'kind'], 'major'] as unknown as ExpressionSpecification,
        paint: {
          'line-color': '#9f8f70',
          'line-width': 0.85,
          'line-dasharray': [2.5, 2.5],
          'line-opacity': 0.4,
        },
      },
      {
        id: 'graticule-labels',
        type: 'symbol',
        source: 'graticule',
        maxzoom: 15,
        filter: ['!=', ['get', 'label'], ''] as unknown as ExpressionSpecification,
        layout: {
          'symbol-placement': 'line',
          'text-field': ['get', 'label'] as unknown as ExpressionSpecification,
          'text-font': ['Manrope Regular'],
          'text-size': 9.5,
          'text-letter-spacing': 0.06,
          'text-max-angle': 30,
        },
        paint: {
          'text-color': '#6f624c',
          'text-halo-color': 'rgba(247, 242, 231, 0.9)',
          'text-halo-width': 1.4,
          'text-opacity': 0.85,
        },
      },
      ...landmarkLayers(),
    ],
  } as StyleSpecification;
}


