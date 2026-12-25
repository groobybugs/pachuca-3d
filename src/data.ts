import type { BBox, CityInfo, DemSpec, HeightSource, Landmark, LegendColors, Result } from './types';

export const PILOT_BBOX: BBox = [-98.795, 20.05, -98.71, 20.155];
export const PILOT_CENTER: [number, number] = [-98.7525, 20.1025];
export const INITIAL_ZOOM = 17.6;
export const INITIAL_PITCH = 55;

export const HEIGHT_COLORS: LegendColors = {
  measured: '#bf6748',
  floors: '#ecd7b4',
  inegi: '#dc9a63',
  google: '#86a3b3',
  estimated: '#b7bfa6',
  unknown: '#dccbb0',
};

export const HEIGHT_LABELS: Record<HeightSource | 'unknown', string> = {
  measured: 'Altura medida',
  floors: 'Según pisos',
  inegi: 'Medida en imágenes de INEGI (2017)',
  google: 'Medida por satélite, Google (2023)',
  estimated: 'Sin dato, dibujado a 3 m',
  unknown: 'Sin clasificar',
};

export const toHeightSource = (v: unknown): HeightSource | 'unknown' =>
  typeof v === 'string' && v in HEIGHT_LABELS ? (v as HeightSource) : 'unknown';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function isValidBBox(v: unknown): v is BBox {
  if (!Array.isArray(v) || v.length !== 4 || !v.every(isFiniteNum)) return false;
  const [w, s, e, n] = v as number[];
  return w >= -180 && e <= 180 && s >= -85 && n <= 85 && w < e && s < n;
}

export function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function resolveLocalUrl(relPath: string, baseHref?: string): string {
  const clean = relPath.replace(/^\/+/, '');
  const base = baseHref ?? document.baseURI;
  const dir = new URL('./', base);
  return new URL(clean, dir).href;
}

const jsonCache = new Map<string, Promise<unknown>>();

