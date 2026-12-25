import { lngLatToLocalMetersInto } from './matchMath';

/** Simulación determinista de vuelos. La posición depende solo del tiempo: no hay estado que se desvíe. */
export const FLIGHTS_MIN_ZOOM = 14;
export const PLANE_COUNT = 4;
export const CIRCUIT_STEP_S = 0.2;

export interface FlightData {
  runway: [[number, number], [number, number]];
  taxi: Array<[number, number]>;
  parked: Array<[number, number, number]>;
  pads: Array<[number, number, number]>;
  heliRoutes: Array<[number, number]>;
  circuit: { upwind: number; offset: number; base: number; height: number };
}

export interface CraftState {
  east: number;
  north: number;
  /** Metros sobre la referencia: pista para aviones, plataforma de salida o llegada para helicópteros. */
  height: number;
  heading: number;
  pitch: number;
  bank: number;
}

const isPair = (v: unknown): v is [number, number] =>
  Array.isArray(v) && v.length >= 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

export function parseFlightData(raw: unknown): FlightData {
  const d = raw as Partial<FlightData> | null;
  if (
    !d ||
    !Array.isArray(d.runway) || d.runway.length !== 2 || !d.runway.every(isPair) ||
    !Array.isArray(d.taxi) || d.taxi.length < 2 || !d.taxi.every(isPair) ||
    !Array.isArray(d.parked) || !d.parked.every(isPair) ||
    !Array.isArray(d.pads) || !d.pads.every(isPair) ||
    !Array.isArray(d.heliRoutes) || !d.heliRoutes.every((r) => isPair(r) && r.every((i) => d.pads![i])) ||
    !d.circuit
  ) {
    throw new Error('vuelos.json inválido');
  }
  return d as FlightData;
}

interface Node {
  e: number;
  n: number;
  /** Recorte de esquina en metros. */
  cut: number;
  speed: number;
  height: number;
  /** Segundos detenido al llegar. */
  hold?: number;
}

/** Tabla con muestras a paso de tiempo fijo: leer un avión cuesta una interpolación. */
export interface CircuitTable {
  duration: number;
  count: number;
  east: Float32Array;
  north: Float32Array;
  height: Float32Array;
  heading: Float32Array;
  pitch: Float32Array;
  bank: Float32Array;
}

const G = 9.81;
/** Espera en el punto real de OSM: con cuatro aviones, justo lo que tarda en aterrizar y salir el siguiente. */
const HOLD_S = 78;

function smooth(src: Float64Array, radius: number): Float64Array {
  const n = src.length;
  const out = new Float64Array(n);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) sum += src[(i + n) % n];
  for (let i = 0; i < n; i++) {
    out[i] = sum / (2 * radius + 1);
    sum += src[(i + radius + 1) % n] - src[(i - radius + n) % n];
  }
  return out;
}

