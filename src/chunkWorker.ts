/**
 * Module Web Worker de streaming: fetch PMTiles, decodifica MVT, fusiona dueños
 * sin solape entre teselas y construye geometría pura; transfiere typed arrays.
 */
import type { PMTiles } from 'pmtiles';
import { openArchive } from './archive';
import { buildGeometryData, buildUseStyleMap } from './districtGeometry';
import {
  CITY_CHUNK_ZOOM,
  CITY_NEIGHBOR_RADIUS,
  CHUNK_CLOCK_ID,
  buildTileFragments,
  computeOwnedBuildings,
  decodeMvtBuildings,
  makeChunkKey,
  type ChunkLod,
  type ChunkWorkerInboundMessage,
  type ChunkWorkerOutboundMessage,
  type DecodedBuildingTile,
  type FinishDescriptorLite,
  type NeighborhoodFragments,
  type TileCoord,
} from './chunkMath';

interface WorkerContext {
  postMessage: (message: ChunkWorkerOutboundMessage, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent<ChunkWorkerInboundMessage>) => void) | null;
  close?: () => void;
}

const ctx = self as unknown as WorkerContext;

let archive: PMTiles | null = null;
let archiveUrl = '';
let origin: [number, number] = [-98.7318009, 20.1275717];
let excludedIds = new Set<number>([CHUNK_CLOCK_ID]);
let wallCount = 10;
let roofCount = 5;
let wallFinishes: FinishDescriptorLite[] = [];
let roofFinishes: FinishDescriptorLite[] = [];
let useById: ReadonlyMap<number, number> | undefined;

const MAX_SETTLED_TILES = 96;
let cacheClock = 1;
const settledTiles = new Map<string, { tile: DecodedBuildingTile; used: number }>();
const pendingTiles = new Map<string, { controller: AbortController; refs: number; done: boolean; promise: Promise<DecodedBuildingTile> }>();

const EMPTY_TILE: DecodedBuildingTile = { extent: 4096, features: [] };

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function yieldToWorker(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function decompressIfGzip(bytes: ArrayBuffer): Promise<Uint8Array> {
  const u8 = new Uint8Array(bytes);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  return u8;
}

function pruneSettledCache(): void {
  while (settledTiles.size > MAX_SETTLED_TILES) {
    const oldestKey = settledTiles.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    settledTiles.delete(oldestKey);
  }
}

function acquireTile(z: number, x: number, y: number, jobSignal: AbortSignal): Promise<DecodedBuildingTile> {
  const key = makeChunkKey(x, y, z);
  if (jobSignal.aborted) return Promise.reject(new DOMException('AbortError', 'AbortError'));

  const cached = settledTiles.get(key);
  if (cached) {
    cached.used = cacheClock++;
    settledTiles.delete(key);
    settledTiles.set(key, cached);
    return Promise.resolve(cached.tile);
  }

  let entry = pendingTiles.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: { controller: AbortController; refs: number; done: boolean; promise: Promise<DecodedBuildingTile> } = {
      controller,
      refs: 0,
      done: false,
      promise: Promise.resolve(EMPTY_TILE),
    };
    created.promise = (async () => {
      try {
        if (!archive) throw new Error('PMTiles no inicializado en worker');
        const arch = archive;
        const res = await arch.getZxy(z, x, y, controller.signal);
        let decoded: DecodedBuildingTile = EMPTY_TILE;
        if (res && res.data) {
          const raw = await decompressIfGzip(res.data);
          decoded = decodeMvtBuildings(raw);
        }
        if (archive === arch) {
          settledTiles.set(key, { tile: decoded, used: cacheClock++ });
          pruneSettledCache();
        }
        return decoded;
      } finally {
        created.done = true;
        pendingTiles.delete(key);
      }
    })();
    entry = created;
    pendingTiles.set(key, entry);
    void entry.promise.catch(() => undefined);
  }

  entry.refs++;
  const tracked = entry;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    tracked.refs--;
    if (tracked.refs <= 0 && !tracked.done) tracked.controller.abort();
  };

  return new Promise<DecodedBuildingTile>((resolve, reject) => {
    const onAbort = () => {
      release();
      jobSignal.removeEventListener('abort', onAbort);
      reject(new DOMException('AbortError', 'AbortError'));
    };
    jobSignal.addEventListener('abort', onAbort, { once: true });
    entry!.promise.then(
      (tile) => {
        jobSignal.removeEventListener('abort', onAbort);
        if (jobSignal.aborted) {
          release();
          reject(new DOMException('AbortError', 'AbortError'));
          return;
        }
        release();
        resolve(tile);
      },
      (err) => {
        jobSignal.removeEventListener('abort', onAbort);
        release();
        reject(err);
      },
    );
  });
}

interface Job {
  requestId: number;
  key: string;
  z: number;
  x: number;
  y: number;
  lod: ChunkLod;
  controller: AbortController;
}

const jobs = new Map<number, Job>();

function post(msg: ChunkWorkerOutboundMessage, transfer?: Transferable[]): void {
  ctx.postMessage(msg, transfer);
}

