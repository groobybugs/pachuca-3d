/**
 * Matemática pura para streaming de fachadas por teselas z16.
 * Sin DOM, sin WebGL y sin Worker: reutilizable en worker, hilo principal y tests.
 */
import { cleanRing, pointInRing, ringArea, type Ring, type UsesData } from './districtGeometry';

export const CITY_CHUNK_ZOOM = 16;
export const CITY_MIN_ZOOM = 16;
export const CITY_TARGET_CHUNKS = 12;
export const CITY_MIN_CHUNKS = 9;
export const CITY_MAX_CHUNKS = 16;
export const CITY_MAX_TRIANGLES = 1_500_000;
export const CITY_NEAR_RADIUS_M = 380;
// Un vecino basta: comparado en las 347 teselas, el resultado es idéntico al de dos.
export const CITY_NEIGHBOR_RADIUS = 1;
export const CHUNK_CLOCK_ID = 81099;
export const DEFAULT_CHUNK_ORIGIN: [number, number] = [-98.7318009, 20.1275717];
export const CHUNK_EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;

/** Anillo plano en coordenadas MVT de tesela [x0, y0, x1, y1, ...] (y hacia abajo). */
export type FlatRing = number[];
/** Polígono MVT: [anillo exterior, ...huecos], cada uno FlatRing. */
export type FlatPolygon = FlatRing[];

export interface MvtBuildingFeature {
  id: number;
  h: number;
  source: string;
  polygons: FlatPolygon[];
}

export interface DecodedBuildingTile {
  extent: number;
  features: MvtBuildingFeature[];
}

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export interface LocalFragment {
  tileX: number;
  tileY: number;
  polygons: Ring[][];
  area: number;
  h: number;
  source: string;
}

export interface OwnedCityBuilding {
  id: number;
  h: number;
  source: string;
  polygons: Ring[][];
  rings: Ring[];
  area: number;
  centroidEast: number;
  centroidNorth: number;
}

/* ---------------------------------- MVT ---------------------------------- */

const textDecoder = new TextDecoder();

class ByteReader {
  readonly b: Uint8Array;
  readonly view: DataView;
  p = 0;

  constructor(input: Uint8Array) {
    this.b = input;
    this.view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  }

  get length(): number {
    return this.b.length;
  }

  varint(): number {
    let v = 0;
    let m = 1;
    for (let i = 0; i < 10; i++) {
      if (this.p >= this.b.length) throw new Error('varint fuera de rango');
      const byte = this.b[this.p++];
      v += (byte & 0x7f) * m;
      if ((byte & 0x80) === 0) return v;
      m *= 128;
    }
    throw new Error('varint demasiado largo');
  }

  varintBig(): bigint {
    let v = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.p >= this.b.length) throw new Error('varint64 fuera de rango');
      const byte = this.b[this.p++];
      v |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return v;
      shift += 7n;
    }
    throw new Error('varint64 demasiado largo');
  }

  svarint(): number {
    const n = this.varint();
    return n % 2 === 1 ? -(Math.floor(n / 2) + 1) : n / 2;
  }

  bytes(): Uint8Array {
    const len = this.varint();
    if (len < 0 || this.p + len > this.b.length) throw new Error('bytes fuera de rango');
    const out = this.b.subarray(this.p, this.p + len);
    this.p += len;
    return out;
  }

  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) {
      const len = this.varint();
      this.p += len;
    } else if (wire === 5) this.p += 4;
    else throw new Error(`wire type no soportado: ${wire}`);
    if (this.p > this.b.length) throw new Error('skip fuera de rango');
  }
}

type MvtValue = string | number | boolean | null;

function readMvtValue(r: ByteReader): MvtValue {
  const len = r.varint();
  const end = r.p + len;
  if (end > r.length) throw new Error('value length fuera de rango');
  let value: MvtValue = null;
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (tag === 10 || field === 1) {
      value = textDecoder.decode(r.bytes());
    } else if (tag === 21) {
      value = r.view.getFloat32(r.p, true);
      r.p += 4;
    } else if (tag === 25) {
      value = r.view.getFloat64(r.p, true);
      r.p += 8;
    } else if (tag === 32) {
      value = Number(BigInt.asIntN(64, r.varintBig()));
    } else if (tag === 40) {
      value = Number(r.varintBig());
    } else if (tag === 48) {
      const n = r.varintBig();
      value = Number((n >> 1n) ^ -(n & 1n));
    } else if (tag === 56) {
      value = r.varint() !== 0;
    } else {
      r.skip(wire);
    }
  }
  r.p = end;
  return value;
}

function toFlatRing(points: Array<[number, number]>): FlatRing {
  const out: FlatRing = [];
  for (const p of points) out.push(p[0], p[1]);
  if (out.length >= 6) {
    const n = out.length;
    if (out[0] === out[n - 2] && out[1] === out[n - 1]) out.length = n - 2;
  }
  return out;
}

function flatToPoints(ring: FlatRing): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i + 1 < ring.length; i += 2) out.push([ring[i], ring[i + 1]]);
  return out;
}