/** Circuito cerrado: despegue, viraje a la derecha, aproximación, aterrizaje y rodaje por la calle real. */
export function buildCircuit(data: FlightData, origin: readonly [number, number]): CircuitTable {
  const local = (p: readonly number[]): [number, number] => {
    const out = { east: 0, north: 0 };
    lngLatToLocalMetersInto(p[0], p[1], origin, out);
    return [out.east, out.north];
  };
  const a = local(data.runway[0]);
  const b = local(data.runway[1]);
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ue = (b[0] - a[0]) / length;
  const un = (b[1] - a[1]) / length;
  const along = (p: readonly [number, number]): number => (p[0] - a[0]) * ue + (p[1] - a[1]) * un;
  const at = (s: number, lateral: number): [number, number] => [a[0] + ue * s + un * lateral, a[1] + un * s - ue * lateral];

  const taxi = data.taxi.map(local);
  const exit = along(taxi[0]);
  const entry = along(taxi[taxi.length - 1]);
  const c = data.circuit;
  const nodes: Node[] = [];
  const add = (p: [number, number], cut: number, speed: number, height: number, hold = 0): void => {
    nodes.push({ e: p[0], n: p[1], cut, speed, height, hold });
  };
  add(at(entry, 0), 9, 4, 0);
  add(at(entry + 30, 0), 0, 8, 0);
  add(at(entry + 660, 0), 0, 46, 0);
  add(at(entry + 1500, 0), 0, 52, 75);
  add(at(c.upwind, 0), 750, 55, 230);
  add(at(c.upwind, c.offset), 650, 58, c.height);
  add(at((c.upwind + c.base) / 2, c.offset), 0, 58, c.height);
  add(at(c.base, c.offset), 650, 50, 215);
  add(at(c.base, 0), 650, 46, 172);
  add(at(-250, 0), 0, 44, 24);
  add(at(180, 0), 0, 42, 1.2);
  add(at(300, 0), 0, 40, 0);
  add(at(exit - 30, 0), 0, 8, 0);
  add(at(exit, 0), 9, 6, 0);
  // La penúltima parte del rodaje se detiene en el punto de espera, antes de entrar a la pista.
  for (let i = 1; i < taxi.length - 1; i++) {
    const wait = i === taxi.length - 2;
    add(taxi[i], wait ? 0 : 2, wait ? 0 : 6, 0, wait ? HOLD_S : 0);
  }

  // Muestras densas con espacio, tiempo, altura; las esquinas son curvas cuadráticas.
  const E: number[] = [];
  const N: number[] = [];
  const H: number[] = [];
  const T: number[] = [];
  let time = 0;
  let pe = Number.NaN;
  let pn = 0;
  let pv = 0;
  const push = (e: number, n: number, speed: number, height: number): void => {
    if (!Number.isNaN(pe)) time += (2 * Math.hypot(e - pe, n - pn)) / Math.max(0.6, speed + pv);
    E.push(e); N.push(n); H.push(height); T.push(time);
    pe = e; pn = n; pv = speed;
  };
  const count = nodes.length;
  const cutOf = (i: number): number => {
    const p = nodes[(i + count - 1) % count];
    const q = nodes[i % count];
    const r = nodes[(i + 1) % count];
    return Math.min(q.cut, 0.45 * Math.hypot(q.e - p.e, q.n - p.n), 0.45 * Math.hypot(r.e - q.e, r.n - q.n));
  };
  for (let i = 0; i < count; i++) {
    const p = nodes[i];
    const q = nodes[(i + 1) % count];
    const r = nodes[(i + 2) % count];
    const len = Math.hypot(q.e - p.e, q.n - p.n);
    const from = cutOf(i) / len;
    const cut = cutOf(i + 1);
    const to = 1 - cut / len;
    const step = p.height + q.height > 0 ? 20 : 1.5;
    const mix = (f: number, e: number, n: number): void =>
      push(e, n, Math.sqrt(p.speed ** 2 + (q.speed ** 2 - p.speed ** 2) * f), p.height + (q.height - p.height) * f);
    const parts = Math.max(1, Math.ceil(((to - from) * len) / step));
    for (let k = i === 0 ? 0 : 1; k <= parts; k++) {
      const f = from + ((to - from) * k) / parts;
      mix(f, p.e + (q.e - p.e) * f, p.n + (q.n - p.n) * f);
    }
    if (q.hold) {
      time += q.hold;
      push(q.e, q.n, 0, q.height);
    }
    if (cut <= 0) continue;
    const next = Math.hypot(r.e - q.e, r.n - q.n);
    const xe = q.e - ((q.e - p.e) / len) * cut;
    const xn = q.n - ((q.n - p.n) / len) * cut;
    const ye = q.e + ((r.e - q.e) / next) * cut;
    const yn = q.n + ((r.n - q.n) / next) * cut;
    const arc = Math.max(4, Math.ceil((1.7 * cut) / step));
    for (let k = 1; k <= arc; k++) {
      const f = k / arc;
      const g = 1 - f;
      const e = g * g * xe + 2 * g * f * q.e + f * f * ye;
      const n = g * g * xn + 2 * g * f * q.n + f * f * yn;
      if (f <= 0.5) mix(to + (1 - to) * f * 2, e, n);
      else {
        const h = ((f - 0.5) * 2 * cut) / next;
        push(e, n, Math.sqrt(q.speed ** 2 + (r.speed ** 2 - q.speed ** 2) * h), q.height + (r.height - q.height) * h);
      }
    }
  }

  const samples = Math.round(time / CIRCUIT_STEP_S);
  const duration = samples * CIRCUIT_STEP_S;
  const e = new Float64Array(samples);
  const n = new Float64Array(samples);
  const h = new Float64Array(samples);
  for (let i = 0, k = 0; i < samples; i++) {
    const t = (i / samples) * time;
    while (k < T.length - 2 && T[k + 1] < t) k++;
    const f = Math.min(1, Math.max(0, (t - T[k]) / Math.max(1e-6, T[k + 1] - T[k])));
    e[i] = E[k] + (E[k + 1] - E[k]) * f;
    n[i] = N[k] + (N[k + 1] - N[k]) * f;
    h[i] = H[k] + (H[k + 1] - H[k]) * f;
  }
  const hs = smooth(h, 12);
  const heading = new Float64Array(samples);
  let last = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < samples; i++) {
      const j = (i + 2) % samples;
      const k = (i + samples - 2) % samples;
      const de = e[j] - e[k];
      const dn = n[j] - n[k];
      // Detenido no hay rumbo nuevo: conserva el anterior.
      if (Math.hypot(de, dn) > 0.3) last += Math.atan2(Math.sin(Math.atan2(de, dn) - last), Math.cos(Math.atan2(de, dn) - last));
      heading[i] = last;
    }
  }
  const rate = new Float64Array(samples);
  const climb = new Float64Array(samples);
  for (let i = 0; i < samples; i++) {
    const j = (i + 5) % samples;
    const k = (i + samples - 5) % samples;
    const turn = Math.atan2(Math.sin(heading[j] - heading[k]), Math.cos(heading[j] - heading[k])) / (10 * CIRCUIT_STEP_S);
    const speed = Math.hypot(e[j] - e[k], n[j] - n[k]) / (10 * CIRCUIT_STEP_S);
    rate[i] = hs[i] > 15 ? Math.max(-0.5, Math.min(0.5, Math.atan((speed * turn) / G))) : 0;
    climb[i] = hs[i] > 0.3 && speed > 20 ? Math.atan2(hs[j] - hs[k], speed * 10 * CIRCUIT_STEP_S) + 0.035 : 0;
  }
  return {
    duration,
    count: samples,
    east: Float32Array.from(e),
    north: Float32Array.from(n),
    height: Float32Array.from(h, (v, i) => (v <= 0 ? 0 : Math.max(0, hs[i]))),
    heading: Float32Array.from(heading),
    pitch: Float32Array.from(smooth(climb, 6)),
    bank: Float32Array.from(smooth(rate, 12)),
  };
}

