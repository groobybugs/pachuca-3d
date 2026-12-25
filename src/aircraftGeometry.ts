/** Aeronaves low poly con colores por vértice. Metros reales; +Z al frente, +Y arriba, +X a la izquierda. */
export type Vec = readonly [number, number, number];

export interface CraftMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  triangles: number;
}

/** Hélice o rotor: centro en el marco de la nave, radio y eje de giro. */
export interface Spinner {
  at: Vec;
  radius: number;
  axis: 'z' | 'y' | 'x';
  blades: 1 | 2;
}

export interface CraftModel {
  mesh: CraftMesh;
  spinners: readonly Spinner[];
  /** Radio de la sombra. */
  shadow: number;
}

export type CraftKind = 'single' | 'twin' | 'jet' | 'heli' | 'heliLarge';

const WHITE = 0xf4f2ec;
const GLASS = 0x27343f;
const DARK = 0x3a3d40;
const TIRE = 0x1d1e20;

const channel = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linear = (hex: number): Vec => [channel(((hex >> 16) & 255) / 255), channel(((hex >> 8) & 255) / 255), channel((hex & 255) / 255)];

type Ring = readonly [z: number, rx: number, ry: number, cy?: number, cx?: number];

class Builder {
  private p: number[] = [];
  private n: number[] = [];
  private c: number[] = [];

  /** Triángulo con normal plana orientada hacia afuera de `inside`. */
  tri(a: Vec, b: Vec, c: Vec, inside: Vec, hex: number): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-7) return;
    const flip = nx * (a[0] - inside[0]) + ny * (a[1] - inside[1]) + nz * (a[2] - inside[2]) < 0;
    const k = (flip ? -1 : 1) / len;
    nx *= k; ny *= k; nz *= k;
    const color = linear(hex);
    for (const v of flip ? [a, c, b] : [a, b, c]) {
      this.p.push(v[0], v[1], v[2]);
      this.n.push(nx, ny, nz);
      this.c.push(color[0], color[1], color[2]);
    }
  }

  quad(a: Vec, b: Vec, c: Vec, d: Vec, inside: Vec, hex: number): void {
    this.tri(a, b, c, inside, hex);
    this.tri(a, c, d, inside, hex);
  }

  /** Cuerpo de ocho lados a lo largo de Z. `paint` recibe el tramo y el lado (0 a 7, desde la izquierda y hacia arriba). */
  tube(rings: readonly Ring[], paint: (segment: number, side: number) => number): void {
    const at = (r: Ring, k: number): Vec => {
      const angle = (k / 8) * Math.PI * 2 - Math.PI / 8;
      return [(r[4] ?? 0) + Math.cos(angle) * r[1], (r[3] ?? 0) + Math.sin(angle) * r[2], r[0]];
    };
    for (let i = 0; i < rings.length - 1; i++) {
      const r = rings[i];
      const q = rings[i + 1];
      const inside: Vec = [((r[4] ?? 0) + (q[4] ?? 0)) / 2, ((r[3] ?? 0) + (q[3] ?? 0)) / 2, (r[0] + q[0]) / 2];
      for (let k = 0; k < 8; k++) this.quad(at(r, k), at(r, k + 1), at(q, k + 1), at(q, k), inside, paint(i, k));
    }
  }

  /** Sólido de ocho vértices: cara a (0-3) y cara b (4-7) en el mismo orden. */
  hexa(v: readonly Vec[], hex: number): void {
    const inside: [number, number, number] = [0, 0, 0];
    for (const p of v) for (let i = 0; i < 3; i++) inside[i] += p[i] / 8;
    for (const [a, b, c, d] of [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) {
      this.quad(v[a], v[b], v[c], v[d], inside, hex);
    }
  }

  box(x: number, y: number, z: number, w: number, h: number, l: number, hex: number): void {
    const X = w / 2, Y = h / 2, Z = l / 2;
    this.hexa([
      [x - X, y - Y, z - Z], [x + X, y - Y, z - Z], [x + X, y - Y, z + Z], [x - X, y - Y, z + Z],
      [x - X, y + Y, z - Z], [x + X, y + Y, z - Z], [x + X, y + Y, z + Z], [x - X, y + Y, z + Z],
    ], hex);
  }

  /** Par de alas o estabilizador: raíz y punta con borde de ataque, borde de salida y altura; punta de color. */
  wings(x0: number, x1: number, root: Vec, tip: Vec, thick: number, hex: number, tipHex: number): void {
    const section = (f: number, side: number): Vec[] => {
      const x = (x0 + (x1 - x0) * f) * side;
      const lead = root[0] + (tip[0] - root[0]) * f;
      const trail = root[1] + (tip[1] - root[1]) * f;
      const y = root[2] + (tip[2] - root[2]) * f;
      const t = (thick * (1 - 0.5 * f)) / 2;
      return [[x, y - t, lead], [x, y - t, trail], [x, y + t, trail], [x, y + t, lead]];
    };
    for (const side of [1, -1]) {
      this.hexa([...section(0, side), ...section(0.88, side)], hex);
      this.hexa([...section(0.88, side), ...section(1, side)], tipHex);
    }
  }

  /** Aleta vertical: base y punta con borde de ataque, borde de salida y altura. */
  fin(base: Vec, tip: Vec, thick: number, hex: number, x = 0): void {
    const t = thick / 2;
    this.hexa([
      [x - t, base[2], base[0]], [x + t, base[2], base[0]], [x + t, base[2], base[1]], [x - t, base[2], base[1]],
      [x - t, tip[2], tip[0]], [x + t, tip[2], tip[0]], [x + t, tip[2], tip[1]], [x - t, tip[2], tip[1]],
    ], hex);
  }

  build(): CraftMesh {
    return {
      positions: Float32Array.from(this.p),
      normals: Float32Array.from(this.n),
      colors: Float32Array.from(this.c),
      triangles: this.p.length / 9,
    };
  }
}

