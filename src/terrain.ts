import maplibregl from 'maplibre-gl';
import type { AddProtocolAction, GetResourceResponse, RasterDEMSourceSpecification } from 'maplibre-gl';
import { parseDemTileUrl, resolveLocalUrl, tileIntersectsBbox } from './data';
import type { BBox, DemSpec } from './types';

export const DEM_PROTOCOL = 'pachuca-dem';

interface DemRuntimeConfig {
  bbox: BBox;
  spec: DemSpec;
  fallbackElevation: number;
}

let demConfig: DemRuntimeConfig | null = null;
let fallbackPngPromise: Promise<Uint8Array> | null = null;
let protocolsRegistered = false;

function terrariumToPixel(height: number): [number, number, number] {
  const encoded = Math.max(0, Math.min(65535.996, height + 32768));
  const r = Math.floor(encoded / 256);
  const g = Math.floor(encoded % 256);
  return [r, g, 0];
}

function getFallbackTile(height: number): Promise<Uint8Array> {
  if (!fallbackPngPromise) {
    fallbackPngPromise = (async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D no disponible');
      const [r, g, b] = terrariumToPixel(height);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(0, 0, 256, 256);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('No se pudo codificar tesela neutra');
      return new Uint8Array(await blob.arrayBuffer());
    })().catch((err) => {
      fallbackPngPromise = null;
      throw err;
    });
  }
  return fallbackPngPromise;
}

async function demTileHandler(params: { url: string }, abortController?: AbortController): Promise<GetResourceResponse<Uint8Array>> {
  const coords = parseDemTileUrl(params.url);
  if (!coords || !demConfig) throw new Error('Tesela de relieve fuera de configuración');
  const { z, x, y } = coords;
  const { bbox, spec, fallbackElevation } = demConfig;
  if (z < spec.minzoom || z > spec.maxzoom || !tileIntersectsBbox(z, x, y, bbox)) {
    return { data: await getFallbackTile(fallbackElevation) };
  }
  const res = await fetch(resolveLocalUrl(`data/dem/${z}/${x}/${y}.webp`), { signal: abortController?.signal });
  if (!res.ok) {
    return { data: await getFallbackTile(fallbackElevation) };
  }
  return { data: new Uint8Array(await res.arrayBuffer()) };
}

export function registerAtlasProtocols(): void {
  if (protocolsRegistered) return;
  maplibregl.addProtocol(DEM_PROTOCOL, demTileHandler as AddProtocolAction);
  protocolsRegistered = true;
}

async function sampleTerrariumElevation(buf: ArrayBuffer): Promise<number | null> {
  try {
    const blob = new Blob([buf], { type: 'image/webp' });
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const px = Math.max(0, Math.floor(canvas.width / 2));
    const py = Math.max(0, Math.floor(canvas.height / 2));
    const d = ctx.getImageData(px, py, 1, 1).data;
    return d[0] * 256 + d[1] + d[2] / 256 - 32768;
  } catch {
    return null;
  }
}

export async function probeDem(
  spec: DemSpec | null,
  bbox: BBox,
  center: [number, number],
): Promise<{ available: boolean; elevation: number; reason?: string }> {
  if (!spec) return { available: false, elevation: 0, reason: 'Sin relieve declarado en info.json (dem: null)' };
  const z = spec.minzoom;
  const n = 2 ** z;
  const x = Math.min(n - 1, Math.max(0, Math.floor(((center[0] + 180) / 360) * n)));
  const latRad = (center[1] * Math.PI) / 180;
  const y = Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n)));
  const url = resolveLocalUrl(`data/dem/${z}/${x}/${y}.webp`);
  try {
    const res = await fetch(url);
    if (!res.ok) {
      return { available: false, elevation: 0, reason: `Tesela local de relieve no disponible (z${z}, HTTP ${res.status})` };
    }
    const elev = await sampleTerrariumElevation(await res.arrayBuffer());
    if (elev === null || !Number.isFinite(elev)) {
      return { available: false, elevation: 0, reason: 'La tesela de relieve no es un Terrarium legible' };
    }
    demConfig = { bbox, spec, fallbackElevation: elev };
    return { available: true, elevation: elev };
  } catch (err) {
    return { available: false, elevation: 0, reason: err instanceof Error ? err.message : 'Error leyendo relieve local' };
  }
}

export function buildDemSource(spec: DemSpec): RasterDEMSourceSpecification {
  return {
    type: 'raster-dem',
    tiles: [`${DEM_PROTOCOL}://{z}/{x}/{y}.png`],
    minzoom: spec.minzoom,
    maxzoom: spec.maxzoom,
    tileSize: 256,
    encoding: 'terrarium',
  };
}

export async function probePmtiles(url: string): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-63' },
      signal: controller.signal,
    });
    if (!res.ok) {
      controller.abort();
      return { ok: false, reason: `Archivo vectorial no disponible (HTTP ${res.status})` };
    }
    let magicOk = true;
    if (res.body) {
      const reader = res.body.getReader();
      const first = await reader.read();
      const bytes = first.value;
      if (bytes && bytes.length >= 7) {
        const magic = Array.from(bytes.slice(0, 7)).map((b) => String.fromCharCode(b)).join('');
        magicOk = magic === 'PMTiles';
      }
      await reader.cancel().catch(() => undefined);
    }
    controller.abort();
    if (!magicOk) return { ok: false, reason: 'El archivo city.pmtiles no tiene cabecera PMTiles válida' };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'No se pudo leer city.pmtiles' };
  } finally {
    clearTimeout(timer);
  }
}