/** Convención exacta de @mapbox/vector-tile classifyRings (sin importar paquete transitivo). */
function vtSignedArea(ring: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const p1 = ring[i];
    const p2 = ring[j];
    sum += (p2[0] - p1[0]) * (p1[1] + p2[1]);
  }
  return sum;
}

function classifyRings(rings: Array<Array<[number, number]>>): Array<Array<Array<[number, number]>>> {
  if (rings.length <= 1) return rings.length === 1 ? [rings] : [];
  const polygons: Array<Array<Array<[number, number]>>> = [];
  let polygon: Array<Array<[number, number]>> | null = null;
  let ccw: boolean | undefined;
  for (const ring of rings) {
    const area = vtSignedArea(ring);
    if (area === 0) continue;
    if (ccw === undefined) ccw = area < 0;
    if (ccw === (area < 0)) {
      if (polygon) polygons.push(polygon);
      polygon = [ring];
    } else if (polygon) {
      polygon.push(ring);
    }
  }
  if (polygon) polygons.push(polygon);
  return polygons;
}

function decodeGeometryCommands(raw: number[]): Array<Array<[number, number]>> {
  const lines: Array<Array<[number, number]>> = [];
  let line: Array<[number, number]> | undefined;
  let cmd = 1;
  let length = 0;
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < raw.length) {
    if (length <= 0) {
      const cmdLen = raw[i++];
      cmd = cmdLen & 0x7;
      length = cmdLen >>> 3;
      if (length === 0) continue;
    }
    length--;
    if (cmd === 1) {
      x += zigzag(raw[i++]);
      y += zigzag(raw[i++]);
      if (line) lines.push(line);
      line = [[x, y]];
    } else if (cmd === 2) {
      x += zigzag(raw[i++]);
      y += zigzag(raw[i++]);
      if (line) line.push([x, y]);
    } else if (cmd === 7) {
      if (line && line.length > 0) line.push([line[0][0], line[0][1]]);
    } else {
      throw new Error(`comando geometría desconocido: ${cmd}`);
    }
  }
  if (line) lines.push(line);
  return lines;
}

function zigzag(n: number): number {
  return n % 2 === 1 ? -(Math.floor(n / 2) + 1) : n / 2;
}

/**
 * Decodifica capa `buildings` de un MVT (bytes ya descomprimidos o gzip).
 * Pequeño lector protobuf propio porque @mapbox/vector-tile y pbf no resuelven desde raíz.
 */
export function decodeMvtBuildings(input: ArrayBuffer | Uint8Array, layerName = 'buildings'): DecodedBuildingTile {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const root = new ByteReader(bytes);
  let extent = 4096;
  const features: MvtBuildingFeature[] = [];

  while (root.p < root.length) {
    let layerBytes: Uint8Array;
    try {
      const tag = root.varint();
      if (tag !== 26) {
        root.skip(tag & 7);
        continue;
      }
      layerBytes = root.bytes();
    } catch {
      break; // contenedor MVT truncado: conservar lo ya decodificado, nunca lanzar al worker
    }
    const lr = new ByteReader(layerBytes);
    let name = '';
    let layerExtent = 4096;
    const featureSlices: Uint8Array[] = [];
    const keys: string[] = [];
    const values: MvtValue[] = [];

    try {
      while (lr.p < lr.length) {
        const lt = lr.varint();
        const field = lt >>> 3;
        const wire = lt & 7;
        if (field === 1) name = textDecoder.decode(lr.bytes());
        else if (field === 5) layerExtent = lr.varint();
        else if (field === 2) featureSlices.push(lr.bytes());
        else if (field === 3) keys.push(textDecoder.decode(lr.bytes()));
        else if (field === 4) values.push(readMvtValue(lr));
        else lr.skip(wire);
      }
    } catch {
      continue;
    }

    if (name !== layerName) continue;
    extent = layerExtent;
    for (const slice of featureSlices) {
      try {
        const fr = new ByteReader(slice);
        let id: number | null = null;
        let type = 0;
        const tags: number[] = [];
        const geomWords: number[] = [];
        while (fr.p < fr.length) {
          const ft = fr.varint();
          const field = ft >>> 3;
          const wire = ft & 7;
          if (field === 1) id = Number(fr.varintBig());
          else if (field === 3) type = fr.varint();
          else if (field === 2) {
            if (wire === 2) {
              const len = fr.varint();
              const end = fr.p + len;
              while (fr.p < end) tags.push(fr.varint());
              fr.p = end;
            } else tags.push(fr.varint());
          } else if (field === 4) {
            if (wire === 2) {
              const len = fr.varint();
              const end = fr.p + len;
              while (fr.p < end) geomWords.push(fr.varint());
              fr.p = end;
            } else geomWords.push(fr.varint());
          } else fr.skip(wire);
        }
        if (id === null || !Number.isInteger(id) || type !== 3) continue;
        let hRaw: MvtValue | undefined;
        let sourceRaw: MvtValue | undefined;
        for (let i = 0; i + 1 < tags.length; i += 2) {
          const k = keys[tags[i]];
          if (k === 'h') hRaw = values[tags[i + 1]] ?? null;
          else if (k === 'source') sourceRaw = values[tags[i + 1]] ?? null;
        }
        const h = typeof hRaw === 'number' && Number.isFinite(hRaw) && hRaw > 0 ? hRaw : 6;
        const source = typeof sourceRaw === 'string' && sourceRaw.length > 0 ? sourceRaw : 'estimated';
        const rings = decodeGeometryCommands(geomWords).filter((r) => r.length >= 3);
        const grouped = classifyRings(rings);
        const polygons: FlatPolygon[] = [];
        for (const poly of grouped) {
          const flatPoly = poly.map(toFlatRing).filter((r) => r.length >= 6);
          if (flatPoly.length > 0) polygons.push(flatPoly);
        }
        if (polygons.length > 0) features.push({ id, h, source, polygons });
      } catch {
        // Feature individual corrupto: se omite (su extrusión plana sigue visible).
      }
    }
  }
  return { extent, features };
}

