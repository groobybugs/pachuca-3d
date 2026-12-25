/**
 * Deterministic pitch-match simulation and pure math for Matches3DLayer.
 * No DOM, no three.js imports, zero per-step heap allocations (reused objects/typed arrays).
 * Local simulation frame: (x, y) in meters relative to pitch centre;
 * x along pitch length (half-extent L/2), y along pitch width (half-extent W/2).
 */

export const MATCHES_LAYER_ID = 'matches-3d';
export const MATCHES_MIN_ZOOM = 17;
export const MATCHES_MAX_DIST_M = 600;
export const MAX_ACTIVE_PITCHES = 3;
export const MAX_FPS = 30;
export const FRAME_INTERVAL_MS = 1000 / MAX_FPS;
export const MATCHES_DRAW_CALLS = 5;
export const MAX_TRIANGLES_PER_PLAYER = 56;
export const PLAYER_HEIGHT_M = 1.75;
export const BALL_RADIUS_M = 0.22;
export const MAX_PLAYERS_PER_MATCH = 23;

export type PitchSport = 'soccer' | 'futsal' | 'basketball' | 'tennis' | 'volleyball';
export type RGB = readonly [number, number, number];

export const PITCH_SPORTS: readonly PitchSport[] = ['soccer', 'futsal', 'basketball', 'tennis', 'volleyball'];

// Generic shirts only: no real clubs, crests or player names.
export const TEAM_SHIRT_RGB: readonly RGB[] = [
  [0.86, 0.2, 0.15], // team 0: crimson red
  [0.16, 0.39, 0.9], // team 1: royal blue
];
export const TEAM_SHORTS_RGB: readonly RGB[] = [
  [0.11, 0.14, 0.24], // team 0: dark navy
  [0.95, 0.95, 0.97], // team 1: white
];
export const REFEREE_SHIRT_RGB: RGB = [0.97, 0.83, 0.12];
export const REFEREE_SHORTS_RGB: RGB = [0.1, 0.1, 0.12];
export const SKIN_TONES_RGB: readonly RGB[] = [
  [0.95, 0.79, 0.67],
  [0.86, 0.65, 0.49],
  [0.72, 0.5, 0.35],
  [0.56, 0.38, 0.26],
  [0.4, 0.27, 0.19],
  [0.9, 0.71, 0.56],
];

export interface PitchSpec {
  sport: PitchSport;
  lng: number;
  lat: number;
  length: number;
  width: number;
  heading: number; // compass degrees clockwise from North of length axis, [0, 180)
  stadium: boolean;
}

export interface SimPlayer {
  id: number;
  team: number; // 0, 1, or -1 for referee
  index: number; // index within team (0 = GK in soccer), -1 for referee
  isGoalkeeper: boolean;
  isReferee: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number; // facing unit vector along length
  fy: number; // facing unit vector along width
  phase: number; // running leg cycle phase
  speed: number; // current speed m/s
  skin: number; // index into SKIN_TONES_RGB
}

export interface MatchStats {
  passes: number;
  shots: number;
  goals: number;
  saves: number;
  steals: number;
  hits: number;
  points: number;
}

const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isPitchSport(v: unknown): v is PitchSport {
  return typeof v === 'string' && (PITCH_SPORTS as readonly string[]).includes(v);
}

export function soccerTeamSize(lengthM: number): number {
  if (lengthM >= 80) return 11;
  if (lengthM >= 45) return 7;
  return 5;
}

export function teamSizeForSport(sport: PitchSport, lengthM: number): number {
  switch (sport) {
    case 'soccer':
      return soccerTeamSize(lengthM);
    case 'futsal':
      return 5;
    case 'basketball':
      return 5;
    case 'tennis':
      return 2;
    case 'volleyball':
      return 6;
  }
}

function normalizeEntry(raw: unknown): PitchSpec | null {
  let sport: unknown;
  let lng: unknown;
  let lat: unknown;
  let length: unknown;
  let width: unknown;
  let heading: unknown;
  let stadium = false;

  if (Array.isArray(raw)) {
    if (raw.length < 6) return null;
    sport = raw[0];
    lng = raw[1];
    lat = raw[2];
    length = raw[3];
    width = raw[4];
    heading = raw[5];
    for (let i = 6; i < raw.length; i++) {
      if (raw[i] === 'stadium') stadium = true;
    }
  } else if (isRecord(raw)) {
    sport = raw.sport;
    lng = raw.lng;
    lat = raw.lat;
    length = raw.length ?? raw.length_m;
    width = raw.width ?? raw.width_m;
    heading = raw.heading;
    stadium = raw.stadium === true || raw.flag === 'stadium';
  } else {
    return null;
  }

  if (!isPitchSport(sport)) return null;
  if (!isFiniteNum(lng) || !isFiniteNum(lat) || !isFiniteNum(length) || !isFiniteNum(width) || !isFiniteNum(heading)) {
    return null;
  }
  if (length <= 0 || width <= 0) return null;

  let len = length;
  let wid = width;
  let head = ((heading % 180) + 180) % 180;
  if (len < wid) {
    const tmp = len;
    len = wid;
    wid = tmp;
    head = (head + 90) % 180;
  }
  return { sport, lng, lat, length: len, width: wid, heading: head, stadium };
}

/** Parse compact partidos.json (array of [sport,lng,lat,length_m,width_m,heading(,"stadium")]). */
export function parsePartidosData(raw: unknown): PitchSpec[] {
  const list: unknown = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.pitches) ? raw.pitches : null;
  if (!Array.isArray(list)) return [];
  const out: PitchSpec[] = [];
  for (let i = 0; i < list.length; i++) {
    const spec = normalizeEntry(list[i]);
    if (spec) out.push(spec);
  }
  return out;
}