export function samplePlane(table: CircuitTable, plane: number, time: number, out: CraftState): CraftState {
  const t = (((time + (plane * table.duration) / PLANE_COUNT) % table.duration) + table.duration) % table.duration;
  const x = t / CIRCUIT_STEP_S;
  const i = Math.min(table.count - 1, Math.floor(x));
  const j = (i + 1) % table.count;
  const f = x - i;
  out.east = table.east[i] + (table.east[j] - table.east[i]) * f;
  out.north = table.north[i] + (table.north[j] - table.north[i]) * f;
  out.height = table.height[i] + (table.height[j] - table.height[i]) * f;
  const d = table.heading[j] - table.heading[i];
  out.heading = table.heading[i] + Math.atan2(Math.sin(d), Math.cos(d)) * f;
  out.pitch = table.pitch[i] + (table.pitch[j] - table.pitch[i]) * f;
  out.bank = table.bank[i] + (table.bank[j] - table.bank[i]) * f;
  return out;
}

export interface HeliRoute {
  ae: number;
  an: number;
  be: number;
  bn: number;
  distance: number;
  heading: number;
  offset: number;
}

const HELI_WAIT_S = 20;
const HELI_LIFT_S = 9;
const HELI_LIFT_M = 30;
const HELI_SPEED = 50;
const HELI_RAMP_S = 16;
export const HELI_CRUISE_M = 180;

const ease = (x: number): number => {
  const v = Math.min(1, Math.max(0, x));
  return v * v * (3 - 2 * v);
};

export function buildHeliRoutes(data: FlightData, origin: readonly [number, number]): HeliRoute[] {
  const a = { east: 0, north: 0 };
  const b = { east: 0, north: 0 };
  return data.heliRoutes.map(([i, j], k) => {
    lngLatToLocalMetersInto(data.pads[i][0], data.pads[i][1], origin, a);
    lngLatToLocalMetersInto(data.pads[j][0], data.pads[j][1], origin, b);
    const de = b.east - a.east;
    const dn = b.north - a.north;
    return {
      ae: a.east, an: a.north, be: b.east, bn: b.north,
      distance: Math.hypot(de, dn), heading: Math.atan2(de, dn), offset: 12 + k * 37,
    };
  });
}