/* ------------------------------ Proyección ------------------------------- */

export function makeChunkKey(x: number, y: number, z = CITY_CHUNK_ZOOM): string {
  return `${z}/${x}/${y}`;
}

export function parseChunkKey(key: string): TileCoord | null {
  const parts = key.split('/');
  if (parts.length !== 3) return null;
  const z = Number(parts[0]);
  const x = Number(parts[1]);
  const y = Number(parts[2]);
  if (!Number.isInteger(z) || z < 0 || z > 30) return null;
  const n = 2 ** z;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) return null;
  return { z, x, y };
}

export function tileBoundsLngLat(x: number, y: number, z: number): [number, number, number, number] {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return [west, south, east, north];
}

export function tileCenterLngLat(x: number, y: number, z: number): [number, number] {
  const n = 2 ** z;
  const lng = ((x + 0.5) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  return [lng, lat];
}

export function lngLatToTile(lng: number, lat: number, z = CITY_CHUNK_ZOOM): TileCoord {
  const n = 2 ** z;
  const clampedLat = Math.min(85.05112878, Math.max(-85.05112878, lat));
  const rad = (clampedLat * Math.PI) / 180;
  const fx = ((lng + 180) / 360) * n;
  const fy = ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n;
  const x = Math.min(n - 1, Math.max(0, Math.floor(fx)));
  const y = Math.min(n - 1, Math.max(0, Math.floor(fy)));
  return { z, x, y };
}

export function approxMetersDelta(a: [number, number], b: [number, number]): [number, number] {
  const latMid = ((a[1] + b[1]) * 0.5 * Math.PI) / 180;
  const dx = ((b[0] - a[0]) * Math.PI) / 180 * 6378137 * Math.cos(latMid);
  const dy = ((b[1] - a[1]) * Math.PI) / 180 * 6378137;
  return [dx, dy];
}

/** Distancia euclidiana del punto a la plaza de la tesela en metros (0 si cae dentro). */
export function distanceToTileMeters(lng: number, lat: number, x: number, y: number, z = CITY_CHUNK_ZOOM): number {
  const [w, s, e, n] = tileBoundsLngLat(x, y, z);
  const clng = Math.min(e, Math.max(w, lng));
  const clat = Math.min(n, Math.max(s, lat));
  const [dx, dy] = approxMetersDelta([lng, lat], [clng, clat]);
  return Math.hypot(dx, dy);
}

/** Conversión lineal exacta Mercator -> metros locales (misma base que districtGeometry). */
export function tilePxToLocalMeters(
  px: number,
  py: number,
  extent: number,
  tileX: number,
  tileY: number,
  z: number,
  origin: [number, number],
): [number, number] {
  const lat0 = (origin[1] * Math.PI) / 180;
  const scale = CHUNK_EARTH_CIRCUMFERENCE * Math.cos(lat0);
  const mx0 = (origin[0] + 180) / 360;
  const my0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const mx = (tileX + px / extent) / 2 ** z;
  const my = (tileY + py / extent) / 2 ** z;
  return [(mx - mx0) * scale, -(my - my0) * scale];
}

/* ------------------------ Fusión y dueño único --------------------------- */

function cleanClosedPts(pts: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - p[0]) < 1e-7 && Math.abs(prev[1] - p[1]) < 1e-7) continue;
    out.push([p[0], p[1]]);
  }
  if (out.length > 2) {
    const f = out[0];
    const l = out[out.length - 1];
    if (Math.abs(f[0] - l[0]) < 1e-7 && Math.abs(f[1] - l[1]) < 1e-7) out.pop();
  }
  return out.length >= 3 ? out : [];
}

