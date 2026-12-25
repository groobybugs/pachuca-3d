import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { highestGround, requestAnimationRepaint, throttleIdle } from '../src/mapUtils';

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
