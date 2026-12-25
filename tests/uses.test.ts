import { afterEach, describe, expect, it, vi } from 'vitest';
import { PMTiles, type Source } from 'pmtiles';
// @ts-expect-error Vitest corre en Node; el repo no instala @types/node.
import { readFileSync } from 'node:fs';
import {
  USE_GROUPS,
  USE_WALL_STYLE_INDEX,
  buildGeometryData,
  buildUseStyleMap,
  chooseWallVariant,
  parseUsesData,
  type UseGroup,
  type UsesData,
} from '../src/districtGeometry';
import { WALL_STYLES, createFinishes } from '../src/finishes';
import { decodeMvtBuildings, lngLatToTile } from '../src/chunkMath';
import { loadUses } from '../src/district';

const EXPECTED_STYLE_INDEX: Record<UseGroup, number> = {
  school: 10,
  health: 11,
  retail: 12,
  worship: 13,
  civic: 14,
};

function readUsosRaw(): Record<string, unknown> {
  return JSON.parse(String(readFileSync(new URL('../public/data/usos.json', import.meta.url))));
}

async function maybeGunzip(buf: Uint8Array): Promise<Uint8Array> {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([buf.slice().buffer as ArrayBuffer]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return buf;
}

async function cityBuildingIds(): Promise<Set<number>> {
  const raw: Uint8Array = readFileSync(new URL('../public/data/city.pmtiles', import.meta.url));
  const source: Source = {
    getKey: () => 'local-test-city-uses.pmtiles',
    getBytes: async (offset: number, length: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new DOMException('AbortError', 'AbortError');
      const copy = new Uint8Array(bytesLen(offset, length, raw));
      copy.set(raw.subarray(offset, offset + length));
      return { data: copy.buffer };
    },
  };
  const archive = new PMTiles(source);
  const z = 16;
  const tl = lngLatToTile(-98.795, 20.155, z);
  const br = lngLatToTile(-98.71, 20.05, z);
  const ids = new Set<number>();
  for (let x = tl.x; x <= br.x; x++) {
    for (let y = tl.y; y <= br.y; y++) {
      const res = await archive.getZxy(z, x, y);
      if (!res || !res.data) continue;
      const mvt = await maybeGunzip(new Uint8Array(res.data));
      const decoded = decodeMvtBuildings(mvt);
      for (const f of decoded.features) ids.add(f.id);
    }
  }
  return ids;
}

function bytesLen(offset: number, length: number, raw: Uint8Array): number {
  return Math.max(0, Math.min(length, raw.length - offset));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fachadas de edificios públicos reales (usos.json)', () => {
  it('usos.json tiene 5 grupos ordenados, disjuntos y con ids existentes en city.pmtiles', async () => {
    const raw = readUsosRaw();
    expect(Object.keys(raw).sort()).toEqual([...USE_GROUPS].sort());

    const usos = parseUsesData(raw);
    const seen = new Set<number>();
    for (const g of USE_GROUPS) {
      const list = raw[g] as number[];
      expect(Array.isArray(list)).toBe(true);
      expect(list.length).toBeGreaterThan(0);
      expect(list).toEqual([...list].sort((a, b) => a - b));
      expect(usos[g]).toEqual(list);
      for (const id of list) {
        expect(Number.isInteger(id)).toBe(true);
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }

    const pmtileIds = await cityBuildingIds();
    expect(pmtileIds.size).toBeGreaterThan(5000);
    for (const g of USE_GROUPS) {
      for (const id of usos[g]) {
        expect(pmtileIds.has(id), `grupo ${g} id ${id} en city.pmtiles`).toBe(true);
      }
    }
  });

  it('chooseWallVariant y buildGeometryData asignan el estilo del grupo (10..14) en muros agrupados', () => {
    expect(USE_WALL_STYLE_INDEX).toEqual(EXPECTED_STYLE_INDEX);
    const usos = parseUsesData(readUsosRaw()) as UsesData;
    const useById = buildUseStyleMap(usos);
    const allFinishes = WALL_STYLES.map((s) => ({ finish: s.style, name: s.name }));

    for (const g of USE_GROUPS) {
      const expectedIdx = EXPECTED_STYLE_INDEX[g];
      expect(WALL_STYLES[expectedIdx].style).toBe(g);
      for (const id of usos[g]) {
        expect(useById.get(id)).toBe(expectedIdx);
        for (const h of [6.4, 14, 32]) {
          expect(chooseWallVariant({ h, id, wallCount: 15, wallFinishes: allFinishes, use: expectedIdx })).toBe(expectedIdx);
        }
      }
    }

    // Muestra pequeña en mallas reales: todos los grupos caen en su bucket de muro, sin lotes por edificio.
    const sampleIds = USE_GROUPS.flatMap((g) => usos[g].slice(0, 4).map((id) => ({ id, group: g })));
    const buildings = sampleIds.map((s, i) => ({
      id: s.id,
      h: 9.6 + (i % 3) * 3.2,
      source: 'measured',
      rings: [[[i * 30, 0], [i * 30 + 18, 0], [i * 30 + 18, 16], [i * 30, 16], [i * 30, 0]]],
    }));
    const built = buildGeometryData(
      { origin: [-98.7318, 20.1275], buildings },
      WALL_STYLES.length,
      5,
      { wallFinishes: allFinishes, useById },
    );
    for (let i = 0; i < sampleIds.length; i++) {
      const meta = built.buildings.find((b) => b.id === sampleIds[i].id);
      expect(meta?.wallVariant).toBe(EXPECTED_STYLE_INDEX[sampleIds[i].group]);
    }
    for (const w of built.walls) {
      expect(w.data.indices.length).toBeGreaterThan(0);
    }
    const bucketsWithGeometry = new Set(built.walls.map((w) => w.bucket));
    for (const meta of built.buildings) expect(bucketsWithGeometry.has(meta.wallVariant)).toBe(true);
  });

  it('edificios normales conservan exactamente el resultado previo en 5,000 ids y nunca usan 10..14', () => {
    const allFinishes = WALL_STYLES.map((s) => ({ finish: s.style, name: s.name }));
    const baseFinishes = allFinishes.slice(0, 10);
    for (let i = 0; i < 5000; i++) {
      const id = 1000 + i * 13;
      for (const h of [7.5, 24]) {
        const before = chooseWallVariant({ h, id, wallCount: 10, wallFinishes: baseFinishes });
        const after = chooseWallVariant({ h, id, wallCount: 15, wallFinishes: allFinishes });
        const afterBare = chooseWallVariant({ h, id, wallCount: 15 });
        const beforeBare = chooseWallVariant({ h, id, wallCount: 10 });
        expect(after).toBe(before);
        expect(afterBare).toBe(beforeBare);
        expect(after).toBeGreaterThanOrEqual(0);
        expect(after).toBeLessThan(10);
        expect(afterBare).toBeLessThan(10);
      }
    }
  });

  it('loadUses carga una sola vez por URL con URL relativa y sin force-cache', async () => {
    let calls = 0;
    const seenUrls: string[] = [];
    const seenInit: Array<RequestInit | undefined> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      calls += 1;
      seenUrls.push(String(input));
      seenInit.push(init);
      return new Response(JSON.stringify({ school: [5, 3], health: [8], retail: [], worship: [1], civic: [9] }), { status: 200 });
    }));
    const url = `data/usos-test-${Date.now()}-${Math.random()}.json`;
    const [a, b] = await Promise.all([loadUses(url), loadUses(url)]);
    const c = await loadUses(url);
    expect(calls).toBe(1);
    expect(seenUrls[0]).toBe(url);
    expect(seenUrls[0].startsWith('http')).toBe(false);
    expect(seenInit[0]?.cache).not.toBe('force-cache');
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a.school).toEqual([3, 5]);
  });
});