/** Recorta anillo a caja [0,0,extent,extent] con snap exacto a frontera entera. */
export function clipRingToTileSquare(ring: FlatRing, extent: number): Array<[number, number]> {
  let pts = flatToPoints(ring);
  if (pts.length < 3) return [];
  const eps = 1e-6;

  const clipAxis = (
    input: Array<[number, number]>,
    inside: (p: [number, number]) => boolean,
    intersect: (a: [number, number], b: [number, number]) => [number, number],
  ): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    if (input.length === 0) return out;
    let prev = input[input.length - 1];
    let prevIn = inside(prev);
    for (const cur of input) {
      const curIn = inside(cur);
      if (curIn) {
        if (!prevIn) out.push(intersect(prev, cur));
        out.push(cur);
      } else if (prevIn) {
        out.push(intersect(prev, cur));
      }
      prev = cur;
      prevIn = curIn;
    }
    return out;
  };

  pts = clipAxis(pts, (p) => p[0] >= -eps, (a, b) => {
    const t = Math.abs(b[0] - a[0]) < 1e-12 ? 0 : (0 - a[0]) / (b[0] - a[0]);
    return [0, a[1] + t * (b[1] - a[1])];
  });
  pts = clipAxis(pts, (p) => p[0] <= extent + eps, (a, b) => {
    const t = Math.abs(b[0] - a[0]) < 1e-12 ? 0 : (extent - a[0]) / (b[0] - a[0]);
    return [extent, a[1] + t * (b[1] - a[1])];
  });
  pts = clipAxis(pts, (p) => p[1] >= -eps, (a, b) => {
    const t = Math.abs(b[1] - a[1]) < 1e-12 ? 0 : (0 - a[1]) / (b[1] - a[1]);
    return [a[0] + t * (b[0] - a[0]), 0];
  });
  pts = clipAxis(pts, (p) => p[1] <= extent + eps, (a, b) => {
    const t = Math.abs(b[1] - a[1]) < 1e-12 ? 0 : (extent - a[1]) / (b[1] - a[1]);
    return [a[0] + t * (b[0] - a[0]), extent];
  });

  const snapped = pts.map(([px, py]): [number, number] => [
    Math.min(extent, Math.max(0, px)),
    Math.min(extent, Math.max(0, py)),
  ]);
  return cleanClosedPts(snapped);
}

function touchesSquareEdge(pts: Array<[number, number]>, extent: number, margin = 1.5): boolean {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return minX <= margin || maxX >= extent - margin || minY <= margin || maxY >= extent - margin;
}

function polygonAreaLocal(rings: Ring[]): number {
  let a = Math.abs(ringArea(rings[0]));
  for (let i = 1; i < rings.length; i++) a -= Math.abs(ringArea(rings[i]));
  return Math.max(0, a);
}

/** Fragmentos de una tesela recortados exactamente a su cuadrado (sin solapes entre teselas). */
export function buildTileFragments(
  tile: TileCoord,
  decoded: DecodedBuildingTile,
  origin: [number, number],
  excludedIds?: ReadonlySet<number>,
): Map<number, LocalFragment> {
  const out = new Map<number, LocalFragment>();
  const extent = decoded.extent || 4096;
  for (const f of decoded.features) {
    if (!Number.isInteger(f.id) || f.id === CHUNK_CLOCK_ID || excludedIds?.has(f.id)) continue;
    const polys: Ring[][] = [];
    let totalArea = 0;
    for (const poly of f.polygons) {
      if (!poly || poly.length === 0) continue;
      const outerPx = clipRingToTileSquare(poly[0], extent);
      if (outerPx.length < 3) continue;
      const outerClean = cleanRing(outerPx.map(([px, py]) => tilePxToLocalMeters(px, py, extent, tile.x, tile.y, tile.z, origin)));
      if (outerClean.length < 3) continue;
      const outer = ringArea(outerClean) < 0 ? [...outerClean].reverse() : outerClean;
      const holes: Ring[] = [];
      for (let hi = 1; hi < poly.length; hi++) {
        const holePx = clipRingToTileSquare(poly[hi], extent);
        if (holePx.length < 3 || touchesSquareEdge(holePx, extent)) continue;
        const hc = cleanRing(holePx.map(([px, py]) => tilePxToLocalMeters(px, py, extent, tile.x, tile.y, tile.z, origin)));
        if (hc.length < 3 || !pointInRing(hc[0][0], hc[0][1], outer)) continue;
        holes.push(ringArea(hc) > 0 ? [...hc].reverse() : hc);
      }
      const rings = [outer, ...holes];
      const a = polygonAreaLocal(rings);
      if (a < 0.35) continue;
      polys.push(rings);
      totalArea += a;
    }
    if (polys.length === 0 || totalArea <= 0) continue;
    const prev = out.get(f.id);
    if (prev) {
      prev.polygons.push(...polys);
      prev.area += totalArea;
    } else {
      out.set(f.id, { tileX: tile.x, tileY: tile.y, polygons: polys, area: totalArea, h: f.h, source: f.source });
    }
  }
  return out;
}

function ringCentroidLocal(r: Ring): [number, number] {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = r.length; i < n; i++) {
    const p = r[i];
    const q = r[(i + 1) % n];
    const f = p[0] * q[1] - q[0] * p[1];
    a += f;
    cx += (p[0] + q[0]) * f;
    cy += (p[1] + q[1]) * f;
  }
  if (Math.abs(a) < 1e-6) return [r[0][0], r[0][1]];
  return [cx / (3 * a), cy / (3 * a)];
}

function polygonCentroidAndArea(pol: Ring[]): { c: [number, number]; a: number } {
  let area = 0, sx = 0, sy = 0;
  for (let i = 0; i < pol.length; i++) {
    const r = pol[i];
    const signed = Math.abs(ringArea(r)) * (i === 0 ? 1 : -1);
    const [cx, cy] = ringCentroidLocal(r);
    area += signed;
    sx += cx * signed;
    sy += cy * signed;
  }
  if (Math.abs(area) < 1e-6) return { c: ringCentroidLocal(pol[0]), a: Math.max(0, area) };
  return { c: [sx / area, sy / area], a: Math.max(0, area) };
}