/** Franja de color a media altura, ventanillas arriba y panza blanca. Lados 0 y 4 son los costados. */
const livery = (accent: number, windows: ReadonlySet<number>, windshield: number) => (segment: number, side: number): number => {
  if (segment === windshield && side >= 1 && side <= 3) return GLASS;
  if (windows.has(segment) && (side === 1 || side === 3)) return GLASS;
  return side === 0 || side === 4 ? accent : side > 4 ? 0xd9d6ce : WHITE;
};

function single(): CraftModel {
  const b = new Builder();
  const red = 0xc23b2c;
  b.tube([
    [-4.3, 0.06, 0.12, 1.55], [-3.9, 0.14, 0.24, 1.5], [-1.5, 0.46, 0.5, 1.35], [-0.6, 0.56, 0.72, 1.45],
    [1.0, 0.56, 0.74, 1.45], [1.75, 0.52, 0.48, 1.2], [3.2, 0.42, 0.42, 1.15], [3.65, 0.12, 0.14, 1.15],
  ], livery(red, new Set([2, 3]), 4));
  b.wings(0, 5.5, [1.15, -0.45, 2.24], [0.85, -0.25, 2.42], 0.18, WHITE, red);
  b.wings(0, 1.7, [-3.4, -4.25, 1.6], [-3.6, -4.2, 1.6], 0.09, WHITE, red);
  b.fin([-3.0, -4.3, 1.65], [-3.95, -4.45, 2.95], 0.1, red);
  for (const s of [1, -1]) {
    b.hexa([[0.5 * s, 0.95, 0.5], [0.58 * s, 0.95, 0.5], [0.58 * s, 0.95, 0.35], [0.5 * s, 0.95, 0.35], [2.5 * s, 2.24, 0.5], [2.58 * s, 2.24, 0.5], [2.58 * s, 2.24, 0.35], [2.5 * s, 2.24, 0.35]], WHITE);
    b.box(1.15 * s, 0.24, -0.1, 0.16, 0.48, 0.48, TIRE);
    b.box(0.8 * s, 0.6, -0.1, 0.72, 0.08, 0.16, WHITE);
  }
  b.box(0, 0.3, 2.6, 0.14, 0.6, 0.42, TIRE);
  return { mesh: b.build(), spinners: [{ at: [0, 1.15, 3.72], radius: 0.96, axis: 'z', blades: 1 }], shadow: 4.2 };
}

function twin(): CraftModel {
  const b = new Builder();
  const blue = 0x1f5fa8;
  b.tube([
    [-6.6, 0.08, 0.14, 2.3], [-4.0, 0.55, 0.6, 1.95], [-2.0, 0.78, 0.85, 1.75], [0.8, 0.8, 0.88, 1.75],
    [3.0, 0.78, 0.86, 1.75], [3.9, 0.66, 0.6, 1.55], [5.6, 0.4, 0.38, 1.4], [6.4, 0.08, 0.1, 1.32],
  ], livery(blue, new Set([1, 2, 3]), 4));
  b.wings(0, 8.3, [1.5, -0.9, 1.15], [0.6, -0.5, 1.75], 0.3, WHITE, blue);
  b.fin([-4.2, -6.5, 2.3], [-5.9, -7.0, 4.3], 0.18, blue);
  b.wings(0, 2.8, [-5.8, -7.0, 4.3], [-6.2, -7.0, 4.35], 0.12, WHITE, blue);
  for (const s of [1, -1]) {
    b.tube([[-1.2, 0.12, 0.12, 1.4, 2.6 * s], [0.4, 0.42, 0.42, 1.4, 2.6 * s], [2.4, 0.38, 0.38, 1.4, 2.6 * s], [2.9, 0.12, 0.12, 1.4, 2.6 * s]], (i, k) => (i === 2 ? DARK : k === 0 || k === 4 ? blue : WHITE));
    b.box(2.6 * s, 0.5, 0.1, 0.36, 1, 0.62, TIRE);
  }
  b.box(0, 0.5, 4.3, 0.26, 1, 0.5, TIRE);
  return {
    mesh: b.build(),
    spinners: [{ at: [2.6, 1.4, 2.96], radius: 1.2, axis: 'z', blades: 2 }, { at: [-2.6, 1.4, 2.96], radius: 1.2, axis: 'z', blades: 2 }],
    shadow: 6.2,
  };
}

