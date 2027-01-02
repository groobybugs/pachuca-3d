import type { Map as MaplibreMap, LngLat, LngLatLike } from 'maplibre-gl';
import type { Matrix4, Vector3 } from 'three';

/** Radio con el que las capas propias pasan lng/lat a metros locales (Web Mercator). */
const PROJECTED_RADIUS_M = 6378137;
/** Radio con el que MapLibre pasa metros de altura a unidades Mercator. */
const MAPLIBRE_RADIUS_M = 6371008.8;

/**
 * Unidades Mercator por metro local en horizontal. `meterInMercatorCoordinateUnits()` usa el otro radio:
 * con él todo quedaba 0.11 % más lejos del origen, hasta 7 m fuera de su sitio en las colonias de la orilla.
 */
export function localMeterScale(originLat: number): number {
  return 1 / (2 * Math.PI * PROJECTED_RADIUS_M * Math.cos((originLat * Math.PI) / 180));
}

/** Matriz de metros locales (este, norte, altura absoluta de origen) a Mercator, alineada con calles y relieve. */
export function placeLocalFrame(
  map: MaplibreMap,
  target: Matrix4,
  scratch: Vector3,
  x: number,
  y: number,
  originLat: number,
  originElev: number,
): Matrix4 {
  const h = localMeterScale(originLat);
  const v = 1 / (2 * Math.PI * MAPLIBRE_RADIUS_M * Math.cos((map.getCenter().lat * Math.PI) / 180));
  return target.makeTranslation(x, y, originElev * v).scale(scratch.set(h, -h, v));
}

/** Espera entre cuadros animados: con el siguiente rAF da ~30 fps aunque el monitor sea de 144 Hz. */
const ANIMATION_GAP_MS = 28;
const pendingRepaint = new WeakMap<MaplibreMap, ReturnType<typeof setTimeout>>();

/** Cuándo empezó este cuadro. Si se cuenta desde que termina de dibujarse, el siguiente pierde su turno en la pantalla. */
function frameStart(): number {
  const start = typeof document === 'undefined' ? null : document.timeline?.currentTime;
  return typeof start === 'number' ? start : performance.now();
}

/** Pide el siguiente cuadro de animación. Varias capas comparten un solo temporizador por mapa. */
export function requestAnimationRepaint(map: MaplibreMap): void {
  if (pendingRepaint.has(map)) return;
  pendingRepaint.set(
    map,
    setTimeout(() => {
      pendingRepaint.delete(map);
      map.triggerRepaint();
    }, frameStart() + ANIMATION_GAP_MS - performance.now()),
  );
}

/**
 * Mientras MapLibre no vuelve a acomodar los letreros, pide otro cuadro después de cada uno. Con coches en la calle,
 * los 30 cuadros por segundo de la animación se volvían casi 60. Con la vista quieta ese cuadro espera su turno, y
 * mientras se mueve sale de inmediato.
 */
export function calmRepaints(map: MaplibreMap): void {
  const repaint = map.triggerRepaint.bind(map);
  let drawn = -Infinity;
  let moved = -Infinity;
  let waiting: ReturnType<typeof setTimeout> | null = null;
  map.on('render', () => { drawn = frameStart(); });
  map.on('move', () => { moved = performance.now(); });
  map.triggerRepaint = () => {
    const now = performance.now();
    const wait = drawn + ANIMATION_GAP_MS - now;
    if (wait <= 0 || map.isMoving() || now - moved < 200) return repaint();
    waiting ??= setTimeout(() => {
      waiting = null;
      repaint();
    }, wait);
  };
}

/**
 * Entre cuadros animados el mapa queda 'idle' unas 30 veces por segundo. Limita ese evento para que
 * los ajustes de altura, cruces y bloques no se recalculen en cada cuadro. La señal diferida solo sale si el
 * mapa sigue en reposo; si está cargando o moviéndose, llegará su propio 'idle' al terminar.
 */
export function throttleIdle(map: MaplibreMap, gapMs = 700): void {
  const target = map as unknown as { fire(event: unknown, props?: unknown): unknown };
  const fire = target.fire.bind(map);
  let last = -Infinity;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  target.fire = (event: unknown, props?: unknown): unknown => {
    const type = typeof event === 'string' ? event : (event as { type?: string }).type;
    if (type !== 'idle') return fire(event, props);
    const wait = last + gapMs - performance.now();
    if (wait <= 0) {
      last = performance.now();
      return fire(event, props);
    }
    trailing ??= setTimeout(() => {
      trailing = null;
      if (map.isMoving() || !map.areTilesLoaded()) return;
      last = performance.now();
      fire(event, props);
    }, wait);
    return map;
  };
}

/**
 * MapLibre recalcula las teselas visibles en cada consulta de altura, y al cargar se hacen miles: era casi la
 * mitad del trabajo del procesador. Solo sirve para elegir el zoom del relieve, así que se guarda por cámara.
 */