export interface FinishDescriptorLite {
  finish?: string;
  name?: string;
}

export interface ChunkWorkerInitMessage {
  type: 'init';
  pmtilesUrl: string;
  origin: [number, number];
  excludedIds: number[];
  wallCount: number;
  roofCount: number;
  wallFinishes: FinishDescriptorLite[];
  roofFinishes: FinishDescriptorLite[];
  usos?: UsesData;
}

export interface ChunkWorkerBuildMessage {
  type: 'build';
  requestId: number;
  z: number;
  x: number;
  y: number;
  lod: ChunkLod;
}

export interface ChunkWorkerCancelMessage {
  type: 'cancel';
  requestId?: number;
  keys?: string[];
}

export interface ChunkWorkerDisposeMessage {
  type: 'dispose';
}

export type ChunkWorkerInboundMessage =
  | ChunkWorkerInitMessage
  | ChunkWorkerBuildMessage
  | ChunkWorkerCancelMessage
  | ChunkWorkerDisposeMessage;

export interface ChunkWorkerChunkResponse {
  type: 'chunk';
  requestId: number;
  key: string;
  z: number;
  x: number;
  y: number;
  lod: ChunkLod;
  origin: [number, number];
  walls: import('./districtGeometry').BucketGeometryData[];
  roofs: import('./districtGeometry').BucketGeometryData[];
  props: import('./districtGeometry').GeometryData | null;
  buildings: import('./districtGeometry').DistrictBuildingMeta[];
  coveredIds: number[];
  triangleCount: number;
  bounds: { minEast: number; maxEast: number; minNorth: number; maxNorth: number };
}

export interface ChunkWorkerErrorResponse {
  type: 'error';
  requestId: number;
  key: string;
  message: string;
  cancelled: boolean;
}

export interface ChunkWorkerCancelledResponse {
  type: 'cancelled';
  requestId: number;
  key: string;
}

export type ChunkWorkerOutboundMessage =
  | ChunkWorkerChunkResponse
  | ChunkWorkerErrorResponse
  | ChunkWorkerCancelledResponse;

export interface NeighborhoodFragments {
  tile: TileCoord;
  byId: ReadonlyMap<number, LocalFragment>;
}

/**
 * Asigna cada edificio a un único dueño entre las teselas que lo contienen y fusiona
 * TODOS sus fragmentos (sin solape al estar recortados a su cuadrado exacto).
 * Criterio: fragmento de mayor área gana; desempate determinista (tileX, tileY).
 * Para edificios que caben en un bloque 3x3 (bbox < 574 m) la ventana 3x3 de cualquier
 * tesela que los toca ve el mismo conjunto completo -> mismo ganador en todas partes.
 */