function jet(): CraftModel {
  const b = new Builder();
  const gold = 0xc9973a;
  b.tube([
    [-6.4, 0.1, 0.16, 2.35], [-4.2, 0.62, 0.68, 2.0], [-1.8, 0.86, 0.92, 1.85], [1.4, 0.88, 0.94, 1.85],
    [3.8, 0.84, 0.9, 1.85], [4.9, 0.66, 0.6, 1.62], [6.5, 0.36, 0.34, 1.45], [7.3, 0.05, 0.06, 1.35],
  ], livery(gold, new Set([2, 3]), 4));
  b.wings(0, 7.75, [1.3, -1.7, 1.15], [-1.5, -2.6, 1.7], 0.28, WHITE, gold);
  b.fin([-4.0, -6.4, 2.5], [-6.3, -7.4, 4.7], 0.18, gold);
  b.wings(0, 2.9, [-5.9, -7.2, 4.6], [-6.9, -7.5, 4.65], 0.12, WHITE, gold);
  for (const s of [1, -1]) {
    b.tube([[-5.2, 0.3, 0.3, 2.45, 1.4 * s], [-4.6, 0.46, 0.46, 2.45, 1.4 * s], [-2.6, 0.48, 0.48, 2.45, 1.4 * s], [-2.4, 0.3, 0.3, 2.45, 1.4 * s]], (i) => (i === 1 ? WHITE : DARK));
    b.box(1.6 * s, 0.5, -1.2, 0.34, 1, 0.6, TIRE);
  }
  b.box(0, 0.5, 4.6, 0.24, 1, 0.48, TIRE);
  return { mesh: b.build(), spinners: [], shadow: 6 };
}

function helicopter(k: number, accent: number): CraftModel {
  const b = new Builder();
  b.tube([
    [-6.4 * k, 0.1 * k, 0.14 * k, 2.0 * k], [-1.9 * k, 0.24 * k, 0.3 * k, 1.85 * k], [-1.0 * k, 0.72 * k, 0.86 * k, 1.5 * k], [0.4 * k, 0.86 * k, 1.0 * k, 1.45 * k],
    [1.5 * k, 0.78 * k, 0.86 * k, 1.35 * k], [2.4 * k, 0.4 * k, 0.4 * k, 1.05 * k], [2.65 * k, 0.06 * k, 0.08 * k, 1.0 * k],
  ], (i, side) => {
    if (i === 4 && side <= 4) return GLASS;
    if (i === 3 && (side === 1 || side === 3)) return GLASS;
    if (i === 0) return side >= 1 && side <= 3 ? accent : WHITE;
    return side === 0 || side === 4 || side === 2 ? accent : WHITE;
  });
  b.box(0, 2.62 * k, 0, 0.7 * k, 0.5 * k, 1.5 * k, DARK);
  b.box(0, 2.98 * k, 0.1 * k, 0.14 * k, 0.4 * k, 0.14 * k, DARK);
  b.fin([-5.9 * k, -6.6 * k, 1.9 * k], [-6.4 * k, -6.9 * k, 3.1 * k], 0.12 * k, accent);
  b.wings(0, 1.1 * k, [-5.0 * k, -5.5 * k, 2.0 * k], [-5.1 * k, -5.5 * k, 2.0 * k], 0.08 * k, WHITE, accent);
  for (const s of [1, -1]) {
    b.box(1.0 * k * s, 0.08 * k, 0.4 * k, 0.12 * k, 0.12 * k, 3.4 * k, DARK);
    for (const z of [1.2, -0.4]) b.box(0.86 * k * s, 0.4 * k, z * k, 0.1 * k, 0.62 * k, 0.1 * k, DARK);
  }
  return {
    mesh: b.build(),
    spinners: [{ at: [0, 3.18 * k, 0.1 * k], radius: 5 * k, axis: 'y', blades: 2 }, { at: [0.2 * k, 2.5 * k, -6.5 * k], radius: 0.85 * k, axis: 'x', blades: 1 }],
    shadow: 3.4 * k,
  };
}

export function buildCraft(kind: CraftKind): CraftModel {
  if (kind === 'single') return single();
  if (kind === 'twin') return twin();
  if (kind === 'jet') return jet();
  return kind === 'heli' ? helicopter(1, 0xd8402f) : helicopter(1.18, 0x1c4f9c);
}
