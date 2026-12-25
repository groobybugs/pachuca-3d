import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { cacheTerrainCoords, cacheTerrainZoom, highestGround, requestAnimationRepaint, throttleIdle } from '../src/mapUtils';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('utilidades de rendimiento del mapa', () => {
  it('varias capas animadas comparten un repintado y no pasan de ~36 por segundo', () => {
    const triggerRepaint = vi.fn();
    const map = { triggerRepaint } as unknown as MaplibreMap;
    for (let ms = 0; ms < 1000; ms++) {
      requestAnimationRepaint(map);
      requestAnimationRepaint(map);
      vi.advanceTimersByTime(1);
    }
    expect(triggerRepaint.mock.calls.length).toBeGreaterThan(25);
    expect(triggerRepaint.mock.calls.length).toBeLessThanOrEqual(36);
  });

  it('limita idle sin perder la última señal ni tocar otros eventos', () => {
    const fired: string[] = [];
    let loaded = true;
    const map = { fire: (e: { type: string }) => void fired.push(e.type), isMoving: () => false, areTilesLoaded: () => loaded };
    throttleIdle(map as unknown as MaplibreMap, 700);
    for (let i = 0; i < 30; i++) map.fire({ type: 'idle' });
    map.fire({ type: 'move' });
    expect(fired).toEqual(['idle', 'move']);
    vi.advanceTimersByTime(700);
    expect(fired).toEqual(['idle', 'move', 'idle']);
    // Con teselas pendientes la señal diferida no sale: mentiría a quien espera el mapa listo.
    map.fire({ type: 'idle' });
    loaded = false;
    vi.advanceTimersByTime(700);
    expect(fired).toHaveLength(3);
  });

  it('toma el punto más alto de la huella y devuelve null sin DEM', () => {
    const slope = { queryTerrainElevation: ([lng]: [number, number]) => 2400 + (lng + 98.75) * 1000 };
    const top = highestGround(slope as unknown as MaplibreMap, -98.75, 20.1, 100);
    expect(top).toBeGreaterThan(2400.9);
    expect(highestGround({ queryTerrainElevation: () => null } as unknown as MaplibreMap, -98.75, 20.1, 100)).toBeNull();
  });
});

describe('cacheTerrainZoom', () => {
  it('elige el zoom del relieve una vez por cámara y responde null sin relieve', () => {
    const listeners = new Map<string, () => void>();
    let covering = 0;
    const map = {
      terrain: {
        tileManager: { minzoom: 10, maxzoom: 13 },
        getElevationForLngLatZoom: (p: { lng: number }, zoom: number) => p.lng + zoom,
      } as unknown,
      on: (event: string, fn: () => void) => listeners.set(event, fn),
      coveringTiles: () => {
        covering++;
        return [{ canonical: { z: 11 } }, { canonical: { z: 15 } }];
      },
      queryTerrainElevation: (_: unknown): number | null => -1,
    };
    cacheTerrainZoom(map as unknown as MaplibreMap, (v) => v as never);
    expect(map.queryTerrainElevation({ lng: 1 })).toBe(14);
    expect(map.queryTerrainElevation({ lng: 2 })).toBe(15);
    expect(covering).toBe(1);
    listeners.get('move')!();
    map.queryTerrainElevation({ lng: 1 });
    expect(covering).toBe(2);
    map.terrain = null;
    expect(map.queryTerrainElevation({ lng: 1 })).toBeNull();
  });
});

describe('cacheTerrainCoords', () => {
  it('cruza cada tesela con el relieve una vez y repite solo si cambian las del relieve', () => {
    let calls = 0;
    const manager = {
      _renderableTilesKeys: ['a', 'b'],
      getTerrainCoords: (tile: { key: string }, _ranges?: unknown) => {
        calls++;
        return { [tile.key]: tile };
      },
    };
    let onTerrain = (): void => undefined;
    const map = { terrain: { tileManager: manager }, on: (_: string, fn: () => void) => { onTerrain = fn; } };
    cacheTerrainCoords(map as unknown as MaplibreMap);
    onTerrain();
    onTerrain();
    const first = manager.getTerrainCoords({ key: 't1' });
    expect(manager.getTerrainCoords({ key: 't1' })).toBe(first);
    manager._renderableTilesKeys = ['a', 'b']; // MapLibre crea la lista en cada cuadro aunque sea igual.
    expect(manager.getTerrainCoords({ key: 't1' })).toBe(first);
    manager.getTerrainCoords({ key: 't2' });
    expect(calls).toBe(2);
    manager._renderableTilesKeys = ['a', 'c'];
    expect(manager.getTerrainCoords({ key: 't1' })).not.toBe(first);
    expect(calls).toBe(3);
    manager.getTerrainCoords({ key: 't1' }, {}); // Las imágenes con rango propio no se guardan.
    expect(calls).toBe(4);
  });
});