export function computeOwnedBuildings(
  center: TileCoord,
  centerById: ReadonlyMap<number, LocalFragment>,
  neighborhood: readonly NeighborhoodFragments[],
  excludedIds?: ReadonlySet<number>,
): OwnedCityBuilding[] {
  const grouped = new Map<number, { list: LocalFragment[]; seen: Set<LocalFragment> }>();
  const addFragment = (id: number, f: LocalFragment) => {
    if (id === CHUNK_CLOCK_ID || excludedIds?.has(id)) return;
    let entry = grouped.get(id);
    if (!entry) {
      entry = { list: [], seen: new Set() };
      grouped.set(id, entry);
    }
    if (entry.seen.has(f)) return;
    entry.seen.add(f);
    entry.list.push(f);
  };

  for (const [id, f] of centerById) addFragment(id, f);
  for (const nb of neighborhood) {
    for (const [id, f] of nb.byId) addFragment(id, f);
  }

  const out: OwnedCityBuilding[] = [];
  for (const [id] of centerById) {
    if (id === CHUNK_CLOCK_ID || excludedIds?.has(id)) continue;
    const entry = grouped.get(id);
    if (!entry || entry.list.length === 0) continue;
    const frags = [...entry.list].sort((a, b) => a.tileY - b.tileY || a.tileX - b.tileX);

    let winner = frags[0];
    for (const f of frags) {
      if (
        f.area > winner.area + 1e-9 ||
        (Math.abs(f.area - winner.area) <= 1e-9 &&
          (f.tileX < winner.tileX || (f.tileX === winner.tileX && f.tileY < winner.tileY)))
      ) {
        winner = f;
      }
    }
    if (winner.tileX !== center.x || winner.tileY !== center.y) continue;

    const polygons = frags.flatMap((f) => f.polygons).map((p) => p.map((r) => r.map((pt): [number, number] => [pt[0], pt[1]])));
    polygons.sort((a, b) => polygonAreaLocal(b) - polygonAreaLocal(a));
    const area = polygons.reduce((acc, p) => acc + polygonAreaLocal(p), 0);
    if (area <= 0 || polygons.length === 0) continue;
    let cx = 0, cy = 0;
    for (const pol of polygons) {
      const { c, a } = polygonCentroidAndArea(pol);
      cx += c[0] * a;
      cy += c[1] * a;
    }
    cx /= area;
    cy /= area;
    const centerFrag = centerById.get(id)!;
    out.push({
      id,
      h: centerFrag.h,
      source: centerFrag.source,
      polygons,
      rings: polygons[0],
      area,
      centroidEast: cx,
      centroidNorth: cy,
    });
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

/* -------------------------- Selección de teselas ------------------------- */

export interface CameraTileCandidate {
  key: string;
  z: number;
  x: number;
  y: number;
  distM: number;
  centerDistM: number;
}

/** Teselas z16 cercanas a la cámara, ordenadas por distancia al centro de cámara. */
export function selectCameraTiles(
  center: [number, number],
  bounds: readonly [number, number, number, number] | null,
  maxCount = CITY_MAX_CHUNKS,
  z = CITY_CHUNK_ZOOM,
): CameraTileCandidate[] {
  const n = 2 ** z;
  const ct = lngLatToTile(center[0], center[1], z);
  const map = new Map<string, CameraTileCandidate>();
  const add = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= n || y >= n) return;
    const key = makeChunkKey(x, y, z);
    if (map.has(key)) return;
    const [cx, cy] = tileCenterLngLat(x, y, z);
    map.set(key, {
      key,
      z,
      x,
      y,
      distM: distanceToTileMeters(center[0], center[1], x, y, z),
      centerDistM: Math.hypot(...(approxMetersDelta(center, [cx, cy]))),
    });
  };

  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) add(ct.x + dx, ct.y + dy);
  }

  if (bounds) {
    const [w0, s0, e0, n0] = bounds;
    const padLng = Math.max(0, e0 - w0) * 0.12;
    const padLat = Math.max(0, n0 - s0) * 0.12;
    const w = Math.max(-180, w0 - padLng);
    const e = Math.min(180, e0 + padLng);
    const s = Math.max(-85.05, s0 - padLat);
    const no = Math.min(85.05, n0 + padLat);
    const xMin = Math.max(0, Math.min(n - 1, Math.floor(((w + 180) / 360) * n)));
    const xMax = Math.max(0, Math.min(n - 1, Math.floor(((e + 180) / 360) * n)));
    const latToY = (lat: number) => {
      const r = (Math.min(85.05112878, Math.max(-85.05112878, lat)) * Math.PI) / 180;
      return Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n);
    };
    const yMin = Math.max(0, Math.min(n - 1, Math.min(latToY(no), latToY(s))));
    const yMax = Math.max(0, Math.min(n - 1, Math.max(latToY(no), latToY(s))));
    const xEnd = Math.min(xMax, xMin + 15);
    const yEnd = Math.min(yMax, yMin + 15);
    for (let y = yMin; y <= yEnd; y++) {
      for (let x = xMin; x <= xEnd; x++) add(x, y);
    }
  }

  const list = [...map.values()].sort((a, b) =>
    a.distM - b.distM || a.centerDistM - b.centerDistM || a.y - b.y || a.x - b.x,
  );
  return list.slice(0, Math.min(maxCount, list.length));
}

/* ---------------------- Presupuesto, LRU y LOD --------------------------- */

export type ChunkLod = 'near' | 'far';
export type ChunkPhase = 'loading' | 'ready' | 'preparing' | 'active' | 'evicting';

export interface PlannerRecord {
  key: string;
  x: number;
  y: number;
  lod: ChunkLod;
  phase: ChunkPhase;
  /** Triángulos actualmente asignados en GPU (0 antes de subir). */
  triangles: number;
  resultTriangles: number;
  coveredIds: readonly number[];
  lastUsed: number;
  visible: boolean;
  requestId: number | null;
  distanceM: number;
}

export interface BudgetPlannerOptions {
  targetCount?: number;
  maxAlive?: number;
  maxTriangles?: number;
  nearRadiusM?: number;
  maxConcurrentLoads?: number;
  neverHideIds?: ReadonlySet<number>;
}

export function lodForDistance(distM: number, nearRadiusM = CITY_NEAR_RADIUS_M): ChunkLod {
  return distM <= nearRadiusM ? 'near' : 'far';
}

/**
 * Selecciona víctimas LRU: primero las que ya no son deseadas, luego las de lastUsed
 * más antiguo (desempate por mayor distancia). No toca protegidos ni 'evicting'.
 */
export function selectLruEvictions(
  records: Iterable<PlannerRecord>,
  desiredSet: ReadonlySet<string>,
  protectKeys: ReadonlySet<string>,
  neededCountReduction: number,
  neededTriangleReduction: number,
): string[] {
  const pool = [...records].filter((r) =>
    (r.phase === 'preparing' || r.phase === 'active') && !protectKeys.has(r.key),
  );
  pool.sort((a, b) => {
    const da = desiredSet.has(a.key) ? 1 : 0;
    const db = desiredSet.has(b.key) ? 1 : 0;
    if (da !== db) return da - db;
    if (a.lastUsed !== b.lastUsed) return a.lastUsed - b.lastUsed;
    return b.distanceM - a.distanceM;
  });

  const chosen: string[] = [];
  let countFreed = 0;
  let trisFreed = 0;
  for (const r of pool) {
    if (countFreed >= neededCountReduction && trisFreed >= neededTriangleReduction) break;
    chosen.push(r.key);
    countFreed++;
    trisFreed += r.triangles;
  }
  return chosen;
}

