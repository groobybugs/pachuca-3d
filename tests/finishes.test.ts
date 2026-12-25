import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ROOF_STYLES,
  WALL_STYLES,
  createFinishes,
  hashSeed,
  mulberry32,
  parseHex,
  textureRecipeStats,
  tileableFbm,
  tileableNoise,
  wallPalette,
} from '../src/finishes';

interface CapturedTexture {
  image: FakeCanvas;
  name: string;
  colorSpace?: string;
  wrapS?: number;
  wrapT?: number;
  minFilter?: number;
  magFilter?: number;
  generateMipmaps?: boolean;
  anisotropy?: number;
  needsUpdate?: boolean;
  disposed?: boolean;
}

interface FakeCanvas {
  width: number;
  height: number;
  ctx: FakeCtx;
  getContext: (kind: string) => FakeCtx;
}

interface FakeCtx {
  images: { data: Uint8ClampedArray; width: number; height: number }[];
  ops: number;
  colors: Set<string>;
  gradients: number;
  fillRects: { x: number; y: number; w: number; h: number; fillStyle: string }[];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hsvSaturation(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  return delta === 0 ? 0 : delta / max;
}

function createMockEnvironment() {
  const textures: CapturedTexture[] = [];
  const materials: { name?: string; map?: unknown; vertexColors?: boolean; userData?: Record<string, unknown>; disposed?: boolean }[] = [];
  const canvases: FakeCanvas[] = [];

  const createFakeCtx = (canvas: { width: number; height: number }): FakeCtx & Record<string, unknown> => {
    const images: FakeCtx['images'] = [];
    const colors = new Set<string>();
    const fillRects: FakeCtx['fillRects'] = [];
    const gradient = { addColorStop: () => {} };
    const state: Record<string, unknown> = {
      images,
      ops: 0,
      colors,
      gradients: 0,
      fillRects,
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      canvas,
    };
    const target = {
      ...state,
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
      putImageData: (img: { data: Uint8ClampedArray; width: number; height: number }) => {
        images.push({ data: new Uint8ClampedArray(img.data), width: img.width, height: img.height });
      },
      createLinearGradient: () => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.gradients += 1;
        return gradient;
      },
      createRadialGradient: () => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.gradients += 1;
        return gradient;
      },
      fillRect: (x: number, y: number, w: number, h: number) => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.ops += 1;
        ctx.colors.add(String(ctxRef.fillStyle));
        const style = String(ctxRef.fillStyle);
        if (/^#[0-9a-f]{6}$/i.test(style)) fillRects.push({ x, y, w, h, fillStyle: style });
      },
      strokeRect: () => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.ops += 1;
        ctx.colors.add(String(ctxRef.strokeStyle));
      },
      fill: () => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.ops += 1;
        ctx.colors.add(String(ctxRef.fillStyle));
      },
      stroke: () => {
        const ctx = proxy as unknown as FakeCtx;
        ctx.ops += 1;
        ctx.colors.add(String(ctxRef.strokeStyle));
      },
    };
    let ctxRef: Record<string, unknown> = target as Record<string, unknown>;
    const noop = () => {};
    const proxy = new Proxy(target as Record<string, unknown>, {
      get(obj, prop: string) {
        if (prop in obj) return obj[prop];
        return noop;
      },
      set(obj, prop: string, value) {
        obj[prop] = value;
        return true;
      },
    });
    ctxRef = proxy as unknown as Record<string, unknown>;
    return proxy as unknown as FakeCtx & Record<string, unknown>;
  };

  const documentStub = {
    createElement: (tag: string) => {
      expect(tag).toBe('canvas');
      const canvas = {
        width: 0,
        height: 0,
        ctx: undefined as unknown as FakeCtx,
        getContext(kind: string) {
          expect(kind).toBe('2d');
          return this.ctx;
        },
      };
      const ctx = createFakeCtx(canvas);
      canvas.ctx = ctx;
      canvases.push(canvas as FakeCanvas);
      return canvas;
    },
  };

  class MockCanvasTexture implements CapturedTexture {
    image: FakeCanvas;
    name = '';
    colorSpace?: string;
    wrapS?: number;
    wrapT?: number;
    minFilter?: number;
    magFilter?: number;
    generateMipmaps?: boolean;
    anisotropy?: number;
    needsUpdate?: boolean;
    disposed = false;
    constructor(image: FakeCanvas) {
      this.image = image;
      textures.push(this);
    }
    dispose() {
      this.disposed = true;
    }
  }

  class MockMaterial {
    name?: string;
    map?: unknown;
    vertexColors?: boolean;
    userData: Record<string, unknown> = {};
    disposed = false;
    constructor(options: Record<string, unknown>) {
      Object.assign(this, options);
      this.userData = {};
      materials.push(this);
    }
    dispose() {
      this.disposed = true;
    }
  }

  const three = {
    SRGBColorSpace: 'srgb',
    RepeatWrapping: 1000,
    LinearMipmapLinearFilter: 1008,
    LinearFilter: 1006,
    CanvasTexture: MockCanvasTexture,
    MeshLambertMaterial: MockMaterial,
  } as unknown as typeof import('three');

  return { three, documentStub, textures, materials, canvases };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('catálogo procedural de acabados', () => {
  it('define 8-12 estilos de muro distintos y al menos 4 azoteas', () => {
    expect(WALL_STYLES.length).toBeGreaterThanOrEqual(8);
    expect(WALL_STYLES.length).toBe(15);
    expect(ROOF_STYLES.length).toBeGreaterThanOrEqual(4);
    expect(new Set(WALL_STYLES.map((s) => s.name)).size).toBe(WALL_STYLES.length);
    expect(new Set(WALL_STYLES.map((s) => s.seed)).size).toBe(WALL_STYLES.length);
    expect(new Set(ROOF_STYLES.map((s) => s.name)).size).toBe(ROOF_STYLES.length);
    expect(new Set(ROOF_STYLES.map((s) => s.seed)).size).toBe(ROOF_STYLES.length);
    const wallTypes = new Set(WALL_STYLES.map((s) => s.style));
    expect(wallTypes.size).toBe(WALL_STYLES.length);
    for (const required of ['cantera', 'ochre', 'faded', 'teal', 'cream', 'blush', 'blue', 'brick'] as const) {
      expect(wallTypes.has(required)).toBe(true);
    }
    const roofTypes = new Set(ROOF_STYLES.map((s) => s.style));
    for (const required of ['concrete', 'clay', 'zinc', 'membrane'] as const) {
      expect(roofTypes.has(required)).toBe(true);
    }
  });

  it('todas las paletas son hexadecimales válidos y con contraste interno', () => {
    for (const spec of [...WALL_STYLES, ...ROOF_STYLES]) {
      for (const hex of [spec.base, spec.trim, spec.accent]) {
        expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
        const [r, g, b] = parseHex(hex);
        expect(r).toBeGreaterThanOrEqual(0);
        expect(r).toBeLessThanOrEqual(255);
        expect(g).toBeGreaterThanOrEqual(0);
        expect(g).toBeLessThanOrEqual(255);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(255);
      }
    }
    for (const wall of WALL_STYLES) {
      const p = wallPalette(wall);
      expect(p.trim).toBe(wall.trim);
      expect(p.accent).toBe(wall.accent);
      const [br, bg, bb] = p.base;
      expect(br + bg + bb).toBeGreaterThan(80);
    }
  });

  it('paletas de muros son claras, poco saturadas y aptas para luz de tarde', () => {
    for (const wall of WALL_STYLES) {
      const lum = relativeLuminance(wall.base);
      const sat = hsvSaturation(wall.base);
      expect(lum, `${wall.name} luminancia`).toBeGreaterThanOrEqual(0.3);
      expect(sat, `${wall.name} saturación`).toBeLessThanOrEqual(0.38);
    }
    // Cantera beige, light ochre, pale blue and muted brick stay distinct.
    const byStyle = Object.fromEntries(WALL_STYLES.map((s) => [s.style, s]));
    expect(relativeLuminance(byStyle.ochre.base)).toBeGreaterThanOrEqual(0.55);
    expect(hsvSaturation(byStyle.ochre.base)).toBeLessThanOrEqual(0.38);
    expect(hsvSaturation(byStyle.blue.base)).toBeLessThanOrEqual(0.34);
    expect(hsvSaturation(byStyle.brick.base)).toBeLessThanOrEqual(0.38);
    expect(relativeLuminance(byStyle.cantera.base)).toBeGreaterThanOrEqual(0.6);
  });

  it('azoteas usan terracota apagada, concreto claro y zinc gris claro', () => {
    for (const roof of ROOF_STYLES) {
      expect(hsvSaturation(roof.base), `${roof.name} saturación`).toBeLessThanOrEqual(0.5);
      expect(relativeLuminance(roof.base), `${roof.name} luminancia`).toBeGreaterThanOrEqual(0.18);
    }
    const byStyle = Object.fromEntries(ROOF_STYLES.map((s) => [s.style, s]));
    expect(hsvSaturation(byStyle.membrane.base)).toBeLessThanOrEqual(0.5);
    expect(hsvSaturation(byStyle.clay.base)).toBeLessThanOrEqual(0.5);
    expect(relativeLuminance(byStyle.concrete.base)).toBeGreaterThanOrEqual(0.52);
    expect(hsvSaturation(byStyle.concrete.base)).toBeLessThanOrEqual(0.25);
    expect(relativeLuminance(byStyle.zinc.base)).toBeGreaterThanOrEqual(0.42);
    expect(hsvSaturation(byStyle.zinc.base)).toBeLessThanOrEqual(0.14);
  });

  it('generador pseudoaleatorio es determinista y varía por semilla', () => {
    const a = mulberry32(12345);
    const b = mulberry32(12345);
    const c = mulberry32(54321);
    const seqA = Array.from({ length: 12 }, () => a());
    const seqB = Array.from({ length: 12 }, () => b());
    const seqC = Array.from({ length: 12 }, () => c());
    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    expect(hashSeed('cantera')).toBe(hashSeed('cantera'));
    expect(hashSeed('cantera')).not.toBe(hashSeed('cantera-2'));
    expect(hashSeed(42)).toBe(hashSeed('42'));
    expect(hashSeed(42)).not.toBe(hashSeed(43));
  });

  it('ruido periódico es continuo en bordes y acotado', () => {
    for (const seed of [7, 1103, 9941]) {
      expect(tileableNoise(0, 0.37, 8, seed)).toBeCloseTo(tileableNoise(1, 0.37, 8, seed), 10);
      expect(tileableNoise(0.61, 0, 8, seed)).toBeCloseTo(tileableNoise(0.61, 1, 8, seed), 10);
      expect(tileableFbm(0, 0.42, seed, 4, 3)).toBeCloseTo(tileableFbm(1, 0.42, seed, 4, 3), 10);
      expect(tileableFbm(0.42, 0, seed, 4, 3)).toBeCloseTo(tileableFbm(0.42, 1, seed, 4, 3), 10);
      for (let i = 0; i < 20; i++) {
        const v = tileableFbm(i / 20, (i * 7) % 20 / 20, seed, 4, 3);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(tileableNoise(0.1, 0.1, 8, seed)).not.toBeCloseTo(tileableNoise(0.6, 0.6, 8, seed), 3);
    }
  });

  it('recetas de textura son deterministas y distintas entre estilos', () => {
    const first = WALL_STYLES.map((s) => textureRecipeStats(s));
    const second = WALL_STYLES.map((s) => textureRecipeStats(s));
    expect(first).toEqual(second);
    expect(new Set(first.map((r) => r.tone)).size).toBeGreaterThan(WALL_STYLES.length - 2);
    for (const stat of [...first, ...ROOF_STYLES.map((s) => textureRecipeStats(s))]) {
      expect(stat.tone).toBeGreaterThanOrEqual(0);
      expect(stat.tone).toBeLessThanOrEqual(1);
    }
  });
});

describe('createFinishes con canvas/three simulados', () => {
  it('crea materiales vertexColors con CanvasTexture sRGB repetible y mipmaps', () => {
    const env = createMockEnvironment();
    vi.stubGlobal('document', env.documentStub);
    const result = createFinishes(env.three);

    expect(result.walls.length).toBe(WALL_STYLES.length);
    expect(result.roofs.length).toBe(ROOF_STYLES.length);
    expect(env.textures.length).toBe(WALL_STYLES.length + ROOF_STYLES.length);
    expect(env.materials.length).toBe(WALL_STYLES.length + ROOF_STYLES.length);
    expect(env.canvases.every((c) => c.width === 256 && c.height === 256)).toBe(true);

    for (const mat of env.materials) {
      expect(mat.vertexColors).toBe(true);
      expect(mat.map).toBeInstanceOf(Object);
      expect(mat.name).toMatch(/^(wall|roof)-/);
    }
    for (const tex of env.textures) {
      expect(tex.colorSpace).toBe('srgb');
      expect(tex.wrapS).toBe(1000);
      expect(tex.wrapT).toBe(1000);
      expect(tex.generateMipmaps).toBe(true);
      expect(tex.minFilter).toBe(1008);
      expect(tex.magFilter).toBe(1006);
      expect(tex.anisotropy).toBe(4);
      expect(tex.needsUpdate).toBe(true);
      expect(tex.name).toMatch(/^(wall|roof)-/);
    }
    expect(new Set(env.textures.map((t) => t.name)).size).toBe(env.textures.length);

    // Each wall tile has a plain light top strip for safe parapet sampling.
    env.canvases.slice(0, WALL_STYLES.length).forEach((canvas, idx) => {
      const strip = canvas.ctx.fillRects.find((r) => r.x === 0 && r.y === 0 && r.w === 512 && r.h === 10);
      expect(strip, `top strip ${WALL_STYLES[idx].name}`).toBeDefined();
      const hex = strip!.fillStyle;
      expect(relativeLuminance(hex), `${WALL_STYLES[idx].name} top lum`).toBeGreaterThanOrEqual(0.65);
      expect(hsvSaturation(hex), `${WALL_STYLES[idx].name} top sat`).toBeLessThanOrEqual(0.25);
    });
  });

  it('pinta píxeles y capas vectoriales ricas, deterministas y distintas por acabado', () => {
    const envA = createMockEnvironment();
    vi.stubGlobal('document', envA.documentStub);
    const resultA = createFinishes(envA.three);

    const envB = createMockEnvironment();
    vi.stubGlobal('document', envB.documentStub);
    createFinishes(envB.three);

    // Each canvas received an opaque base pixel buffer plus many vector drawing ops.
    const baseSignatures: string[] = [];
    envA.canvases.forEach((canvas, idx) => {
      const ctx = canvas.ctx;
      expect(ctx.images.length).toBeGreaterThanOrEqual(1);
      const img = ctx.images[0];
      expect(img.width).toBe(256);
      expect(img.height).toBe(256);
      expect(img.data.length).toBe(256 * 256 * 4);
      let min = 255;
      let max = 0;
      let alphaOk = true;
      for (let i = 0; i < img.data.length; i += 4 * 97) {
        const lum = (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3;
        min = Math.min(min, lum);
        max = Math.max(max, lum);
        if (img.data[i + 3] !== 255) alphaOk = false;
      }
      expect(alphaOk).toBe(true);
      expect(max - min).toBeGreaterThan(1);
      expect(ctx.ops).toBeGreaterThan(idx < WALL_STYLES.length ? 60 : 25);
      expect(ctx.colors.size).toBeGreaterThan(idx < WALL_STYLES.length ? 8 : 4);
      expect(ctx.gradients).toBeGreaterThan(0);
      baseSignatures.push(Array.from(img.data.slice(0, 400)).join(','));
    });

    // Base grain is deterministic for the same recipe and different across styles.
    expect(new Set(baseSignatures).size).toBe(baseSignatures.length);
    const pixelsA = envA.canvases.map((c) => Array.from(c.ctx.images[0].data.slice(0, 2048)).join(','));
    const pixelsB = envB.canvases.map((c) => Array.from(c.ctx.images[0].data.slice(0, 2048)).join(','));
    expect(pixelsA).toEqual(pixelsB);

    // Material arrays follow the exported style catalogs.
    expect(resultA.walls.map((m) => m.name)).toEqual(WALL_STYLES.map((s) => `wall-${s.name}`));
    expect(resultA.roofs.map((m) => m.name)).toEqual(ROOF_STYLES.map((s) => `roof-${s.name}`));
  });

  it('dispose libera texturas y materiales una sola vez', () => {
    const env = createMockEnvironment();
    vi.stubGlobal('document', env.documentStub);
    const result = createFinishes(env.three);
    expect(env.textures.some((t) => t.disposed)).toBe(false);
    expect(env.materials.some((m) => m.disposed)).toBe(false);

    result.dispose();
    expect(env.textures.every((t) => t.disposed)).toBe(true);
    expect(env.materials.every((m) => m.disposed)).toBe(true);
    expect(env.textures.length).toBe(WALL_STYLES.length + ROOF_STYLES.length);
    // Idempotent second call must not throw or double-process.
    expect(() => result.dispose()).not.toThrow();
  });
});