export function cacheTerrainZoom(map: MaplibreMap, toLngLat: (value: LngLatLike) => LngLat): void {
  let zoom: number | null = null;
  const forget = (): void => { zoom = null; };
  for (const event of ['move', 'resize', 'terrain', 'sourcedata'] as const) map.on(event, forget);
  map.queryTerrainElevation = (lngLat) => {
    const terrain = map.terrain;
    if (!terrain) return null;
    if (zoom === null) {
      const { minzoom, maxzoom } = terrain.tileManager;
      const options = { minzoom, maxzoom, tileSize: 512, terrain };
      zoom = map.coveringTiles(options).reduce((max, tile) => Math.max(max, Math.min(tile.canonical.z, maxzoom)), 0);
    }
    return terrain.getElevationForLngLatZoom(toLngLat(lngLat), zoom);
  };
}

/**
 * En cada cuadro MapLibre cruza cada tesela de cada fuente con todas las del relieve. El resultado solo depende
 * de la tesela y de cuáles de relieve hay, así que se guarda y lo comparten todas las fuentes.
 */
export function cacheTerrainCoords(map: MaplibreMap): void {
  const patched = new WeakSet<object>();
  map.on('terrain', () => {
    const manager = map.terrain?.tileManager;
    if (!manager || patched.has(manager)) return;
    patched.add(manager);
    const original = manager.getTerrainCoords.bind(manager);
    let keys: string[] = [];
    let signature = '';
    let cache = new Map<string, ReturnType<typeof original>>();
    manager.getTerrainCoords = (tileID, ranges) => {
      if (ranges) return original(tileID, ranges);
      if (manager._renderableTilesKeys !== keys) {
        keys = manager._renderableTilesKeys;
        const next = keys.join();
        if (next !== signature) cache = new Map();
        signature = next;
      }
      let coords = cache.get(tileID.key);
      if (!coords) cache.set(tileID.key, (coords = original(tileID)));
      return coords;
    };
  });
}

/** Lo que se usa de CompositeExpressionBinder, la clase interna de MapLibre para anchos que dependen de zoom y de dato. */
interface WidthBinder {
  uniformNames: string[];
  zoom: number;
  expression: { interpolationType?: { name: string; base?: number }; interpolationFactor(zoom: number, low: number, high: number): number };
  setUniform(uniform: { set(value: number): void }, globals: { zoom: number }, ...rest: unknown[]): void;
}

/**
 * Con la cámara inclinada, lo lejano usa teselas de menor zoom y MapLibre topa ahí el ancho de línea: la misma calle
 * se angostaba de golpe en la orilla de la tesela. Los anchos en metros se duplican en cada zoom (exponencial base 2),
 * así que sin ese tope salen exactos desde cualquier tesela.
 */
export function keepLineWidthsInMeters(map: MaplibreMap): void {
  const onData = (event: { tile?: { buckets?: Record<string, unknown> } }): void => {
    for (const bucket of Object.values(event.tile?.buckets ?? {})) {
      const configs = (bucket as { programConfigurations?: { programConfigurations?: Record<string, { binders?: Record<string, WidthBinder> }> } })
        .programConfigurations?.programConfigurations ?? {};
      for (const { binders } of Object.values(configs)) {
        const binder = binders?.['line-width'];
        if (binder?.uniformNames?.[0] !== 'u_width_t') continue;
        const proto = Object.getPrototypeOf(binder) as WidthBinder;
        const original = proto.setUniform;
        proto.setUniform = function (this: WidthBinder, uniform, globals, ...rest) {
          if (this.uniformNames[0] !== 'u_width_t' || this.expression.interpolationType?.base !== 2) {
            original.call(this, uniform, globals, ...rest);
          } else uniform.set(this.expression.interpolationFactor(globals.zoom, this.zoom, this.zoom + 1));
        };
        map.off('sourcedata', onData);
        return;
      }
    }
  };
  map.on('sourcedata', onData);
}

/** Cota del punto más alto dentro de una huella cuadrada; null si el DEM aún no carga. */
export function highestGround(map: MaplibreMap, lng: number, lat: number, halfSpanM: number): number | null {
  const dLng = halfSpanM / 2 / (111320 * Math.cos((lat * Math.PI) / 180));
  const dLat = halfSpanM / 2 / 110574;
  let top: number | null = null;
  for (let i = -2; i <= 2; i++) {
    for (let j = -2; j <= 2; j++) {
      const q = map.queryTerrainElevation([lng + i * dLng, lat + j * dLat]);
      if (q !== null && Number.isFinite(q) && (top === null || q > top)) top = q;
    }
  }
  return top;
}

/** El Estadio Hidalgo se asienta sobre el punto más alto de su huella para que la ladera no tape el césped. */
export const STADIUM_HALF_SPAN_M = 88;
export const STADIUM_CLEARANCE_M = 0.4;