/**
 * Máquina de estados pura del presupuesto de CityChunks:
 * - cap duro de triángulos GPU y de chunks vivos (incluyendo loading/evicting)
 * - prioridad por cercanía al centro de cámara, desalojo LRU
 * - ocultamiento solo después de render visible; restauración antes de borrar malla
 */
export class ChunkStreamPlanner {
  readonly targetCount: number;
  readonly maxAlive: number;
  readonly maxTriangles: number;
  readonly nearRadiusM: number;
  readonly maxConcurrentLoads: number;
  private readonly neverHideIds: ReadonlySet<number>;
  private records = new Map<string, PlannerRecord>();
  private desiredList: CameraTileCandidate[] = [];
  private desiredSet = new Set<string>();
  private enabled = false;
  private tickCounter = 1;
  private hiddenVersion = -1;
  private cachedHidden: number[] = [];
  private cachedHiddenVersion = -2;

  constructor(opts: BudgetPlannerOptions = {}) {
    this.targetCount = Math.min(CITY_MAX_CHUNKS, Math.max(CITY_MIN_CHUNKS, Math.round(opts.targetCount ?? CITY_TARGET_CHUNKS)));
    this.maxAlive = Math.min(CITY_MAX_CHUNKS, Math.max(this.targetCount, Math.round(opts.maxAlive ?? CITY_MAX_CHUNKS)));
    this.maxTriangles = Math.max(1, Math.floor(opts.maxTriangles ?? CITY_MAX_TRIANGLES));
    this.nearRadiusM = Math.max(0, opts.nearRadiusM ?? CITY_NEAR_RADIUS_M);
    this.maxConcurrentLoads = Math.max(1, Math.floor(opts.maxConcurrentLoads ?? 4));
    this.neverHideIds = opts.neverHideIds ?? new Set([CHUNK_CLOCK_ID]);
  }