export function lngLatToLocalMetersInto(
  lng: number,
  lat: number,
  origin: readonly [number, number],
  out: { east: number; north: number },
): void {
  const lat0 = origin[1] * DEG2RAD;
  const s = 1 / (EARTH_CIRCUMFERENCE * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = clamp(lat, -85.05112878, 85.05112878);
  const latRad = cl * DEG2RAD;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  out.east = (x - x0) / s;
  out.north = -(y - y0) / s;
}

export function distanceMetersBetween(lngA: number, latA: number, lngB: number, latB: number): number {
  const meanLat = ((latA + latB) * 0.5) * DEG2RAD;
  const dx = (lngB - lngA) * DEG2RAD * 6378137 * Math.cos(meanLat);
  const dy = (latB - latA) * DEG2RAD * 6378137;
  return Math.hypot(dx, dy);
}

/**
 * Zero-allocation nearest-pitch selector: writes up to maxCount pitch indices (sorted by distance)
 * into outIndices/outDists and returns how many are within maxDistM of camera centre.
 */
export function selectNearestIndicesInto(
  pitches: readonly PitchSpec[],
  centerLng: number,
  centerLat: number,
  outIndices: Int32Array,
  outDists: Float64Array,
  maxDistM = MATCHES_MAX_DIST_M,
  maxCount = MAX_ACTIVE_PITCHES,
): number {
  const limit = Math.min(maxCount, outIndices.length, outDists.length);
  let count = 0;
  for (let k = 0; k < limit; k++) {
    outIndices[k] = -1;
    outDists[k] = Infinity;
  }
  for (let i = 0; i < pitches.length; i++) {
    const p = pitches[i];
    const d = distanceMetersBetween(centerLng, centerLat, p.lng, p.lat);
    if (d > maxDistM) continue;
    if (count < limit || d < outDists[limit - 1]) {
      // Insertion into small sorted prefix.
      let pos = count < limit ? count : limit - 1;
      while (pos > 0 && d < outDists[pos - 1]) {
        outDists[pos] = outDists[pos - 1];
        outIndices[pos] = outIndices[pos - 1];
        pos--;
      }
      outDists[pos] = d;
      outIndices[pos] = i;
      if (count < limit) count++;
    }
  }
  return count;
}

export function selectNearestPitches(
  pitches: readonly PitchSpec[],
  centerLng: number,
  centerLat: number,
  maxDistM = MATCHES_MAX_DIST_M,
  maxCount = MAX_ACTIVE_PITCHES,
): PitchSpec[] {
  const idx = new Int32Array(maxCount);
  const dists = new Float64Array(maxCount);
  const n = selectNearestIndicesInto(pitches, centerLng, centerLat, idx, dists, maxDistM, maxCount);
  const out: PitchSpec[] = [];
  for (let i = 0; i < n; i++) out.push(pitches[idx[i]]);
  return out;
}

export interface MatchVisibilityInput {
  ready: boolean;
  is3d: boolean;
  zoom: number;
  inRange: boolean;
}

export function shouldRenderMatches(v: MatchVisibilityInput): boolean {
  return Boolean(v.ready && v.is3d && v.inRange && Number.isFinite(v.zoom) && v.zoom >= MATCHES_MIN_ZOOM);
}

export interface MatchAnimationInput {
  visible: boolean;
  playing: boolean;
  tabHidden: boolean;
  reducedMotion: boolean;
}

export function shouldAnimateMatches(v: MatchAnimationInput): boolean {
  return Boolean(v.visible && v.playing && !v.tabHidden && !v.reducedMotion);
}

/**
 * Compose target[16] for T(east, up, -north) * Ry(rotY) * Rx(tiltX) * S(sx, sy, sz)
 * directly into a preallocated Float32Array (scene convention: x east, y up, z = -north).
 */
export function writePartMatrix(
  target: Float32Array,
  offset: number,
  east: number,
  up: number,
  north: number,
  rotY: number,
  tiltX: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const cy = Math.cos(rotY);
  const syw = Math.sin(rotY);
  const ct = Math.cos(tiltX);
  const st = Math.sin(tiltX);
  target[offset] = cy * sx;
  target[offset + 1] = 0;
  target[offset + 2] = -syw * sx;
  target[offset + 3] = 0;
  target[offset + 4] = syw * st * sy;
  target[offset + 5] = ct * sy;
  target[offset + 6] = cy * st * sy;
  target[offset + 7] = 0;
  target[offset + 8] = syw * ct * sz;
  target[offset + 9] = -st * sz;
  target[offset + 10] = cy * ct * sz;
  target[offset + 11] = 0;
  target[offset + 12] = east;
  target[offset + 13] = up;
  target[offset + 14] = -north;
  target[offset + 15] = 1;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function defaultSeedForPitch(p: PitchSpec): number {
  const a = Math.round(p.lng * 1e5) ^ Math.round(p.lat * 1e5);
  const b = Math.round(p.length * 10) * 31 + p.sport.length * 7919;
  return ((a * 2654435761) ^ b ^ 0x9e3779b9) >>> 0;
}

function formationLineCounts(outfield: number): number[] {
  if (outfield <= 2) return [outfield];
  if (outfield === 3) return [1, 2];
  if (outfield === 4) return [1, 2, 1];
  if (outfield === 6) return [2, 3, 1];
  if (outfield === 9) return [3, 3, 3];
  if (outfield === 10) return [4, 3, 3];
  // Generic split into 3 lines.
  const a = Math.max(1, Math.round(outfield * 0.35));
  const c = Math.max(1, Math.round(outfield * 0.3));
  const b = Math.max(1, outfield - a - c);
  return [a, b, c];
}

interface FlightState {
  active: boolean;
  elapsed: number;
  duration: number;
  sx: number;
  sy: number;
  sz: number;
  tx: number;
  ty: number;
  tz: number;
  arcH: number;
  kind: number; // 0 soccer pass, 1 shot (soccer/basketball), 2 serve/racket hit, 3 tennis winner, 4 bump, 5 set, 6 spike
  team: number;
  targetPlayer: number; // index in players or -1
  onTarget: boolean;
  extra: number; // basketball points or shot metadata
}

const KIND_PASS = 0;
const KIND_SHOT = 1;
const KIND_RACKET = 2;
const KIND_WINNER = 3;
const KIND_BUMP = 4;
const KIND_SET = 5;
const KIND_SPIKE = 6;

export class MatchSimulation {
  readonly pitch: PitchSpec;
  readonly teamSize: number;
  readonly players: SimPlayer[] = [];
  readonly ball = { x: 0, y: 0, z: BALL_RADIUS_M, vx: 0, vy: 0, vz: 0 };
  readonly stats: MatchStats = { passes: 0, shots: 0, goals: 0, saves: 0, steals: 0, hits: 0, points: 0 };
  score0 = 0;
  score1 = 0;
  time = 0;
  holder = -1;
  rallyHits = 0;
  longestRally = 0;
  kickoffs = 0;

  private readonly rand: () => number;
  private readonly halfL: number;
  private readonly halfW: number;
  private readonly margin: number;
  private readonly netMargin: number;
  private readonly goalHalfW: number;
  private readonly slotFx: Float64Array;
  private readonly slotFy: Float64Array;
  private readonly gkIndex: [number, number] = [-1, -1];
  private readonly flight: FlightState = {
    active: false,
    elapsed: 0,
    duration: 1,
    sx: 0,
    sy: 0,
    sz: 0,
    tx: 0,
    ty: 0,
    tz: 0,
    arcH: 1,
    kind: 0,
    team: 0,
    targetPlayer: -1,
    onTarget: true,
    extra: 0,
  };
  private restartTimer = 0;
  private restartTeam = 0;
  private kickTaker = 0;
  private actionTimer = 0.8;
  private pickupCooldown = 0;
  private stealCooldown = 1.5;
  private bounceTimer = 0;
  private bounceReceiver = -1;
  private serverTeam = 0;
  private inboundSpotX = 0;
  private inboundSpotY = 0;

  constructor(pitch: PitchSpec, seed?: number) {
    this.pitch = normalizeEntry(pitch) ?? pitch;
    this.halfL = this.pitch.length * 0.5;
    this.halfW = this.pitch.width * 0.5;
    this.margin = Math.min(0.45, this.halfW * 0.2, this.halfL * 0.2);
    this.netMargin = Math.min(0.8, this.halfL * 0.15);
    this.goalHalfW = Math.min(3.66, this.halfW * 0.24);
    this.rand = mulberry32(seed ?? defaultSeedForPitch(this.pitch));
    this.teamSize = teamSizeForSport(this.pitch.sport, this.pitch.length);

    const nOut = this.teamSize - 1;
    const slotFxTmp: number[] = [];
    const slotFyTmp: number[] = [];
    for (let team = 0; team < 2; team++) {
      const dir = team === 0 ? 1 : -1;
      for (let idx = 0; idx < this.teamSize; idx++) {
        let fx = 0;
        let fy = 0;
        if (this.pitch.sport === 'soccer') {
          if (idx === 0) {
            fx = -0.45 * dir;
            fy = 0;
          } else {
            const lines = formationLineCounts(nOut);
            const depths = lines.length === 3 ? [-0.26, -0.06, 0.14] : lines.length === 2 ? [-0.22, 0.08] : [-0.18];
            let rem = idx - 1;
            for (let li = 0; li < lines.length; li++) {
              if (rem < lines[li]) {
                const k = lines[li];
                fx = (depths[li] ?? 0) * dir;
                fy = k > 1 ? ((rem / (k - 1)) - 0.5) * 0.7 : 0;
                break;
              }
              rem -= lines[li];
            }
          }
        } else if (this.pitch.sport === 'basketball') {
          const spotsX = [0.06, 0.14, 0.26, 0.2, 0.2];
          const spotsY = [-0.34, 0.34, 0, -0.24, 0.24];
          fx = (spotsX[idx] ?? 0.1) * dir;
          fy = spotsY[idx] ?? 0;
        } else if (this.pitch.sport === 'tennis') {
          fx = (idx === 0 ? -0.34 : -0.28) * dir;
          fy = (idx === 0 ? -0.24 : 0.24);
        } else {
          // Volleyball 6-slot base formation in own half.
          const row = idx < 3 ? 0 : 1;
          const col = idx % 3;
          fx = (row === 0 ? -0.16 : -0.33) * dir;
          fy = (col - 1) * 0.3;
        }
        slotFxTmp.push(fx);
        slotFyTmp.push(fy);
      }
    }

    this.slotFx = new Float64Array(slotFxTmp);
    this.slotFy = new Float64Array(slotFyTmp);

    for (let team = 0; team < 2; team++) {
      const dir = team === 0 ? 1 : -1;
      for (let idx = 0; idx < this.teamSize; idx++) {
        const pi = this.players.length;
        const isGk = this.pitch.sport === 'soccer' && idx === 0;
        if (isGk) this.gkIndex[team] = pi;
        let x = this.slotFx[pi] * this.pitch.length;
        let y = this.slotFy[pi] * this.pitch.width;
        if (this.pitch.sport === 'tennis') x = (team === 0 ? -0.36 : 0.36) * this.pitch.length * (idx === 0 ? 1 : 0.92);
        x = clamp(x, -this.halfL + this.margin, this.halfL - this.margin);
        y = clamp(y, -this.halfW + this.margin, this.halfW - this.margin);
        this.players.push({
          id: pi,
          team,
          index: idx,
          isGoalkeeper: isGk,
          isReferee: false,
          x,
          y,
          vx: 0,
          vy: 0,
          fx: dir,
          fy: 0,
          phase: pi * 1.7,
          speed: 0,
          skin: (pi * 3 + team) % SKIN_TONES_RGB.length,
        });
      }
    }

    if (this.pitch.sport === 'soccer') {
      this.players.push({
        id: this.players.length,
        team: -1,
        index: -1,
        isGoalkeeper: false,
        isReferee: true,
        x: 0,
        y: Math.min(this.halfW * 0.35, this.halfW - this.margin),
        vx: 0,
        vy: 0,
        fx: 1,
        fy: 0,
        phase: 2.1,
        speed: 0,
        skin: 2,
      });
    }

    // Kickoff / first-serve initialization per sport.
    this.kickTaker = this.playerIndexFor(0, Math.min(2, this.teamSize - 1));
    if (this.pitch.sport === 'soccer') {
      this.startKickoff(0, true);
    } else if (this.pitch.sport === 'basketball') {
      this.startInbound(0, true);
    } else if (this.pitch.sport === 'tennis') {
      this.startTennisServe(0);
    } else {
      this.startVolleyServe(0);
    }
  }

  private playerIndexFor(team: number, indexWithinTeam: number): number {
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.team === team && p.index === indexWithinTeam) return i;
    }
    return 0;
  }

  private startFlight(
    sx: number,
    sy: number,
    sz: number,
    tx: number,
    ty: number,
    tz: number,
    duration: number,
    arcH: number,
    kind: number,
    team: number,
    targetPlayer: number,
    onTarget: boolean,
    extra = 0,
  ): void {
    const f = this.flight;
    f.active = true;
    f.elapsed = 0;
    f.duration = Math.max(0.05, duration);
    f.sx = clamp(sx, -this.halfL + 0.1, this.halfL - 0.1);
    f.sy = clamp(sy, -this.halfW + 0.1, this.halfW - 0.1);
    f.sz = Math.max(BALL_RADIUS_M, sz);
    f.tx = clamp(tx, -this.halfL + 0.3, this.halfL - 0.3);
    f.ty = clamp(ty, -this.halfW + 0.3, this.halfW - 0.3);
    f.tz = Math.max(BALL_RADIUS_M, tz);
    f.arcH = Math.max(0, arcH);
    f.kind = kind;
    f.team = team;
    f.targetPlayer = targetPlayer;
    f.onTarget = onTarget;
    f.extra = extra;
    this.ball.x = f.sx;
    this.ball.y = f.sy;
    this.ball.z = f.sz;
    this.holder = -1;
  }

  /** Minimum arcH so z(t_net) >= minNetZ along lerp(sz,tz)+4*arcH*t*(1-t). */
  private arcForNetClearance(sx: number, sz: number, tx: number, tz: number, minNetZ: number, baseArc: number): number {
    if ((sx <= 0 && tx <= 0) || (sx >= 0 && tx >= 0)) return baseArc;
    const tNet = clamp((0 - sx) / (tx - sx), 0.01, 0.99);
    const linZ = sz + (tz - sz) * tNet;
    const need = (minNetZ - linZ) / (4 * tNet * (1 - tNet));
    return Math.max(baseArc, need);
  }

  private noteRallyHit(): void {
    this.rallyHits++;
    this.stats.hits++;
    if (this.rallyHits > this.longestRally) this.longestRally = this.rallyHits;
  }

  private scorePointFor(team: number, points: number): void {
    if (team === 0) this.score0 += points;
    else this.score1 += points;
    this.stats.goals++;
    this.stats.points += points;
    this.longestRally = Math.max(this.longestRally, this.rallyHits);
    this.rallyHits = 0;
  }

  private startKickoff(team: number, initial = false): void {
    this.flight.active = false;
    this.holder = -1;
    this.restartTeam = team;
    this.restartTimer = initial ? 0.7 : 1.2;
    this.pickupCooldown = this.restartTimer + 0.05;
    this.ball.x = 0;
    this.ball.y = 0;
    this.ball.z = BALL_RADIUS_M;
    this.ball.vx = 0;
    this.ball.vy = 0;
    this.ball.vz = 0;
    this.rallyHits = 0;
    this.kickTaker = this.playerIndexFor(team, Math.min(3, this.teamSize - 1));
    if (!initial) this.kickoffs++;
  }

  private startInbound(team: number, initial = false): void {
    this.flight.active = false;
    this.holder = -1;
    this.restartTeam = team;
    this.restartTimer = initial ? 0.5 : 0.85;
    this.pickupCooldown = this.restartTimer + 0.05;
    const ownGoalSign = team === 0 ? -1 : 1;
    this.inboundSpotX = ownGoalSign * (this.halfL - 1.6);
    this.inboundSpotY = clamp((this.rand() - 0.5) * this.halfW, -this.halfW + 1, this.halfW - 1);
    this.ball.x = this.inboundSpotX;
    this.ball.y = this.inboundSpotY;
    this.ball.z = 1.0;
    this.ball.vx = 0;
    this.ball.vy = 0;
    this.ball.vz = 0;
    this.kickTaker = this.playerIndexFor(team, 0);
    this.rallyHits = 0;
  }

  private startTennisServe(team: number): void {
    this.serverTeam = team;
    this.flight.active = false;
    this.holder = -1;
    this.restartTeam = team;
    this.restartTimer = 0.9;
    this.bounceTimer = 0;
    this.bounceReceiver = -1;
    this.pickupCooldown = 10;
    this.rallyHits = 0;
    const serverIdx = this.playerIndexFor(team, (this.score0 + this.score1) % 2);
    const sp = this.players[serverIdx];
    const sign = team === 0 ? -1 : 1;
    sp.x = clamp(sign * (this.halfL - 1.1), -this.halfL + this.margin, this.halfL - this.margin);
    sp.y = clamp((sp.index === 0 ? -0.2 : 0.2) * this.halfW, -this.halfW + this.margin, this.halfW - this.margin);
    this.ball.x = sp.x;
    this.ball.y = sp.y;
    this.ball.z = 1.7;
  }

  private startVolleyServe(team: number): void {
    this.serverTeam = team;
    this.flight.active = false;
    this.holder = -1;
    this.restartTeam = team;
    this.restartTimer = 0.9;
    this.pickupCooldown = 10;
    this.rallyHits = 0;
    const serverIdx = this.playerIndexFor(team, 5);
    const sp = this.players[serverIdx];
    const sign = team === 0 ? -1 : 1;
    sp.x = sign * (this.halfL - 0.9);
    sp.y = -this.halfW * 0.25;
    this.ball.x = sp.x;
    this.ball.y = sp.y;
    this.ball.z = 2.1;
  }

  step(dtRaw: number): void {
    const dt = clamp(dtRaw, 0, 0.1);
    if (dt <= 0) return;
    this.time += dt;
    if (this.pickupCooldown > 0) this.pickupCooldown -= dt;
    if (this.stealCooldown > 0) this.stealCooldown -= dt;
    if (this.actionTimer > 0) this.actionTimer -= dt;

    switch (this.pitch.sport) {
      case 'soccer':
      case 'futsal':
        this.stepSoccerLike(dt);
        break;
      case 'basketball':
        this.stepBasketball(dt);
        break;
      case 'tennis':
        this.stepTennis(dt);
        break;
      case 'volleyball':
        this.stepVolleyball(dt);
        break;
    }

    this.enforceBounds();
  }

  private enforceBounds(): void {
    const maxX = Math.max(0.05, this.halfL - this.margin);
    const maxY = Math.max(0.05, this.halfW - this.margin);
    const netLim = Math.min(this.netMargin, maxX * 0.6);
    const sport = this.pitch.sport;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      p.x = clamp(p.x, -maxX, maxX);
      p.y = clamp(p.y, -maxY, maxY);
      if (!p.isReferee && (sport === 'tennis' || sport === 'volleyball')) {
        if (p.team === 0 && p.x > -netLim) p.x = -netLim;
        if (p.team === 1 && p.x < netLim) p.x = netLim;
      }
    }
    const bx = Math.max(0.05, this.halfL - BALL_RADIUS_M);
    const by = Math.max(0.05, this.halfW - BALL_RADIUS_M);
    this.ball.x = clamp(this.ball.x, -bx, bx);
    this.ball.y = clamp(this.ball.y, -by, by);
    if (this.ball.z < BALL_RADIUS_M) this.ball.z = BALL_RADIUS_M;
  }

  private movePlayerToward(i: number, tx: number, ty: number, maxSpeed: number, arriveInSec = -1, dt: number): void {
    const p = this.players[i];
    const dx = tx - p.x;
    const dy = ty - p.y;
    const dist = Math.hypot(dx, dy);
    let speed = 0;
    if (dist > 0.02) {
      speed = arriveInSec > 0 ? Math.min(16, dist / Math.max(0.06, arriveInSec)) : Math.min(maxSpeed, dist * 4.5);
      const stepDist = Math.min(dist, speed * dt);
      p.vx = (dx / dist) * speed;
      p.vy = (dy / dist) * speed;
      p.x += (dx / dist) * stepDist;
      p.y += (dy / dist) * stepDist;
      const inv = 1 / dist;
      const dirX = dx * inv;
      const dirY = dy * inv;
      const blend = Math.min(1, 10 * dt);
      let nfx = p.fx + (dirX - p.fx) * blend;
      let nfy = p.fy + (dirY - p.fy) * blend;
      const nl = Math.hypot(nfx, nfy);
      if (nl > 1e-4) {
        p.fx = nfx / nl;
        p.fy = nfy / nl;
      }
    } else {
      p.vx = 0;
      p.vy = 0;
    }
    p.speed = dist > 0.02 ? Math.min(maxSpeed * 2.5, speed) : 0;
    p.phase += p.speed * dt * 3.4;
  }

  private faceTowards(i: number, wx: number, wy: number, dt: number): void {
    const p = this.players[i];
    const dx = wx - p.x;
    const dy = wy - p.y;
    const d = Math.hypot(dx, dy);
    if (d < 1e-4) return;
    const blend = Math.min(1, 8 * dt);
    const nfx = p.fx + ((dx / d) - p.fx) * blend;
    const nfy = p.fy + ((dy / d) - p.fy) * blend;
    const nl = Math.hypot(nfx, nfy);
    if (nl > 1e-4) {
      p.fx = nfx / nl;
      p.fy = nfy / nl;
    }
  }

  private holdBallAtPlayer(i: number, ahead: number, height: number): void {
    const p = this.players[i];
    this.ball.x = p.x + p.fx * ahead;
    this.ball.y = p.y + p.fy * ahead;
    this.ball.z = Math.max(BALL_RADIUS_M, height);
  }

  private updateFlightPosition(dt: number): boolean {
    const f = this.flight;
    if (!f.active) return false;
    f.elapsed += dt;
    const t = clamp(f.elapsed / f.duration, 0, 1);
    this.ball.x = f.sx + (f.tx - f.sx) * t;
    this.ball.y = f.sy + (f.ty - f.sy) * t;
    this.ball.z = (f.sz + (f.tz - f.sz) * t) + 4 * f.arcH * t * (1 - t);
    if (this.ball.z < BALL_RADIUS_M) this.ball.z = BALL_RADIUS_M;
    return f.elapsed >= f.duration;
  }

  private stepSoccerLike(dt: number): void {
    const f = this.flight;
    const L = this.pitch.length;
    const W = this.pitch.width;
    const margin = this.margin;

    if (this.restartTimer > 0) {
      this.restartTimer -= dt;
      for (let i = 0; i < this.players.length; i++) {
        const p = this.players[i];
        if (p.isReferee) {
          this.movePlayerToward(i, p.x * 0.5, p.y, 3, -1, dt);
          continue;
        }
        const dir = p.team === 0 ? 1 : -1;
        let tx = this.slotFx[i] * L * 0.85;
        let ty = this.slotFy[i] * W * 0.85;
        if (i === this.kickTaker) {
          tx = -dir * 0.95;
          ty = 0;
        } else if (p.team === this.restartTeam) {
          // Keep kicking team in own half for kickoff restart (except taker near centre).
          if (tx * dir > -1.6) tx = -dir * (1.6 + (p.index % 3) * 1.2);
        } else if (tx * dir > -2.5) {
          tx = -dir * 2.5;
        }
        this.movePlayerToward(i, clamp(tx, -this.halfL + margin, this.halfL - margin), clamp(ty, -this.halfW + margin, this.halfW - margin), 5.2, -1, dt);
      }
      this.ball.x = 0;
      this.ball.y = 0;
      this.ball.z = BALL_RADIUS_M;
      if (this.restartTimer <= 0) {
        this.holder = this.kickTaker;
        this.actionTimer = 0.3;
        this.pickupCooldown = 0.4;
      }
      return;
    }

    // Flight integration.
    if (f.active) {
      const done = this.updateFlightPosition(dt);
      if (done) {
        f.active = false;
        if (f.kind === KIND_PASS) {
          let recv = f.targetPlayer;
          if (recv < 0 || this.players[recv].team !== f.team) recv = this.nearestOutfieldPlayer(f.team, this.ball.x, this.ball.y);
          if (recv >= 0) {
            this.holder = recv;
            this.actionTimer = 0.65 + this.rand() * 1.05;
            this.holdBallAtPlayer(recv, 0.4, BALL_RADIUS_M);
            this.faceTowards(recv, f.team === 0 ? this.halfL : -this.halfL, 0, 1);
          }
          this.pickupCooldown = 0.25;
        } else if (f.kind === KIND_SHOT) {
          const defTeam = 1 - f.team;
          const gkIdx = this.gkIndex[defTeam];
          const gk = gkIdx >= 0 ? this.players[gkIdx] : null;
          if (f.onTarget && (!gk || Math.abs(gk.y - f.ty) > 1.3)) {
            this.scorePointFor(f.team, 1);
            this.startKickoff(defTeam, false);
            return;
          } else if (f.onTarget && gk) {
            this.stats.saves++;
            this.holder = gkIdx;
            this.actionTimer = 0.9;
            this.pickupCooldown = 0.4;
            this.holdBallAtPlayer(gkIdx, 0.35, 0.5);
          } else {
            // Wide shot rebounds back into play inside pitch.
            const sign = f.tx >= 0 ? 1 : -1;
            this.ball.x = clamp(f.tx - sign * 0.4, -this.halfL + 0.5, this.halfL - 0.5);
            this.ball.y = clamp(f.ty, -this.halfW + 0.5, this.halfW - 0.5);
            this.ball.z = BALL_RADIUS_M + 0.2;
            this.ball.vx = -sign * 4.2;
            this.ball.vy = -f.ty * 0.25;
            this.ball.vz = 1.2;
            this.pickupCooldown = 0.35;
          }
        }
      }
    }

    // Possession logic when no flight.
    if (!f.active && this.holder >= 0) {
      const hi = this.holder;
      const h = this.players[hi];
      const attackDir = h.team === 0 ? 1 : -1;
      this.holdBallAtPlayer(hi, 0.42, BALL_RADIUS_M + 0.06);

      // Opponent steal pressure.
      if (this.stealCooldown <= 0) {
        for (let j = 0; j < this.players.length; j++) {
          const o = this.players[j];
          if (o.team < 0 || o.team === h.team) continue;
          if (Math.hypot(o.x - h.x, o.y - h.y) < 0.72) {
            this.stealCooldown = 1.3;
            this.stats.steals++;
            if (this.rand() < 0.7) {
              this.holder = j;
              this.actionTimer = 0.8 + this.rand() * 1.0;
            } else {
              this.holder = -1;
              this.ball.vx = (this.rand() - 0.5) * 5;
              this.ball.vy = (this.rand() - 0.5) * 5;
              this.ball.vz = 0;
              this.pickupCooldown = 0.2;
            }
            break;
          }
        }
      }

      if (this.holder === hi && this.actionTimer <= 0) {
        const goalX = attackDir * this.halfL;
        const distGoal = Math.hypot(goalX - h.x, -h.y);
        const shootRange = Math.max(14, Math.min(38, L * 0.34));
        if (distGoal < shootRange || attackDir * h.x > this.halfL - 4 || (distGoal < L * 0.45 && this.rand() < 0.3)) {
          const onTarget = this.rand() < 0.72;
          let ty: number;
          if (onTarget) {
            ty = (this.rand() * 2 - 1) * this.goalHalfW * 0.92;
          } else {
            const off = this.goalHalfW + 0.5 + this.rand() * Math.max(0.3, this.halfW - this.goalHalfW - 1.6);
            ty = (this.rand() < 0.5 ? -1 : 1) * off;
          }
          ty = clamp(ty, -this.halfW + 0.6, this.halfW - 0.6);
          const tx = attackDir * (this.halfL - 0.4);
          const d = Math.hypot(tx - this.ball.x, ty - this.ball.y);
          const dur = clamp(d / 22, 0.25, 1.3);
          this.stats.shots++;
          this.noteRallyHit();
          this.startFlight(this.ball.x, this.ball.y, BALL_RADIUS_M + 0.05, tx, ty, BALL_RADIUS_M, dur, 0.55 + this.rand() * 1.1, KIND_SHOT, h.team, -1, onTarget);
          this.pickupCooldown = 0.5;
          this.actionTimer = 1.2;
        } else {
          // Reservoir-sample a teammate (prefer slightly forward options half the time).
          const preferForward = this.rand() < 0.55;
          let chosen = -1;
          let seen = 0;
          for (let j = 0; j < this.players.length; j++) {
            const m = this.players[j];
            if (m.team !== h.team || m.isReferee || j === hi) continue;
            if (preferForward && m.index !== 0 && (m.x - h.x) * attackDir < -4) continue;
            seen++;
            if (this.rand() < 1 / seen) chosen = j;
          }
          if (chosen < 0) {
            for (let j = 0; j < this.players.length; j++) {
              if (this.players[j].team === h.team && j !== hi) { chosen = j; break; }
            }
          }
          if (chosen >= 0) {
            const m = this.players[chosen];
            const tx = clamp(m.x + attackDir * 2.2, -this.halfL + 1.2, this.halfL - 1.2);
            const ty = clamp(m.y + (this.rand() - 0.5) * 2, -this.halfW + 1.2, this.halfW - 1.2);
            const d = Math.hypot(tx - this.ball.x, ty - this.ball.y);
            const dur = clamp(d / 15, 0.35, 2.0);
            this.stats.passes++;
            this.startFlight(this.ball.x, this.ball.y, BALL_RADIUS_M, tx, ty, BALL_RADIUS_M, dur, 0.12, KIND_PASS, h.team, chosen, true);
            this.pickupCooldown = 0.45;
            this.actionTimer = 1.4;
          } else {
            this.actionTimer = 0.8;
          }
        }
      }
    } else if (!f.active && this.holder < 0) {
      // Loose ball physics with bounce + damping, strictly inside pitch.
      const b = this.ball;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      b.vz -= 9.81 * dt;
      if (b.z <= BALL_RADIUS_M) {
        b.z = BALL_RADIUS_M;
        b.vz = b.vz < -0.8 ? -b.vz * 0.45 : 0;
        const damp = Math.max(0, 1 - 1.6 * dt);
        b.vx *= damp;
        b.vy *= damp;
      }
      const limX = this.halfL - BALL_RADIUS_M;
      const limY = this.halfW - BALL_RADIUS_M;
      if (b.x > limX) { b.x = limX; b.vx = -Math.abs(b.vx) * 0.5; }
      if (b.x < -limX) { b.x = -limX; b.vx = Math.abs(b.vx) * 0.5; }
      if (b.y > limY) { b.y = limY; b.vy = -Math.abs(b.vy) * 0.5; }
      if (b.y < -limY) { b.y = -limY; b.vy = Math.abs(b.vy) * 0.5; }

      if (this.pickupCooldown <= 0) {
        for (let j = 0; j < this.players.length; j++) {
          const p = this.players[j];
          if (p.isReferee) continue;
          if (Math.hypot(p.x - b.x, p.y - b.y) < 0.95 && b.z < 1.7) {
            this.holder = j;
            this.actionTimer = 0.8 + this.rand() * 0.9;
            b.vx = 0; b.vy = 0; b.vz = 0;
            this.holdBallAtPlayer(j, 0.42, BALL_RADIUS_M);
            break;
          }
        }
      }
    }

    // Targets / formation that follows the ball.
    const bx = f.active ? f.tx : this.ball.x;
    const by = f.active ? f.ty : this.ball.y;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.isReferee) {
        const dir = this.holder >= 0 ? (this.players[this.holder].team === 0 ? 1 : -1) : 1;
        const tx = clamp(this.ball.x * 0.85 - dir * 5.5, -this.halfL + 2, this.halfL - 2);
        const ty = clamp(this.ball.y * 0.8 + 4.5, -this.halfW + 1.5, this.halfW - 1.5);
        this.movePlayerToward(i, tx, ty, 4.6, -1, dt);
        if (p.speed < 0.4) this.faceTowards(i, this.ball.x, this.ball.y, dt);
        continue;
      }
      const dir = p.team === 0 ? 1 : -1;
      if (p.isGoalkeeper) {
        let gx = -dir * (this.halfL - Math.min(2.4, this.halfL * 0.08));
        let gy = clamp(by * 0.25, -this.goalHalfW, this.goalHalfW);
        if (f.active && f.kind === KIND_SHOT && f.team !== p.team && Math.sign(f.tx) === -dir) {
          gy = clamp(f.ty, -this.goalHalfW, this.goalHalfW);
          gx += dir * 1.1;
        }
        this.movePlayerToward(i, gx, gy, 4.2, -1, dt);
        this.faceTowards(i, this.ball.x, this.ball.y, dt);
        continue;
      }

      // Designated pass receiver sprints to meet pass.
      if (f.active && f.targetPlayer === i) {
        const rem = Math.max(0.06, f.duration - f.elapsed);
        this.movePlayerToward(i, f.tx, f.ty, 9, rem, dt);
        continue;
      }

      // Closest chasers for loose balls / pressing holders.
      const chaserA = this.nearestOutfieldPlayer(0, this.ball.x, this.ball.y);
      const chaserB = this.nearestOutfieldPlayer(1, this.ball.x, this.ball.y);
      if ((!f.active || f.kind !== KIND_PASS) && (i === chaserA || i === chaserB)) {
        const dTargetX = f.active ? f.tx : this.ball.x;
        const dTargetY = f.active ? f.ty : this.ball.y;
        this.movePlayerToward(i, dTargetX, dTargetY, 5.6, -1, dt);
        continue;
      }

      if (i === this.holder) {
        const goalX = dir * (this.halfL - 3.5);
        const weaveY = clamp(p.y * 0.85 + Math.sin(this.time * 1.6 + i) * 4.5, -this.halfW + 1.5, this.halfW - 1.5);
        this.movePlayerToward(i, goalX, weaveY, 4.3, -1, dt);
        continue;
      }

      // Formation slot follows ball along length and width; pressing defence shifts toward ball.
      const shiftX = bx * 0.32;
      const shiftY = by * 0.2;
      let tx = this.slotFx[i] * L + shiftX;
      let ty = this.slotFy[i] * W + shiftY;
      if (this.holder >= 0 && this.players[this.holder].team !== p.team) {
        tx = tx * 0.82 + this.players[this.holder].x * 0.18;
        ty = ty * 0.85 + this.players[this.holder].y * 0.15;
      } else if (this.holder === -1) {
        tx = tx * 0.85 + bx * 0.15;
      }
      tx = clamp(tx, -this.halfL + 1.5, this.halfL - 1.5);
      ty = clamp(ty, -this.halfW + 1.2, this.halfW - 1.2);
      this.movePlayerToward(i, tx, ty, 4.3, -1, dt);
      if (p.speed < 0.5) this.faceTowards(i, this.ball.x, this.ball.y, dt);
    }
  }

  private nearestOutfieldPlayer(team: number, x: number, y: number): number {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.team !== team || p.isGoalkeeper || p.isReferee) continue;
      const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  private stepBasketball(dt: number): void {
    const f = this.flight;
    const L = this.pitch.length;
    const W = this.pitch.width;
    const margin = this.margin;
    const rimInset = Math.min(1.8, this.halfL * 0.12);
    const rimH = 3.05;

    if (this.restartTimer > 0) {
      this.restartTimer -= dt;
      for (let i = 0; i < this.players.length; i++) {
        let tx = this.slotFx[i] * L;
        let ty = this.slotFy[i] * W;
        if (i === this.kickTaker) {
          tx = this.inboundSpotX;
          ty = this.inboundSpotY;
        }
        this.movePlayerToward(i, clamp(tx, -this.halfL + margin, this.halfL - margin), clamp(ty, -this.halfW + margin, this.halfW - margin), 5, -1, dt);
      }
      if (this.restartTimer > 0.2) {
        this.ball.x = this.inboundSpotX;
        this.ball.y = this.inboundSpotY;
        this.ball.z = 1.05;
      } else {
        this.holdBallAtPlayer(this.kickTaker, 0.35, BALL_RADIUS_M + 0.4);
      }
      if (this.restartTimer <= 0) {
        this.holder = this.kickTaker;
        this.actionTimer = 1.4 + this.rand() * 1.2;
        this.pickupCooldown = 0.3;
      }
      return;
    }

    if (f.active) {
      // Rebounders converge near target rim.
      const done = this.updateFlightPosition(dt);
      if (done) {
        f.active = false;
        if (f.kind === KIND_SHOT) {
          const rimX = f.tx;
          if (f.onTarget) {
            this.scorePointFor(f.team, f.extra);
            this.startInbound(1 - f.team, false);
            return;
          }
          // Miss: bounce off rim into court for rebounds.
          const inward = rimX > 0 ? -1 : 1;
          this.ball.x = clamp(rimX + inward * 0.6, -this.halfL + 0.5, this.halfL - 0.5);
          this.ball.y = clamp((this.rand() - 0.5) * 1.8, -this.halfW + 0.5, this.halfW - 0.5);
          this.ball.z = rimH - 0.15;
          this.ball.vx = inward * (2.2 + this.rand() * 2.5);
          this.ball.vy = (this.rand() - 0.5) * 4.5;
          this.ball.vz = 1.8 + this.rand() * 1.5;
          this.pickupCooldown = 0.3;
        }
      }
    }

    if (!f.active && this.holder >= 0) {
      const hi = this.holder;
      const h = this.players[hi];
      const attackDir = h.team === 0 ? 1 : -1;
      const rimX = attackDir * (this.halfL - rimInset);
      const bounceZ = BALL_RADIUS_M + Math.abs(Math.sin(this.time * 8.2)) * 0.82;
      this.holdBallAtPlayer(hi, 0.32, bounceZ);

      // Steal check.
      if (this.stealCooldown <= 0) {
        for (let j = 0; j < this.players.length; j++) {
          const o = this.players[j];
          if (o.team < 0 || o.team === h.team) continue;
          if (Math.hypot(o.x - h.x, o.y - h.y) < 0.62 && this.rand() < 0.4) {
            this.stealCooldown = 1.4;
            this.stats.steals++;
            this.holder = j;
            this.actionTimer = 1.1 + this.rand() * 1.4;
            break;
          }
        }
      }

      if (this.holder === hi && (this.actionTimer <= 0 || (rimX - h.x) * attackDir < 3.5)) {
        const distRim = Math.hypot(rimX - this.ball.x, -this.ball.y);
        const make = this.rand() < (distRim < L * 0.2 ? 0.58 : 0.4);
        const pts = distRim > L * 0.3 ? 3 : 2;
        const tx = make ? rimX : rimX + (this.rand() - 0.5) * 0.7;
        const ty = make ? 0 : (this.rand() < 0.5 ? -1 : 1) * (0.45 + this.rand() * 0.4);
        const dur = clamp(distRim / 8.2, 0.75, 1.75);
        const arcH = 1.5 + this.rand() * 1.1;
        this.stats.shots++;
        this.startFlight(this.ball.x, this.ball.y, Math.max(1.9, this.ball.z), tx, ty, rimH, dur, arcH, KIND_SHOT, h.team, -1, make, make ? pts : 0);
        this.pickupCooldown = 0.45;
        this.actionTimer = 2;
      }
    } else if (!f.active && this.holder < 0) {
      // Loose rebound physics.
      const b = this.ball;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      b.vz -= 9.81 * dt;
      if (b.z <= BALL_RADIUS_M) {
        b.z = BALL_RADIUS_M;
        b.vz = b.vz < -0.8 ? -b.vz * 0.5 : 0;
        const damp = Math.max(0, 1 - 1.3 * dt);
        b.vx *= damp;
        b.vy *= damp;
      }
      const limX = this.halfL - BALL_RADIUS_M;
      const limY = this.halfW - BALL_RADIUS_M;
      if (b.x > limX) { b.x = limX; b.vx = -Math.abs(b.vx) * 0.6; }
      if (b.x < -limX) { b.x = -limX; b.vx = Math.abs(b.vx) * 0.6; }
      if (b.y > limY) { b.y = limY; b.vy = -Math.abs(b.vy) * 0.6; }
      if (b.y < -limY) { b.y = -limY; b.vy = Math.abs(b.vy) * 0.6; }

      if (this.pickupCooldown <= 0) {
        for (let j = 0; j < this.players.length; j++) {
          const p = this.players[j];
          if (Math.hypot(p.x - b.x, p.y - b.y) < 1.05 && b.z < 2.4) {
            this.holder = j;
            this.actionTimer = 1.2 + this.rand() * 1.6;
            b.vx = 0; b.vy = 0; b.vz = 0;
            break;
          }
        }
      }
    }

    // Player positioning (5 per side).
    const ballRefX = f.active ? f.tx : this.ball.x;
    const ballRefY = f.active ? f.ty : this.ball.y;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      const dir = p.team === 0 ? 1 : -1;
      if (i === this.holder) {
        const rimX = dir * (this.halfL - rimInset);
        const weaveY = clamp(Math.sin(this.time * 1.4 + i) * this.halfW * 0.38, -this.halfW + margin, this.halfW - margin);
        this.movePlayerToward(i, rimX - dir * Math.min(6.5, L * 0.2), weaveY, 4.4, -1, dt);
        continue;
      }
      if (f.active && f.kind === KIND_SHOT && Math.abs(p.y - f.ty) < 8) {
        // Crash boards / rebound near rim on shot.
        const rx = f.tx + (f.tx > 0 ? -1 : 1) * (1.5 + (p.index % 3) * 1.1);
        const ry = clamp(((p.index % 3) - 1) * 1.6 + ballRefY * 0.15, -this.halfW + margin, this.halfW - margin);
        this.movePlayerToward(i, clamp(rx, -this.halfL + margin, this.halfL - margin), ry, 4.6, -1, dt);
        continue;
      }
      if (!f.active && this.holder < 0) {
        // Loose ball chase for two closest players per team (simple nearest check).
        const other1 = this.nearestPlayerOnTeam(p.team, this.ball.x, this.ball.y, i);
        if (other1 < 0 || Math.hypot(this.players[other1].x - this.ball.x, this.players[other1].y - this.ball.y) >= Math.hypot(p.x - this.ball.x, p.y - this.ball.y) || p.index < 2) {
          if (p.index < 2) {
            this.movePlayerToward(i, this.ball.x, this.ball.y, 5.2, -1, dt);
            continue;
          }
        }
      }

      const offenseTeam = this.holder >= 0 ? this.players[this.holder].team : (ballRefX * dir > 0 ? p.team : 1 - p.team);
      if (p.team === offenseTeam) {
        const tx = this.slotFx[i] * L + ballRefX * 0.22;
        const ty = this.slotFy[i] * W + ballRefY * 0.18;
        this.movePlayerToward(i, clamp(tx, -this.halfL + margin, this.halfL - margin), clamp(ty, -this.halfW + margin, this.halfW - margin), 4.1, -1, dt);
      } else {
        // Goalside defence between assigned man (mirror index on other team) and own basket.
        const manIdx = this.playerIndexFor(1 - p.team, p.index);
        const man = this.players[manIdx];
        const ownBasketX = -dir * (this.halfL - rimInset);
        let tx = man.x + (ownBasketX - man.x) * 0.2;
        let ty = man.y + (0 - man.y) * 0.2;
        if (this.holder >= 0 && Math.hypot(this.players[this.holder].x - man.x, this.players[this.holder].y - man.y) < 3) {
          tx = this.players[this.holder].x - dir * 1.2;
          ty = this.players[this.holder].y;
        }
        this.movePlayerToward(i, clamp(tx, -this.halfL + margin, this.halfL - margin), clamp(ty, -this.halfW + margin, this.halfW - margin), 4.3, -1, dt);
      }
      if (p.speed < 0.4) this.faceTowards(i, this.ball.x, this.ball.y, dt);
    }
  }

  private nearestPlayerOnTeam(team: number, x: number, y: number, exclude: number): number {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.players.length; i++) {
      if (i === exclude) continue;
      const p = this.players[i];
      if (p.team !== team) continue;
      const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  private hitTennis(fromX: number, fromY: number, fromZ: number, hitterTeam: number): void {
    const oppTeam = 1 - hitterTeam;
    const oppSign = oppTeam === 0 ? -1 : 1;
    const winner = this.rallyHits >= 2 && this.rand() < 0.11;
    const tx = winner
      ? oppSign * (this.halfL - 1.0)
      : oppSign * (this.halfL * (0.22 + this.rand() * 0.22));
    const ty = winner
      ? (this.rand() < 0.5 ? -1 : 1) * (this.halfW - 0.8)
      : (this.rand() * 2 - 1) * (this.halfW * 0.72);
    const recvIndex = ty < 0 ? 0 : 1;
    const targetPlayer = this.playerIndexFor(oppTeam, recvIndex);
    const dist = Math.hypot(tx - fromX, ty - fromY);
    const dur = winner ? clamp(dist / 17, 0.45, 0.9) : clamp(dist / 13, 0.65, 1.5);
    const netH = Math.min(0.92, this.halfW * 0.15);
    const arcH = this.arcForNetClearance(fromX, fromZ, tx, BALL_RADIUS_M, netH + 0.45, 1.1 + this.rand() * 0.5);
    this.stats.shots += this.rallyHits < 2 ? 0 : 1;
    this.noteRallyHit();
    this.startFlight(fromX, fromY, fromZ, tx, ty, BALL_RADIUS_M, dur, arcH, winner ? KIND_WINNER : KIND_RACKET, hitterTeam, targetPlayer, true);
  }

  private stepTennis(dt: number): void {
    const f = this.flight;

    if (this.restartTimer > 0) {
      this.restartTimer -= dt;
      for (let i = 0; i < this.players.length; i++) {
        const p = this.players[i];
        const baseX = (p.team === 0 ? -0.38 : 0.38) * this.pitch.length;
        const tx = i === this.playerIndexFor(this.serverTeam, (this.score0 + this.score1) % 2) ? p.x : baseX;
        const ty = this.slotFy[i] * this.pitch.width * 0.75;
        this.movePlayerToward(i, tx, ty, 5, -1, dt);
      }
      const srv = this.playerIndexFor(this.serverTeam, (this.score0 + this.score1) % 2);
      this.ball.x = this.players[srv].x;
      this.ball.y = this.players[srv].y;
      this.ball.z = 1.7;
      if (this.restartTimer <= 0) {
        const sp = this.players[srv];
        this.hitTennis(sp.x, sp.y, 1.8, sp.team);
      }
      return;
    }

    if (f.active) {
      const done = this.updateFlightPosition(dt);
      if (done) {
        f.active = false;
        if (f.kind === KIND_WINNER) {
          // Winner lands in for point (or long just past line? Keep in court: winner always scores rally point).
          this.scorePointFor(f.team, 1);
          this.startTennisServe(1 - f.team);
          return;
        }
        // Bounce once on receiver's side; receiver runs to hit after short bounce window.
        this.bounceTimer = 0.5;
        this.bounceReceiver = f.targetPlayer >= 0 ? f.targetPlayer : this.nearestPlayerOnTeam(1 - f.team, this.ball.x, this.ball.y, -1);
        this.ball.z = BALL_RADIUS_M;
        const dirOut = this.ball.x >= 0 ? 1 : -1;
        this.ball.vx = dirOut * 1.3;
        this.ball.vy = (this.rand() - 0.5) * 1.4;
        this.ball.vz = 2.4;
      }
    }

    if (!f.active && this.bounceTimer > 0) {
      this.bounceTimer -= dt;
      const b = this.ball;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      b.vz -= 9.81 * dt;
      if (b.z < BALL_RADIUS_M) {
        b.z = BALL_RADIUS_M;
        b.vz = Math.abs(b.vz) * 0.4;
        b.vx *= 0.8;
        b.vy *= 0.8;
      }
      const r = this.bounceReceiver;
      if (r >= 0) {
        const p = this.players[r];
        const sideMin = p.team === 0 ? -this.halfL + this.margin : this.netMargin + 0.2;
        const sideMax = p.team === 0 ? -this.netMargin - 0.2 : this.halfL - this.margin;
        const tx = clamp(this.ball.x, sideMin, sideMax);
        const ty = clamp(this.ball.y, -this.halfW + this.margin, this.halfW - this.margin);
        this.movePlayerToward(r, tx, ty, 8, Math.max(0.06, this.bounceTimer), dt);
      }
      if (this.bounceTimer <= 0 && r >= 0) {
        const rp = this.players[r];
        const hitX = clamp(rp.x, rp.team === 0 ? -this.halfL + 0.6 : 0.5, rp.team === 0 ? -0.5 : this.halfL - 0.6);
        const hitY = clamp(this.ball.y, -this.halfW + 0.6, this.halfW - 0.6);
        this.hitTennis(hitX, hitY, 1.0, rp.team);
      }
    }

    // Positioning (formation follows ball, players stay on own side).
    const ballY = f.active ? f.ty : this.ball.y;
    for (let i = 0; i < this.players.length; i++) {
      if (i === this.bounceReceiver && this.bounceTimer > 0) continue;
      const p = this.players[i];
      if (f.active && f.targetPlayer === i) {
        const rem = Math.max(0.06, f.duration - f.elapsed);
        const sideMin = p.team === 0 ? -this.halfL + this.margin : this.netMargin + 0.2;
        const sideMax = p.team === 0 ? -this.netMargin - 0.2 : this.halfL - this.margin;
        this.movePlayerToward(i, clamp(f.tx, sideMin, sideMax), clamp(f.ty, -this.halfW + this.margin, this.halfW - this.margin), 11, rem, dt);
        continue;
      }
      const dir = p.team === 0 ? 1 : -1;
      const depth = f.active && f.team === p.team ? 0.36 : 0.4;
      const tx = dir * -depth * this.pitch.length + (f.active && f.team === p.team ? dir * 0.06 * this.pitch.length : 0);
      const baseY = (p.index === 0 ? -0.23 : 0.23) * this.pitch.width;
      const ty = baseY + (ballY - baseY) * 0.35;
      const sideMin = p.team === 0 ? -this.halfL + this.margin : this.netMargin + 0.3;
      const sideMax = p.team === 0 ? -this.netMargin - 0.3 : this.halfL - this.margin;
      this.movePlayerToward(i, clamp(tx, sideMin, sideMax), clamp(ty, -this.halfW + this.margin, this.halfW - this.margin), 4.6, -1, dt);
      if (p.speed < 0.4) this.faceTowards(i, this.ball.x, this.ball.y, dt);
    }
  }

  private stepVolleyball(dt: number): void {
    const f = this.flight;
    const L = this.pitch.length;
    const W = this.pitch.width;
    const margin = this.margin;
    const netH = 2.43;

    if (this.restartTimer > 0) {
      this.restartTimer -= dt;
      for (let i = 0; i < this.players.length; i++) {
        this.moveToVolleySlot(i, 5.2, dt);
      }
      const srv = this.playerIndexFor(this.serverTeam, 5);
      this.ball.x = this.players[srv].x;
      this.ball.y = this.players[srv].y;
      this.ball.z = 2.1;
      if (this.restartTimer <= 0) {
        const sp = this.players[srv];
        const oppTeam = 1 - sp.team;
        const tx = (oppTeam === 0 ? -1 : 1) * L * 0.31;
        const ty = (this.rand() - 0.5) * W * 0.4;
        const recv = this.playerIndexFor(oppTeam, Math.abs(ty) > W * 0.08 ? (ty < 0 ? 3 : 5) : 4);
        const dur = 1.35;
        const arcH = this.arcForNetClearance(sp.x, 2.1, tx, 2.1, netH + 0.7, 2.6);
        this.noteRallyHit();
        this.startFlight(sp.x, sp.y, 2.1, tx, ty, 2.0, dur, arcH, KIND_RACKET, sp.team, recv, true);
      }
      return;
    }

    if (f.active) {
      const done = this.updateFlightPosition(dt);
      if (done) {
        const kind = f.kind;
        const team = f.team;
        const targetPlayer = f.targetPlayer;
        const sx = this.ball.x;
        const sy = this.ball.y;
        f.active = false;

        if (kind === KIND_RACKET && targetPlayer >= 0) {
          // Serve received -> bump to setter (index 1) of receiving team.
          const recvTeam = this.players[targetPlayer].team;
          const setter = this.playerIndexFor(recvTeam, 1);
          const sideSign = recvTeam === 0 ? -1 : 1;
          const tx = sideSign * L * 0.17;
          const ty = clamp(sy * 0.3, -W * 0.2, W * 0.2);
          this.stats.passes++;
          this.noteRallyHit();
          this.startFlight(sx, sy, this.ball.z, tx, ty, 2.1, 1.0, 1.5, KIND_BUMP, recvTeam, setter, true);
        } else if (kind === KIND_BUMP && targetPlayer >= 0) {
          // Setter sets high for a front-row spiker (alternating left/right by rallyHits).
          const spikerIndex = this.rallyHits % 2 === 0 ? 0 : 2;
          const spiker = this.playerIndexFor(team, spikerIndex);
          const sideSign = team === 0 ? -1 : 1;
          const spBaseY = this.slotFy[spiker] * W * 0.7;
          const tx = sideSign * L * 0.12;
          const ty = spBaseY;
          this.stats.passes++;
          this.noteRallyHit();
          this.startFlight(sx, sy, this.ball.z, tx, ty, 2.7, 0.95, 1.8, KIND_SET, team, spiker, true);
        } else if (kind === KIND_SET && targetPlayer >= 0) {
          // Spiker spikes over net into opponent court; 22% clean winners (and forced winner if rally too long).
          const oppTeam = 1 - team;
          const oppSign = oppTeam === 0 ? -1 : 1;
          const winner = this.rallyHits >= 30 || this.rand() < 0.22;
          const tx = oppSign * L * (0.2 + this.rand() * 0.22);
          const ty = (this.rand() * 2 - 1) * W * 0.34;
          const recv = this.nearestPlayerOnTeam(oppTeam, tx, ty, -1);
          const sz = Math.max(this.ball.z, 2.4);
          const dur = 0.88;
          const arcH = this.arcForNetClearance(sx, sz, tx, 0.35, netH + 0.45, 1.0);
          this.stats.shots++;
          this.noteRallyHit();
          this.startFlight(sx, sy, sz, tx, ty, 0.35, dur, arcH, KIND_SPIKE, team, recv, !winner);
        } else if (kind === KIND_SPIKE && targetPlayer >= 0) {
          if (!f.onTarget) {
            this.scorePointFor(team, 1);
            this.startVolleyServe(team);
          } else {
            // Successful dig -> bump straight to team's setter (kind BUMP continues to set -> spike).
            const digTeam = this.players[targetPlayer].team;
            const useSetter = this.playerIndexFor(digTeam, 1);
            const sideSign = digTeam === 0 ? -1 : 1;
            this.stats.passes++;
            this.noteRallyHit();
            this.startFlight(sx, sy, this.ball.z, sideSign * L * 0.17, this.players[useSetter].y * 0.5, 2.1, 1.0, 1.5, KIND_BUMP, digTeam, useSetter, true);
          }
        }
        return;
      }
    }

    // Positioning: formation follows ball + designated receiver arrives in time.
    const bx = this.ball.x;
    for (let i = 0; i < this.players.length; i++) {
      if (f.active && f.targetPlayer === i) {
        const p = this.players[i];
        const rem = Math.max(0.06, f.duration - f.elapsed);
        const tx = clamp(f.tx, p.team === 0 ? -this.halfL + margin : this.netMargin + 0.3, p.team === 0 ? -this.netMargin - 0.3 : this.halfL - margin);
        const ty = clamp(f.ty, -this.halfW + margin, this.halfW - margin);
        this.movePlayerToward(i, tx, ty, 11, rem, dt);
        this.faceTowards(i, f.team === p.team ? -Math.sign(p.x || 1) * this.halfL : this.ball.x * 1.5, this.ball.y, dt);
        continue;
      }
      this.moveToVolleySlot(i, 3.9, dt, bx);
      const p = this.players[i];
      if (p.speed < 0.5) this.faceTowards(i, this.ball.x, this.ball.y, dt);
    }
  }

  private moveToVolleySlot(i: number, speed: number, dt: number, ballX = 0): void {
    const p = this.players[i];
    const L = this.pitch.length;
    const W = this.pitch.width;
    const dir = p.team === 0 ? -1 : 1; // own-half direction sign
    const baseX = (p.index < 3 ? 0.17 : 0.33) * L * dir;
    const baseY = ((p.index % 3) - 1) * 0.29 * W;
    const tx = baseX + ballX * 0.1;
    const ty = baseY + this.ball.y * 0.12;
    const margin = this.margin;
    const sideMin = p.team === 0 ? -this.halfL + margin : this.netMargin + 0.3;
    const sideMax = p.team === 0 ? -this.netMargin - 0.3 : this.halfL - margin;
    this.movePlayerToward(i, clamp(tx, sideMin, sideMax), clamp(ty, -this.halfW + margin, this.halfW - margin), speed, -1, dt);
  }

  /** Player facing angle in compass radians for placement (local -> east/north handled by layer). */
  localFacingCompassRad(p: SimPlayer): number {
    const theta = this.pitch.heading * DEG2RAD;
    const ux = Math.sin(theta);
    const uy = Math.cos(theta);
    const vx = Math.cos(theta);
    const vy = -Math.sin(theta);
    const dirE = p.fx * ux + p.fy * vx;
    const dirN = p.fx * uy + p.fy * vy;
    return Math.atan2(dirE, dirN);
  }

  /** Convert pitch-local meters to east/north meters relative to provided pitch centre east/north. */
  localToCenteredEastNorth(x: number, y: number, centerEast: number, centerNorth: number, out: { east: number; north: number }): void {
    const theta = this.pitch.heading * DEG2RAD;
    const ux = Math.sin(theta);
    const uy = Math.cos(theta);
    const vx = Math.cos(theta);
    const vy = -Math.sin(theta);
    out.east = centerEast + x * ux + y * vx;
    out.north = centerNorth + x * uy + y * vy;
  }
}

export { RAD2DEG };