/** Lee un JSON local una sola vez aunque lo pidan varias capas; si falla, la siguiente llamada reintenta. */
export function sharedJson(relPath: string): Promise<unknown> {
  let pending = jsonCache.get(relPath);
  if (!pending) {
    pending = fetch(relPath).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status} al leer ${relPath}`);
      return res.json() as Promise<unknown>;
    });
    jsonCache.set(relPath, pending);
    pending.catch(() => jsonCache.delete(relPath));
  }
  return pending;
}

export function parseDem(v: unknown): Result<DemSpec | null> {
  if (v === null) return { ok: true, value: null };
  if (!isRecord(v) || !isFiniteNum(v.minzoom) || !isFiniteNum(v.maxzoom)) {
    return { ok: false, reason: 'Campo dem debe ser null u objeto {minzoom, maxzoom}' };
  }
  const minzoom = v.minzoom;
  const maxzoom = v.maxzoom;
  if (!Number.isInteger(minzoom) || !Number.isInteger(maxzoom) || minzoom < 0 || maxzoom > 24 || minzoom > maxzoom) {
    return { ok: false, reason: 'Rangos de zoom de relieve inválidos' };
  }
  return { ok: true, value: { minzoom, maxzoom } };
}

export function parseCityInfo(raw: unknown): Result<CityInfo> {
  if (!isRecord(raw)) return { ok: false, reason: 'info.json no es un objeto JSON válido' };
  if (!isValidBBox(raw.bbox)) return { ok: false, reason: 'info.json tiene bbox inválido' };
  const c = raw.counts;
  if (!isRecord(c) || !isFiniteNum(c.buildings) || !isFiniteNum(c.roads) || !isFiniteNum(c.parks) ||
      c.buildings < 0 || c.roads < 0 || c.parks < 0) {
    return { ok: false, reason: 'info.json tiene counts inválidos o incompletos' };
  }
  if (!Array.isArray(raw.sources)) return { ok: false, reason: 'info.json no incluye arreglo sources' };
  const sources = raw.sources
    .filter((s): s is { name: string; url: string } => isRecord(s) && nonEmptyString(s.name) && nonEmptyString(s.url))
    .map((s) => ({ name: s.name.trim(), url: s.url.trim() }));
  const dem = parseDem(raw.dem);
  if (!dem.ok) return { ok: false, reason: dem.reason };
  if (typeof raw.attribution !== 'string') return { ok: false, reason: 'info.json sin attribution en texto' };
  return {
    ok: true,
    value: {
      bbox: [...raw.bbox] as BBox,
      counts: { buildings: c.buildings, roads: c.roads, parks: c.parks },
      estimatedHeights: isFiniteNum(raw.estimated_heights) ? raw.estimated_heights : null,
      sources,
      dem: dem.value,
      attribution: raw.attribution,
    },
  };
}

export function parseLandmarks(raw: unknown): Result<{ items: Landmark[]; dropped: number }> {
  if (!Array.isArray(raw)) return { ok: false, reason: 'landmarks/index.json debe ser un arreglo JSON' };
  const items: Landmark[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || !nonEmptyString(entry.id) || !nonEmptyString(entry.name) || typeof entry.model !== 'boolean') {
      dropped++;
      continue;
    }
    const id = entry.id.trim();
    const center = entry.center;
    if (seen.has(id) || !Array.isArray(center) || center.length < 2 || !isFiniteNum(center[0]) || !isFiniteNum(center[1])) {
      dropped++;
      continue;
    }
    const lon = center[0];
    const lat = center[1];
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
      dropped++;
      continue;
    }
    const rawHeading = entry.heading_deg;
    if (rawHeading !== undefined && (!isFiniteNum(rawHeading) || rawHeading < -360 || rawHeading > 360)) {
      dropped++;
      continue;
    }
    seen.add(id);
    items.push({
      id,
      name: entry.name.trim(),
      center: [lon, lat],
      description: typeof entry.description === 'string' ? entry.description : '',
      source: isHttpsUrl(entry.source) ? entry.source : '',
      model: entry.model,
      height_m: isFiniteNum(entry.height_m) && entry.height_m > 0 ? entry.height_m : null,
      heading_deg: rawHeading ?? 0,
    });
  }
  return { ok: true, value: { items, dropped } };
}

function foldText(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function pickFocusCenter(landmarks: Landmark[], bbox: BBox = PILOT_BBOX): [number, number] {
  const reloj = landmarks.filter((l) => foldText(`${l.id} ${l.name}`).includes('reloj'));
  const chosen = reloj.find((l) => l.model) ?? reloj[0] ?? landmarks.find((l) => l.model) ?? landmarks[0];
  if (chosen) return [chosen.center[0], chosen.center[1]];
  return [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
}

export type RoadGroup = 'major' | 'secondary' | 'local' | 'path';

export const ROAD_CLASSES: Record<Exclude<RoadGroup, 'local'>, string[]> = {
  major: ['motorway', 'trunk', 'primary', 'motorway_link', 'trunk_link', 'primary_link'],
  secondary: ['secondary', 'tertiary', 'secondary_link', 'tertiary_link'],
  path: ['footway', 'path', 'pedestrian', 'cycleway', 'steps', 'track', 'bridleway', 'corridor'],
};

export function roadGroup(value: unknown): RoadGroup {
  const cls = typeof value === 'string' ? value.toLowerCase() : '';
  if (ROAD_CLASSES.major.includes(cls)) return 'major';
  if (ROAD_CLASSES.secondary.includes(cls)) return 'secondary';
  if (ROAD_CLASSES.path.includes(cls)) return 'path';
  return 'local';
}

export function tileRangeForBbox(bbox: BBox, z: number): { minX: number; maxX: number; minY: number; maxY: number } {
  const n = 2 ** z;
  const xOf = (lon: number) => Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const yOf = (lat: number) => {
    const clamped = Math.min(85.0511, Math.max(-85.0511, lat));
    const rad = (clamped * Math.PI) / 180;
    return Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n)));
  };
  return { minX: xOf(bbox[0]), maxX: xOf(bbox[2]), minY: yOf(bbox[3]), maxY: yOf(bbox[1]) };
}

export function tileIntersectsBbox(z: number, x: number, y: number, bbox: BBox): boolean {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const northRad = (t: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n)));
  const north = (northRad(y) * 180) / Math.PI;
  const south = (northRad(y + 1) * 180) / Math.PI;
  return east > bbox[0] && west < bbox[2] && north > bbox[1] && south < bbox[3];
}

export function parseDemTileUrl(url: string): { z: number; x: number; y: number } | null {
  const m = url.match(/pachuca-dem:\/\/(\d+)\/(\d+)\/(\d+)(?:\.png)?$/);
  if (!m) return null;
  const z = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  if (z > 24 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return null;
  return { z, x, y };
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat('es-MX').format(n);
}

export function formatHeight(h: number | null | undefined): string {
  if (h === null || h === undefined || !Number.isFinite(h)) return 'Sin dato de altura';
  return `${new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1 }).format(h)} m`;
}