function createTextureMock() {
  const textures: Array<{ image: { width: number; height: number; ctx: Record<string, unknown> }; disposed: boolean; name?: string }> = [];
  const materials: Array<{ name?: string; userData: Record<string, unknown>; map?: unknown; disposed: boolean }> = [];

  const makeCtx = () => {
    const images: Array<{ data: Uint8ClampedArray }> = [];
    const gradient = { addColorStop: () => {} };
    const target: Record<string, unknown> = {
      images,
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: (img: { data: Uint8ClampedArray }) => { images.push({ data: new Uint8ClampedArray(img.data) }); },
      createLinearGradient: () => gradient,
      createRadialGradient: () => gradient,
    };
    return new Proxy(target, {
      get(obj, prop: string) {
        if (prop in obj) return obj[prop];
        return () => {};
      },
      set(obj, prop: string, value) {
        obj[prop] = value;
        return true;
      },
    });
  };

  const documentStub = {
    createElement: () => {
      const canvas: Record<string, unknown> = { width: 0, height: 0 };
      const ctx = makeCtx();
      canvas.getContext = () => ctx;
      canvas.ctx = ctx;
      return canvas;
    },
  };

  class MockTexture {
    disposed = false;
    name = '';
    userData: Record<string, unknown> = {};
    constructor(public image: unknown) {
      textures.push(this as unknown as (typeof textures)[number]);
    }
    dispose() { this.disposed = true; }
  }
  class MockMaterial {
    name = '';
    userData: Record<string, unknown> = {};
    map?: unknown;
    disposed = false;
    constructor(opts: Record<string, unknown>) {
      Object.assign(this, opts);
      materials.push(this);
    }
    dispose() { this.disposed = true; }
  }

  const three = {
    SRGBColorSpace: 'srgb',
    RepeatWrapping: 1000,
    LinearMipmapLinearFilter: 1008,
    LinearFilter: 1006,
    CanvasTexture: MockTexture,
    MeshLambertMaterial: MockMaterial,
  } as unknown as typeof import('three');

  return { three, documentStub, textures, materials };
}

describe('texturas de estilos 10..14', () => {
  it('generan texturas y materiales sin error y sin texto/cruces', () => {
    const env = createTextureMock();
    vi.stubGlobal('document', env.documentStub);
    const result = createFinishes(env.three);
    expect(result.walls).toHaveLength(15);
    expect(WALL_STYLES.slice(10).map((s) => s.style)).toEqual(['school', 'health', 'retail', 'worship', 'civic']);
    for (let i = 10; i <= 14; i++) {
      const mat = result.walls[i];
      expect(mat.name).toBe(`wall-${WALL_STYLES[i].name}`);
      expect(mat.userData.finish).toBe(WALL_STYLES[i].style);
      const tex = mat.map as unknown as { image: { ctx: { images: Array<{ data: Uint8ClampedArray }> } } };
      expect(tex.image.ctx.images.length).toBeGreaterThan(0);
      const px = tex.image.ctx.images[0].data;
      let min = 255, max = 0;
      for (let k = 0; k < px.length; k += 4) {
        expect(px[k + 3]).toBe(255);
        if (px[k] < min) min = px[k];
        if (px[k] > max) max = px[k];
      }
      expect(max - min).toBeGreaterThan(20);
    }
    expect(() => result.dispose()).not.toThrow();
    expect(env.textures.every((t) => t.disposed)).toBe(true);
    expect(env.materials.every((m) => m.disposed)).toBe(true);
  });
});
