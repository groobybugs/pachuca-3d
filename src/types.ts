export type BBox = [number, number, number, number];

export interface DemSpec {
  minzoom: number;
  maxzoom: number;
}

export interface DataSource {
  name: string;
  url: string;
}

export interface CityInfo {
  bbox: BBox;
  counts: { buildings: number; roads: number; parks: number };
  /** Edificios sin altura ni pisos en las fuentes, dibujados a 3 m; null si info.json no lo dice. */
  estimatedHeights: number | null;
  sources: DataSource[];
  dem: DemSpec | null;
  attribution: string;
}

export interface Landmark {
  id: string;
  name: string;
  center: [number, number];
  description: string;
  source: string;
  model: boolean;
  height_m: number | null;
  /** Rumbo en grados en sentido horario desde el norte aplicado al modelo (por defecto 0). */
  heading_deg?: number;
}

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

export type HeightSource = 'measured' | 'floors' | 'inegi' | 'google' | 'estimated';

export interface LegendColors {
  measured: string;
  floors: string;
  inegi: string;
  google: string;
  estimated: string;
  unknown: string;
}

export interface AtlasStatus {
  info: { state: 'loading' | 'ready' | 'error'; reason?: string };
  tiles: { state: 'loading' | 'ready' | 'unavailable'; reason?: string };
  landmarks: { state: 'loading' | 'ready' | 'error'; reason?: string; count: number; dropped: number };
  dem: { available: boolean; enabled: boolean; reason?: string };
  models3d: { loaded: number; failed: number; lods: Record<string, 0 | 1> };
  is3d: boolean;
  pitch: number;
}