/**
 * Posición de un helicóptero que va y viene entre dos helipuertos. `padA` y `padB` son cotas absolutas de las
 * plataformas; `height` sale también absoluta para posarse exacto en azoteas.
 */
export function sampleHeli(route: HeliRoute, padA: number, padB: number, time: number, out: CraftState): CraftState {
  const cruise = route.distance / HELI_SPEED + HELI_RAMP_S;
  const leg = HELI_WAIT_S + 2 * HELI_LIFT_S + cruise;
  const t = (((time + route.offset) % (2 * leg)) + 2 * leg) % (2 * leg);
  const back = t >= leg;
  const s = (back ? t - leg : t) - HELI_WAIT_S;
  const from = back ? padB : padA;
  const to = back ? padA : padB;
  const fly = s - HELI_LIFT_S;

  // Avance trapezoidal: acelera HELI_RAMP_S, crucero, frena HELI_RAMP_S.
  const ramp = Math.min(HELI_RAMP_S, cruise / 2);
  const x = Math.min(cruise, Math.max(0, fly));
  const v = route.distance / (cruise - ramp);
  let done: number;
  let tilt = 0;
  if (x < ramp) {
    done = (v * x * x) / (2 * ramp);
    if (x > 0) tilt = -Math.sin((Math.PI * x) / ramp) * 0.2 - 0.06 * (x / ramp);
  } else if (x > cruise - ramp) {
    const y = cruise - x;
    done = route.distance - (v * y * y) / (2 * ramp);
    if (y > 0) tilt = Math.sin((Math.PI * y) / ramp) * 0.18 - 0.06 * (y / ramp);
  } else {
    done = v * (x - ramp / 2);
    tilt = -0.06;
  }
  const f = done / route.distance;
  const p = back ? 1 - f : f;
  out.east = route.ae + (route.be - route.ae) * p;
  out.north = route.an + (route.bn - route.an) * p;

  const top = Math.max(from, to) + HELI_CRUISE_M;
  const lift = HELI_LIFT_M * ease(s / HELI_LIFT_S);
  const land = HELI_LIFT_M * ease((HELI_LIFT_S + cruise - fly) / HELI_LIFT_S);
  if (fly <= 0) out.height = from + lift;
  else if (fly >= cruise) out.height = to + land;
  else {
    const up = ease(x / (cruise * 0.35));
    const down = ease((cruise - x) / (cruise * 0.35));
    out.height = x < cruise / 2 ? from + HELI_LIFT_M + (top - from - HELI_LIFT_M) * up : to + HELI_LIFT_M + (top - to - HELI_LIFT_M) * down;
  }
  // Gira sobre su eje al despegar para encarar el destino.
  out.heading = route.heading + (back ? Math.PI : 0) - Math.PI * (1 - ease(s / HELI_LIFT_S));
  out.pitch = tilt;
  out.bank = 0;
  return out;
}

/** Matriz de instancia (eje X izquierda, Y arriba, Z al frente) en el marco este, arriba, -norte. */
export function writeCraftMatrix(target: Float32Array, offset: number, s: CraftState, up: number, scale: number): void {
  const sh = Math.sin(s.heading);
  const ch = Math.cos(s.heading);
  const sp = Math.sin(s.pitch);
  const cp = Math.cos(s.pitch);
  const sb = Math.sin(s.bank);
  const cb = Math.cos(s.bank);
  // Derecha y arriba sin alabeo; luego el alabeo las mezcla (positivo baja el ala derecha).
  const ux = -sh * sp;
  const uz = ch * sp;
  target[offset] = -(ch * cb - ux * sb) * scale;
  target[offset + 1] = cp * sb * scale;
  target[offset + 2] = -(sh * cb - uz * sb) * scale;
  target[offset + 3] = 0;
  target[offset + 4] = (ux * cb + ch * sb) * scale;
  target[offset + 5] = cp * cb * scale;
  target[offset + 6] = (uz * cb + sh * sb) * scale;
  target[offset + 7] = 0;
  target[offset + 8] = sh * cp * scale;
  target[offset + 9] = sp * scale;
  target[offset + 10] = -ch * cp * scale;
  target[offset + 11] = 0;
  target[offset + 12] = s.east;
  target[offset + 13] = up;
  target[offset + 14] = -s.north;
  target[offset + 15] = 1;
}