async function runBuild(job: Job): Promise<void> {
  const { requestId, key, z, x, y, lod } = job;
  const signal = job.controller.signal;
  const finishCancelled = () => {
    post({ type: 'cancelled', requestId, key });
  };

  try {
    if (!archive) throw new Error('Worker sin configuración init');
    const center: TileCoord = { z, x, y };
    const coords: TileCoord[] = [{ z, x, y }];
    for (let dy = -CITY_NEIGHBOR_RADIUS; dy <= CITY_NEIGHBOR_RADIUS; dy++) {
      for (let dx = -CITY_NEIGHBOR_RADIUS; dx <= CITY_NEIGHBOR_RADIUS; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        const n = 2 ** z;
        if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
        coords.push({ z, x: nx, y: ny });
      }
    }

    // 1) Fetch + decode (compartido entre chunks con ref-count abort).
    const decodedTiles = await Promise.all(coords.map((c) => acquireTile(c.z, c.x, c.y, signal)));
    if (signal.aborted) { finishCancelled(); return; }
    await yieldToWorker();
    if (signal.aborted) { finishCancelled(); return; }

    // 2) Recorte a cuadrado exacto de cada tesela y agrupación por dueño.
    const centerById = buildTileFragments(center, decodedTiles[0], origin, excludedIds);
    const neighborhood: NeighborhoodFragments[] = [];
    for (let i = 1; i < coords.length; i++) {
      if (signal.aborted) { finishCancelled(); return; }
      const byId = buildTileFragments(coords[i], decodedTiles[i], origin, excludedIds);
      neighborhood.push({ tile: coords[i], byId });
    }
    const owned = computeOwnedBuildings(center, centerById, neighborhood, excludedIds);
    await yieldToWorker();
    if (signal.aborted) { finishCancelled(); return; }

    // 3) Geometría pura con LOD (near: pretiles+props; far: muros+losas planas).
    const near = lod === 'near';
    const built = buildGeometryData(
      { origin, buildings: owned },
      wallCount,
      roofCount,
      {
        detail: near,
        includeShadow: false,
        excludeIds: excludedIds,
        roofLift: 0.08,
        wallOutset: 0.06,
        minHeight: 2.6,
        wallFinishes,
        roofFinishes,
        useById,
      },
    );
    if (signal.aborted) { finishCancelled(); return; }

    const transfer: Transferable[] = [];
    const addDataBuffers = (d: { positions: Float32Array; normals: Float32Array; uvs: Float32Array; colors: Float32Array; indices: Uint32Array }) => {
      transfer.push(d.positions.buffer, d.normals.buffer, d.uvs.buffer, d.colors.buffer, d.indices.buffer);
    };
    for (const w of built.walls) addDataBuffers(w.data);
    for (const r of built.roofs) addDataBuffers(r.data);
    if (built.props) addDataBuffers(built.props);

    post(
      {
        type: 'chunk',
        requestId,
        key,
        z,
        x,
        y,
        lod,
        origin: [...origin] as [number, number],
        walls: built.walls,
        roofs: built.roofs,
        props: built.props,
        buildings: built.buildings,
        coveredIds: built.coveredIds.filter((id) => !excludedIds.has(id) && id !== CHUNK_CLOCK_ID),
        triangleCount: built.triangleCount,
        bounds: built.bounds,
      },
      transfer,
    );
  } catch (err) {
    if (isAbortError(err, signal)) {
      finishCancelled();
    } else {
      post({
        type: 'error',
        requestId,
        key,
        message: err instanceof Error ? err.message : String(err),
        cancelled: false,
      });
    }
  } finally {
    jobs.delete(requestId);
  }
}

ctx.onmessage = (ev: MessageEvent<ChunkWorkerInboundMessage>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    if (archiveUrl !== msg.pmtilesUrl || !archive) {
      archive = openArchive(msg.pmtilesUrl);
      archiveUrl = msg.pmtilesUrl;
      settledTiles.clear();
      pendingTiles.clear();
    }
    origin = [...msg.origin] as [number, number];
    excludedIds = new Set(msg.excludedIds.filter((id) => Number.isInteger(id)));
    excludedIds.add(CHUNK_CLOCK_ID);
    wallCount = Math.max(1, msg.wallCount);
    roofCount = Math.max(1, msg.roofCount);
    wallFinishes = msg.wallFinishes ?? [];
    roofFinishes = msg.roofFinishes ?? [];
    useById = msg.usos ? buildUseStyleMap(msg.usos) : undefined;
    return;
  }
  if (msg.type === 'build') {
    const prev = jobs.get(msg.requestId);
    if (prev) prev.controller.abort();
    const controller = new AbortController();
    const key = makeChunkKey(msg.x, msg.y, msg.z || CITY_CHUNK_ZOOM);
    const job: Job = {
      requestId: msg.requestId,
      key,
      z: msg.z || CITY_CHUNK_ZOOM,
      x: msg.x,
      y: msg.y,
      lod: msg.lod,
      controller,
    };
    jobs.set(msg.requestId, job);
    void runBuild(job);
    return;
  }
  if (msg.type === 'cancel') {
    if (msg.requestId !== undefined) {
      jobs.get(msg.requestId)?.controller.abort();
    }
    if (msg.keys && msg.keys.length > 0) {
      const set = new Set(msg.keys);
      for (const job of jobs.values()) {
        if (set.has(job.key)) job.controller.abort();
      }
    }
    return;
  }
  if (msg.type === 'dispose') {
    for (const job of jobs.values()) job.controller.abort();
    jobs.clear();
    settledTiles.clear();
    pendingTiles.clear();
    ctx.close?.();
  }
};
