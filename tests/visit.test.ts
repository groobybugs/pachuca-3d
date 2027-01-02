import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { calmRepaints } from '../src/mapUtils';

interface Entry { state: Record<string, unknown> | null }

/** Un navegador con lo mínimo: historial, eventos y dónde guardar. */
function openPage(storage = new Map<string, string>()) {
  const entries: Entry[] = [{ state: null }];
  let at = 0;
  const listeners: Array<[string, (event: unknown) => void]> = [];
  const events: Record<string, (event: unknown) => void> = {};
  const reload = vi.fn();
  const go = (by: number): void => {
    setTimeout(() => {
      at += by;
      for (const [type, run] of listeners) if (type === 'popstate') run({ state: entries[at].state });
    });
  };
  vi.stubGlobal('window', { addEventListener: (type: string, run: (event: unknown) => void) => listeners.push([type, run]) });
  vi.stubGlobal('history', {
    get state() { return entries[at].state; },
    get length() { return entries.length; },
    pushState(state: Entry['state']) { entries.splice(++at, Infinity, { state }); },
    replaceState(state: Entry['state']) { entries[at] = { state }; },
    go,
  });
  vi.stubGlobal('location', { reload });
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
  vi.stubGlobal('document', { hidden: false, addEventListener: () => undefined });
  const map = {
    jumpTo: vi.fn(),
    getCenter: () => ({ toArray: () => [-96.72, 17.06] }),
    getZoom: () => 17, getPitch: () => 60, getBearing: () => -14,
    getCanvas: () => ({ addEventListener: (type: string, run: (event: unknown) => void) => { events[type] = run; } }),
  };
  return {
    storage, reload, map: map as unknown as MaplibreMap & { jumpTo: typeof map.jumpTo },
    step: () => at,
    back: () => go(-1),
    /** Un enlace agrega un paso y también avisa con popstate. */
    follow: () => {
      entries.splice(++at, Infinity, { state: null });
      for (const [type, run] of listeners) if (type === 'popstate') run({ state: null });
    },
    lose: () => events.webglcontextlost({ preventDefault: () => undefined }),
  };
}

beforeEach(() => { vi.useFakeTimers(); vi.resetModules(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('la visita con un celular', () => {
  it('Atrás cierra lo que está abierto, y cerrarlo con su botón no deja un paso de más', async () => {
    const page = openPage();
    const { closeWithBack } = await import('../src/visit');
    let open = false;
    const back = closeWithBack(() => set(false));
    const set = (value: boolean): void => { open = value; back(value); };
    set(true);
    set(true);
    await vi.runAllTimersAsync();
    expect(page.step()).toBe(1);
    page.back();
    await vi.runAllTimersAsync();
    expect([open, page.step()]).toEqual([false, 0]);
    set(true);
    await vi.runAllTimersAsync();
    set(false);
    await vi.runAllTimersAsync();
    expect(page.step()).toBe(0);
  });

  it('después de un enlace de la misma página, Atrás regresa de él y luego cierra', async () => {
    const page = openPage();
    const { closeWithBack } = await import('../src/visit');
    let open = true;
    const back = closeWithBack(() => { open = false; back(false); });
    back(true);
    await vi.runAllTimersAsync();
    page.follow();
    page.back();
    await vi.runAllTimersAsync();
    expect([open, page.step()]).toEqual([true, 1]);
    page.back();
    await vi.runAllTimersAsync();
    expect([open, page.step()]).toEqual([false, 0]);
  });

  it('lo que se abre mientras se quita el paso de otra cosa se queda abierto', async () => {
    const page = openPage();
    const { closeWithBack } = await import('../src/visit');
    let open = false;
    const first = closeWithBack(() => undefined);
    const second = closeWithBack(() => { open = false; second(false); });
    first(true);
    await vi.runAllTimersAsync();
    first(false);
    await Promise.resolve();
    open = true;
    second(true);
    await vi.runAllTimersAsync();
    expect([open, page.step()]).toEqual([true, 1]);
  });

  it('al perder los gráficos abre la ciudad en la misma vista, una sola vez', async () => {
    const page = openPage();
    (await import('../src/visit')).keepGraphics(page.map);
    expect(page.map.jumpTo).not.toHaveBeenCalled();
    page.lose();
    expect(page.reload).toHaveBeenCalledOnce();

    vi.resetModules();
    const next = openPage(page.storage);
    (await import('../src/visit')).keepGraphics(next.map);
    expect(next.map.jumpTo).toHaveBeenCalledWith({ center: [-96.72, 17.06], zoom: 17, pitch: 60, bearing: -14 });
  });
});

describe('calmRepaints', () => {
  it('con la vista quieta no pasa de ~30 cuadros por segundo, y al moverla no espera', () => {
    let asked = false;
    let moving = false;
    const on: Record<string, () => void> = {};
    const map = { triggerRepaint: () => { asked = true; }, isMoving: () => moving, on: (type: string, run: () => void) => { on[type] = run; } };
    calmRepaints(map as unknown as MaplibreMap);
    // Como MapLibre: la pantalla avisa cada 16 ms y cada cuadro pide el siguiente.
    const run = (ms: number): number => {
      let frames = 0;
      for (let t = 0; t < ms; t += 16) {
        vi.advanceTimersByTime(16);
        if (!asked) continue;
        asked = false;
        frames++;
        on.render();
        map.triggerRepaint();
      }
      return frames;
    };
    map.triggerRepaint();
    const still = run(1000);
    expect(still).toBeGreaterThan(25);
    expect(still).toBeLessThanOrEqual(32);
    moving = true;
    map.triggerRepaint();
    expect(run(1000)).toBeGreaterThan(55);
  });
});
