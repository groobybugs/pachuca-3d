import type maplibregl from 'maplibre-gl';
import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';
import { GROUND_LAYER_IDS } from './ground';

export const AIRPORT_SOURCE = 'airport-ground';
export const AIRPORT_SOURCE_ATTRIBUTION =
  'Aeropuerto Nacional Ing. Juan Guillermo Villasana: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API';

export const AIRPORT_LAYER_IDS = [
  'airport-field-fill',
  'airport-apron-taxiway-fill',
  'airport-runway-fill',
  'airport-taxiline-fill',
  'airport-mark-fill',
] as const;

export const AIRPORT_SURFACE_MINZOOM = 11;
export const AIRPORT_MARKING_MINZOOM = 14;

const ROAD_LAYER_IDS = [
  'roads-path',
  'roads-kerb',
  'roads-casing',
  'roads-local-kerb',
  'roads-local-casing',
  'roads-bus-casing',
  'roads-pedestrian-kerb',
  'roads-pedestrian',
  'roads-major',
  'roads-secondary',
  'roads-local',
  'roads-bus-corridor',
  'roads-centerline-major',
  'roads-median-two-way',
];
const HARD_ANCHORS = [
  'buildings-3d',
  'parks-label',
  'roads-label-major',
  'roads-label-local',
  'landmarks-halo',
  'landmarks-label',
];

const AIRPORT_ID_SET = new Set<string>(AIRPORT_LAYER_IDS);
const GROUND_ID_SET = new Set<string>(GROUND_LAYER_IDS);

function kindFilter(kind: string): ExpressionSpecification {
  return ['==', ['get', 'kind'], kind] as unknown as ExpressionSpecification;
}

function kindsFilter(kinds: readonly string[]): ExpressionSpecification {
  return ['in', ['get', 'kind'], ['literal', [...kinds]]] as unknown as ExpressionSpecification;
}

/**
 * Five flat-colour fill layers (no textures, no symbols, no lines).
 * Surfaces from zoom 11; painted markings from zoom 14.
 */
export function airportLayerDefinitions(): LayerSpecification[] {
  return [
    {
      id: 'airport-field-fill',
      type: 'fill',
      source: AIRPORT_SOURCE,
      minzoom: AIRPORT_SURFACE_MINZOOM,
      filter: kindFilter('field'),
      paint: { 'fill-color': '#8c987e', 'fill-opacity': 1 },
    },
    {
      id: 'airport-apron-taxiway-fill',
      type: 'fill',
      source: AIRPORT_SOURCE,
      minzoom: AIRPORT_SURFACE_MINZOOM,
      filter: kindsFilter(['apron', 'taxiway', 'pad']),
      paint: { 'fill-color': '#7f8287', 'fill-opacity': 1 },
    },
    {
      id: 'airport-runway-fill',
      type: 'fill',
      source: AIRPORT_SOURCE,
      minzoom: AIRPORT_SURFACE_MINZOOM,
      filter: kindFilter('runway'),
      paint: { 'fill-color': '#5f6267', 'fill-opacity': 1 },
    },
    {
      id: 'airport-taxiline-fill',
      type: 'fill',
      source: AIRPORT_SOURCE,
      minzoom: AIRPORT_MARKING_MINZOOM,
      filter: kindFilter('taxiline'),
      paint: { 'fill-color': '#e8c326', 'fill-opacity': 1 },
    },
    {
      id: 'airport-mark-fill',
      type: 'fill',
      source: AIRPORT_SOURCE,
      minzoom: AIRPORT_MARKING_MINZOOM,
      filter: kindsFilter(['mark', 'padmark']),
      paint: { 'fill-color': '#f5f5f2', 'fill-opacity': 1 },
    },
  ];
}

interface InsertPosition {
  index: number;
  anchorId: string | undefined;
  nonAirport: string[];
}

function computeInsertPosition(ids: string[]): InsertPosition {
  const nonAirport = ids.filter((id) => !AIRPORT_ID_SET.has(id));

  // Prefer directly above the ground layers of src/ground.ts (nothing, no symbol, in between).
  let lastGroundPos = -1;
  for (let i = 0; i < nonAirport.length; i++) {
    if (GROUND_ID_SET.has(nonAirport[i])) lastGroundPos = i;
  }
  if (lastGroundPos >= 0) {
    return { index: lastGroundPos + 1, anchorId: nonAirport[lastGroundPos + 1], nonAirport };
  }

  // Without ground layers: immediately below the first road layer in style order.
  const roadSet = new Set(ROAD_LAYER_IDS);
  for (let i = 0; i < nonAirport.length; i++) {
    if (roadSet.has(nonAirport[i])) return { index: i, anchorId: nonAirport[i], nonAirport };
  }
  for (const hid of HARD_ANCHORS) {
    const idx = nonAirport.indexOf(hid);
    if (idx >= 0) return { index: idx, anchorId: hid, nonAirport };
  }
  return { index: nonAirport.length, anchorId: undefined, nonAirport };
}

/**
 * Keeps the five airport fill layers contiguous and in AIRPORT_LAYER_IDS order,
 * directly above src/ground.ts ground layers (no symbol layer in between) and below roads.
 * Safe to call repeatedly.
 */
export function ensureAirportLayerOrder(map: maplibregl.Map): void {
  const present = AIRPORT_LAYER_IDS.filter((id) => map.getLayer(id));
  if (present.length === 0) return;
  const ids = map.getStyle().layers.map((l) => l.id);
  const pos = computeInsertPosition(ids);
  const desired = [...pos.nonAirport.slice(0, pos.index), ...present, ...pos.nonAirport.slice(pos.index)];
  if (desired.length === ids.length && desired.every((id, i) => id === ids[i])) return;

  for (const id of present) {
    if (pos.anchorId) map.moveLayer(id, pos.anchorId);
    else map.moveLayer(id);
  }
}

export interface AirportInstallOptions {
  geojsonUrl?: string;
}

const INSTALL_FLAG = '__airportGroundPromise';
const ORDER_FLAG = '__airportGroundOrderListener';

/**
 * Installs the airport GeoJSON source and five flat fill layers.
 * Idempotent when called concurrently or repeatedly; relative URL, no force-cache.
 * Follows the install pattern of src/ground.ts and src/green.ts.
 */
export function installAirport(map: maplibregl.Map, options: AirportInstallOptions = {}): Promise<void> {
  const existing = (map as unknown as Record<string, unknown>)[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const geojsonUrl = options.geojsonUrl ?? 'data/aeropuerto.geojson';

  const promise = (async () => {
    const geojson = await fetch(geojsonUrl).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} al cargar ${geojsonUrl}`);
      return r.json() as Promise<{ type: 'FeatureCollection'; features: unknown[] }>;
    });

    if (!map.getSource(AIRPORT_SOURCE)) {
      map.addSource(AIRPORT_SOURCE, {
        type: 'geojson',
        data: geojson,
        attribution: AIRPORT_SOURCE_ATTRIBUTION,
      });
    }

    const anchorId = computeInsertPosition(map.getStyle().layers.map((l) => l.id)).anchorId;
    for (const layer of airportLayerDefinitions()) {
      if (map.getLayer(layer.id)) continue;
      if (anchorId && map.getLayer(anchorId)) map.addLayer(layer, anchorId);
      else map.addLayer(layer);
    }

    ensureAirportLayerOrder(map);

    if (!(map as unknown as Record<string, unknown>)[ORDER_FLAG]) {
      (map as unknown as Record<string, unknown>)[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(AIRPORT_SOURCE)) return;
          try {
            ensureAirportLayerOrder(map);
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