  private invalidateHidden(): void {
    this.hiddenVersion++;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get desiredKeys(): readonly string[] {
    return this.desiredList.map((t) => t.key);
  }

  get aliveCount(): number {
    return this.records.size;
  }

  get totalTriangles(): number {
    let sum = 0;
    for (const r of this.records.values()) sum += r.triangles;
    return sum;
  }

  get gpuChunkCount(): number {
    let n = 0;
    for (const r of this.records.values()) if (r.triangles > 0) n++;
    return n;
  }

  get loadingCount(): number {
    let n = 0;
    for (const r of this.records.values()) if (r.phase === 'loading') n++;
    return n;
  }

  getRecord(key: string): PlannerRecord | undefined {
    return this.records.get(key);
  }

  listRecords(): PlannerRecord[] {
    return [...this.records.values()];
  }

  /** Actualiza vista; devuelve requests de carga que conviene iniciar (más cercanas primero). */
  setViewport(
    tiles: readonly CameraTileCandidate[],
    enabled: boolean,
    now?: number,
  ): Array<{ key: string; x: number; y: number; lod: ChunkLod; distM: number }> {
    const t = now ?? this.tickCounter++;
    this.enabled = enabled;
    this.desiredList = enabled ? tiles.slice(0, this.targetCount).map((c) => ({ ...c })) : [];
    this.desiredSet = new Set(this.desiredList.map((c) => c.key));
    const distByKey = new Map(tiles.map((c) => [c.key, c.distM]));
    for (const r of this.records.values()) {
      const d = distByKey.get(r.key);
      if (d !== undefined) r.distanceM = d;
      if (this.desiredSet.has(r.key) && r.phase !== 'evicting') r.lastUsed = t;
    }
    this.invalidateHidden();

    const starts: Array<{ key: string; x: number; y: number; lod: ChunkLod; distM: number }> = [];
    let availableLoads = Math.max(0, this.maxConcurrentLoads - this.loadingCount);
    if (!enabled) return starts;
    for (const c of this.desiredList) {
      if (this.records.has(c.key)) continue;
      if (availableLoads <= 0 || this.records.size >= this.maxAlive) break;
      starts.push({ key: c.key, x: c.x, y: c.y, lod: lodForDistance(c.distM, this.nearRadiusM), distM: c.distM });
      availableLoads--;
    }
    return starts;
  }

  isDesired(key: string): boolean {
    return this.desiredSet.has(key);
  }

  desiredCandidates(): readonly CameraTileCandidate[] {
    return this.desiredList;
  }

  noteLoadStarted(key: string, x: number, y: number, requestId: number, lod: ChunkLod, distM: number, now?: number): boolean {
    if (this.records.has(key) || this.records.size >= this.maxAlive) return false;
    this.records.set(key, {
      key, x, y, lod, phase: 'loading', triangles: 0, resultTriangles: 0,
      coveredIds: [], lastUsed: now ?? this.tickCounter++, visible: false,
      requestId, distanceM: distM,
    });
    this.invalidateHidden();
    return true;
  }

  /** Resultado válido para entrar a la cola CPU lista (aún sin GPU). */
  noteLoadResult(key: string, requestId: number, triangles: number, coveredIds: readonly number[]): boolean {
    const r = this.records.get(key);
    if (!r || r.phase !== 'loading' || r.requestId !== requestId) return false;
    r.phase = 'ready';
    r.resultTriangles = triangles;
    r.coveredIds = coveredIds;
    this.invalidateHidden();
    return true;
  }

  noteLoadFailed(key: string, requestId?: number): boolean {
    const r = this.records.get(key);
    if (!r || r.phase !== 'loading') return false;
    if (requestId !== undefined && r.requestId !== requestId) return false;
    this.records.delete(key);
    this.invalidateHidden();
    return true;
  }

  /**
   * Decide si una pieza 'ready' cabe en GPU bajo caps duros. Si no cabe devuelve
   * evictKeys para iniciar restauración previa; el llamador reintenta en frames futuros.
   */
  tryAdmit(key: string, protectKeys: ReadonlySet<string> = new Set()): { ok: boolean; evictKeys: string[] } {
    const r = this.records.get(key);
    if (!r || r.phase !== 'ready') return { ok: false, evictKeys: [] };
    const incomingTris = r.resultTriangles;
    const allocated = [...this.records.values()].filter((rec) => rec.triangles > 0);
    const countProjected = allocated.length + 1;
    let trisProjected = incomingTris;
    for (const a of allocated) trisProjected += a.triangles;

    const needCountRed = Math.max(0, countProjected - this.maxAlive);
    const needTrisRed = Math.max(0, trisProjected - this.maxTriangles);
    if (needCountRed === 0 && needTrisRed === 0) return { ok: true, evictKeys: [] };

    const protect = new Set<string>(protectKeys);
    protect.add(key);
    const evictKeys = selectLruEvictions(allocated, this.desiredSet, protect, needCountRed, needTrisRed);
    return { ok: false, evictKeys };
  }

  noteUploaded(key: string, gpuTriangles: number, now?: number): void {
    const r = this.records.get(key);
    if (!r) return;
    r.phase = 'preparing';
    r.triangles = gpuTriangles;
    r.resultTriangles = gpuTriangles;
    r.lastUsed = now ?? this.tickCounter++;
    this.invalidateHidden();
  }

  /** Meshes añadidos a la escena; visible queda false hasta el primer render real. */
  noteRevealed(key: string): void {
    const r = this.records.get(key);
    if (!r || r.phase !== 'preparing') return;
    r.phase = 'active';
    r.visible = false;
    this.invalidateHidden();
  }

  reactivate(key: string, now?: number): boolean {
    const r = this.records.get(key);
    if (!r || r.phase !== 'evicting') return false;
    r.phase = 'active';
    r.visible = true; // nunca dejó de dibujarse durante la restauración
    r.lastUsed = now ?? this.tickCounter++;
    this.invalidateHidden();
    return true;
  }

  noteLodSwap(key: string, gpuTriangles: number, lod: ChunkLod, coveredIds?: readonly number[]): void {
    const r = this.records.get(key);
    if (!r) return;
    r.triangles = gpuTriangles;
    r.resultTriangles = gpuTriangles;
    r.lod = lod;
    if (coveredIds) {
      r.coveredIds = coveredIds;
      this.invalidateHidden();
    }
  }

  noteRendered(): boolean {
    let changed = false;
    for (const r of this.records.values()) {
      if (r.phase === 'active' && !r.visible) {
        r.visible = true;
        changed = true;
      }
    }
    if (changed) this.invalidateHidden();
    return changed;
  }

  /** IDs seguros de ocultar: solo chunks activos ya dibujados al menos una vez. */
  getHiddenIds(): number[] {
    if (!this.enabled) return [];
    if (this.cachedHiddenVersion === this.hiddenVersion) return this.cachedHidden;
    const set = new Set<number>();
    for (const r of this.records.values()) {
      if (r.phase !== 'active' || !r.visible) continue;
      for (const id of r.coveredIds) {
        if (Number.isInteger(id) && !this.neverHideIds.has(id)) set.add(id);
      }
    }
    this.cachedHidden = [...set].sort((a, b) => a - b);
    this.cachedHiddenVersion = this.hiddenVersion;
    return this.cachedHidden;
  }

  /**
   * Evicción en dos fases:
   * - loading/ready/preparing nunca se han dibujado -> se quitan de inmediato sin huecos.
   * - active -> pasa a 'evicting', deja de pedir su ocultamiento en filter (restaura flat)
   *   pero la capa sigue dibujándola hasta finalizeEviction.
   */
  evict(key: string): { immediate: boolean; requestId: number | null } {
    const r = this.records.get(key);
    if (!r) return { immediate: true, requestId: null };
    if (r.phase === 'loading' || r.phase === 'ready' || r.phase === 'preparing') {
      this.records.delete(key);
      this.invalidateHidden();
      return { immediate: true, requestId: r.requestId };
    }
    if (r.phase === 'active') {
      r.phase = 'evicting';
      r.visible = false;
      this.invalidateHidden();
      return { immediate: false, requestId: null };
    }
    return { immediate: false, requestId: null };
  }

  finalizeEviction(key: string): boolean {
    const r = this.records.get(key);
    if (!r) return false;
    this.records.delete(key);
    this.invalidateHidden();
    return true;
  }
}
