import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import type {
  BufferAttribute,
  BufferGeometry,
  Group,
  Material,
  Mesh,
  Scene,
} from 'three';
import { resolveLocalUrl, sharedJson } from './data';
import { loadUses, SharedFacadeRuntime, type FinishesBundle } from './district';
import {
  lngLatToLocalMeters,
  pointInFootprint,
  type DistrictBuildingMeta,
  type FinishDescriptor,
  type GeometryData,
} from './districtGeometry';
import {
  CITY_CHUNK_ZOOM,
  CITY_MAX_CHUNKS,
  CITY_MIN_ZOOM,
  CITY_NEAR_RADIUS_M,
  CHUNK_CLOCK_ID,
  DEFAULT_CHUNK_ORIGIN,
  ChunkStreamPlanner,
  selectCameraTiles,
  type ChunkLod,
  type ChunkWorkerBuildMessage,
  type ChunkWorkerInboundMessage,
  type ChunkWorkerOutboundMessage,
} from './chunkMath';

export const CITY_CHUNKS_LAYER_ID = 'city-chunks-3d';
export const CITY_CHUNKS_PMTILES_REL = 'data/city.pmtiles';
const RESTORE_HARD_TIMEOUT_MS = 4000;
// Con la cámara en movimiento se asienta poco por cuadro; quieta, se termina pronto de texturizar.
const ELEV_BATCH_MOVING = { queries: 96, ms: 1.8 };
const ELEV_BATCH_STILL = { queries: 1200, ms: 10 };

type ThreeNS = typeof import('three');

export interface CityChunksLayerCallbacks {
  /** MapLibre debe sincronizar el filtro de buildings-3d (urgent = restauración). */
  onHiddenIdsChange?: (urgent: boolean) => void;
}

export interface CityChunksLayerOptions {
  pmtilesUrl?: string;
  origin?: [number, number];
  excludedIds?: Iterable<number>;
  targetCount?: number;
  nearRadiusM?: number;
  maxTriangles?: number;
  /** Inyección opcional para pruebas sin Web Worker real. */
  workerFactory?: () => Worker;
}

interface ChunkBundle {
  key: string;
  requestId: number;
  lod: ChunkLod;
  meshes: Mesh[];
  geometries: BufferGeometry[];
  attrByKey: Map<string, BufferAttribute>;
  buildings: DistrictBuildingMeta[];
  coveredIds: number[];
  triangleCount: number;
  bounds: { minEast: number; maxEast: number; minNorth: number; maxNorth: number };
  groupAdded: boolean;
  renderedOnce: boolean;
  elevOffsets: Float64Array;
  elevKnown: Float64Array;
  elevCheckedGen: Int32Array;
  initialCursor: number;
  refineCursor: number;
  inRefineQueue: boolean;
  upgradeRequestId: number | null;
}

interface ReadyItem {
  key: string;
  payload: ChunkWorkerOutboundMessage & { type: 'chunk' };
}

interface EvictWait {
  since: number;
  startFilterVersion: number;
  appliedAt: number | null;
  sawIdle: boolean;
}

export function extractBuildingIds(raw: unknown): number[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = (raw as { buildings?: unknown }).buildings;
  if (!Array.isArray(list)) return [];
  const set = new Set<number>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id === 'number' && Number.isInteger(id)) set.add(id);
  }
  return [...set].sort((a, b) => a - b);
}

let cachedExcludedPromise: Promise<number[]> | null = null;
function loadCentroExcludedIds(): Promise<number[]> {
  if (!cachedExcludedPromise) {
    cachedExcludedPromise = sharedJson('data/centro.json')
      .then((raw) => extractBuildingIds(raw))
      .catch((err) => {
        cachedExcludedPromise = null;
        throw err;
      });
  }
  return cachedExcludedPromise;
}

function spanKey(kind: string, bucket: number): string {
  if (kind === 'wall') return `wall:${bucket}`;
  if (kind === 'roof') return `roof:${bucket}`;
  return kind;
}

/**
 * Capa de streaming de fachadas texturizadas para toda la ciudad (z16, zoom>=16, 3D).
 * Comparte materiales createFinishes y WebGLRenderer con District3DLayer.
 */
export class CityChunksLayer implements CustomLayerInterface {
  readonly id = CITY_CHUNKS_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private cb: CityChunksLayerCallbacks;
  private opts: CityChunksLayerOptions;
  private origin: [number, number];
  private planner: ChunkStreamPlanner;
  private readonly neverHideSet: Set<number>;

  private three: ThreeNS | null = null;
  private shared: SharedFacadeRuntime | null = null;
  private sharedReleased = false;
  private finishes: FinishesBundle | null = null;
  private scene: Scene | null = null;
  private group: Group | null = null;
  private glContext: WebGLRenderingContext | null = null;

  private worker: Worker | null = null;
  private nextRequestId = 1;
  private pendingLoads = new Map<number, { key: string }>();
  private upgradeLoads = new Map<number, { key: string }>();
  private retryAfter = new Map<string, number>();
  private readyQueue: ReadyItem[] = [];
  private upgradeQueue: ReadyItem[] = [];

  private bundles = new Map<string, ChunkBundle>();
  private disposeQueue: BufferGeometry[] = [];
  private evictWait = new Map<string, EvictWait>();
  private refineQueue: string[] = [];

  private detailEnabled = true;
  private mode3d = true;
  private ready = false;
  private disposed = false;
  private listenersAttached = false;
  private terrainGen = 1;
  private filterApplyCounter = 0;
  private appliedHiddenSet = new Set<number>();
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedHiddenRef: number[] = [];

  constructor(
    map: MaplibreMap,
    mercatorCoordinate: typeof MercatorCoordinate,
    cb: CityChunksLayerCallbacks = {},
    opts: CityChunksLayerOptions = {},
  ) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
    this.cb = cb;
    this.opts = opts;
    this.origin = opts.origin ? [...opts.origin] as [number, number] : [...DEFAULT_CHUNK_ORIGIN] as [number, number];
    const never = new Set<number>([CHUNK_CLOCK_ID, ...(opts.excludedIds ?? [])]);
    this.neverHideSet = never;
    this.planner = new ChunkStreamPlanner({
      targetCount: opts.targetCount,
      nearRadiusM: opts.nearRadiusM,
      maxTriangles: opts.maxTriangles,
      neverHideIds: never,
    });
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.glContext = gl;
    this.attachListeners();
    void this.ensureReady();
  }

  onRemove(): void {
    this.dispose();
  }

  private attachListeners(): void {
    if (this.listenersAttached) return;
    this.map.on('move', this.handleMoveEvent);
    this.map.on('moveend', this.handleMoveEvent);
    this.map.on('idle', this.handleIdleEvent);
    this.map.on('terrain', this.handleTerrainEvent);
    this.listenersAttached = true;
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    this.map.off('move', this.handleMoveEvent);
    this.map.off('moveend', this.handleMoveEvent);
    this.map.off('idle', this.handleIdleEvent);
    this.map.off('terrain', this.handleTerrainEvent);
    this.listenersAttached = false;
  }

  private handleMoveEvent = (): void => {
    this.handleCameraChange();
  };

  private handleIdleEvent = (): void => {
    this.handleIdle();
  };

  private handleTerrainEvent = (): void => {
    this.handleTerrainChange();
  };

  setDetailEnabled(enabled: boolean): void {
    if (this.detailEnabled === Boolean(enabled)) return;
    this.detailEnabled = Boolean(enabled);
    this.refreshCameraPlan();
    if (!this.detailEnabled) this.syncFilterCallback(true);
  }

  setMode3D(is3d: boolean): void {
    if (this.mode3d === Boolean(is3d)) return;
    this.mode3d = Boolean(is3d);
    this.refreshCameraPlan();
    if (!this.mode3d) this.syncFilterCallback(true);
  }

  handleCameraChange(): void {
    this.refreshCameraPlan();
  }

  retryIfFailed(): void {
    if (this.disposed) return;
    this.retryAfter.clear();
    this.refreshCameraPlan();
    this.map.triggerRepaint();
  }

  isActive(): boolean {
    return Boolean(
      this.detailEnabled &&
      this.mode3d &&
      Number.isFinite(this.map.getZoom()) &&
      this.map.getZoom() >= CITY_MIN_ZOOM,
    );
  }

  /** Arreglo estable (cache por versión): solo IDs de chunks dibujados y visibles. */
  getHiddenIds(): readonly number[] {
    const next = this.planner.getHiddenIds();
    if (next === this.cachedHiddenRef) return this.cachedHiddenRef;
    this.cachedHiddenRef = next;
    return next;
  }

  getRenderState(): { ready: boolean; active: boolean; uploadedChunks: number; hiddenCount: number; triangles: number } {
    return {
      ready: this.ready,
      active: this.isActive(),
      uploadedChunks: this.planner.gpuChunkCount,
      hiddenCount: this.getHiddenIds().length,
      triangles: this.planner.totalTriangles,
    };
  }

  /** Llamado por map.ts tras cada map.setFilter('buildings-3d', ...). */
  notifyFilterApplied(appliedHiddenIds: readonly number[]): void {
    if (this.disposed) return;
    this.filterApplyCounter++;
    this.appliedHiddenSet = new Set(appliedHiddenIds);
    const now = performance.now();
    for (const [key, w] of this.evictWait) {
      if (w.appliedAt !== null || w.startFilterVersion >= this.filterApplyCounter) continue;
      const b = this.bundles.get(key);
      if (!b) { w.appliedAt = now; continue; }
      let stillHidden = false;
      for (const id of b.coveredIds) {
        if (this.appliedHiddenSet.has(id)) { stillHidden = true; break; }
      }
      if (!stillHidden) w.appliedAt = now;
    }
  }

  /** Punto-en-polígono para conservar popups en edificios cuya extrusión plana se ocultó. */
  hitTest(lngLat: [number, number]): { id: number; h: number; source: string } | null {
    if (this.bundles.size === 0) return null;
    const [east, north] = lngLatToLocalMeters(lngLat[0], lngLat[1], this.origin);
    for (const bundle of this.bundles.values()) {
      if (!bundle.groupAdded) continue;
      const bd = bundle.bounds;
      if (east < bd.minEast - 1 || east > bd.maxEast + 1 || north < bd.minNorth - 1 || north > bd.maxNorth + 1) continue;
      for (const b of bundle.buildings) {
        if (east < b.minEast - 0.4 || east > b.maxEast + 0.4 || north < b.minNorth - 0.4 || north > b.maxNorth + 0.4) continue;
        const polys = b.polygons && b.polygons.length > 0 ? b.polygons : [b.rings];
        for (const poly of polys) {
          if (pointInFootprint(east, north, poly)) return { id: b.id, h: b.h, source: b.source };
        }
      }
    }
    return null;
  }

  private syncFilterCallback(urgent: boolean): void {
    this.cb.onHiddenIdsChange?.(urgent);
  }

  private async ensureReady(): Promise<void> {
    try {
      const finishesDescModule = import('./finishes');
      const [threeMod, finishesMod, rawIds, uses] = await Promise.all([
        import('three'),
        finishesDescModule,
        loadCentroExcludedIds().catch(() => [] as number[]),
        loadUses(),
      ]);
      if (this.disposed) return;

      const shared = SharedFacadeRuntime.acquire(this.map, threeMod, finishesMod.createFinishes);
      const finishes = await shared.getFinishes();
      if (this.disposed) {
        shared.release();
        return;
      }
      this.shared = shared;
      this.sharedReleased = false;
      this.three = threeMod;
      this.finishes = finishes;

      const excluded = new Set<number>(this.opts.excludedIds ?? []);
      for (const id of rawIds) excluded.add(id);
      excluded.add(CHUNK_CLOCK_ID);
      for (const id of excluded) this.neverHideSet.add(id);

      const scene = new threeMod.Scene();
      const group = new threeMod.Group();
      group.matrixAutoUpdate = false;
      scene.add(group);
      const hemi = new threeMod.HemisphereLight(0xfdf5e8, 0xb8ab94, 1.55);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 1.75);
      sun.position.set(-70, 95, 38);
      sun.castShadow = false;
      const fill = new threeMod.DirectionalLight(0xf6f1e8, 1.0);
      fill.position.set(60, 42, -55);
      fill.castShadow = false;
      scene.add(hemi, sun, fill);
      this.scene = scene;
      this.group = group;

      const descOf = (m: { name?: string; userData?: Record<string, unknown> }): FinishDescriptor => ({
        name: m.name || undefined,
        finish: typeof m.userData?.finish === 'string' ? m.userData.finish : undefined,
      });
      const worker = this.opts.workerFactory
        ? this.opts.workerFactory()
        : new Worker(new URL('./chunkWorker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      worker.onmessage = (ev: MessageEvent<ChunkWorkerOutboundMessage>) => this.onWorkerMessage(ev.data);
      const initMsg: ChunkWorkerInboundMessage = {
        type: 'init',
        pmtilesUrl: this.opts.pmtilesUrl ?? resolveLocalUrl(CITY_CHUNKS_PMTILES_REL),
        origin: [...this.origin] as [number, number],
        excludedIds: [...excluded].sort((a, b) => a - b),
        wallCount: finishes.walls.length,
        roofCount: finishes.roofs.length,
        wallFinishes: finishes.walls.map(descOf),
        roofFinishes: finishes.roofs.map(descOf),
        usos: uses,
      };
      worker.postMessage(initMsg);

      this.ready = true;
      this.refreshCameraPlan();
      this.map.triggerRepaint();
    } catch (err) {
      console.warn('[atlas] CityChunks no disponible; se conservan extrusiones planas:', err instanceof Error ? err.message : err);
    }
  }

  private startLoad(key: string, x: number, y: number, lod: ChunkLod, distM: number, now: number): void {
    const worker = this.worker;
    if (!worker || this.disposed) return;
    if (this.planner.getRecord(key)) return;
    if (this.planner.aliveCount >= CITY_MAX_CHUNKS) return;
    const requestId = this.nextRequestId++;
    if (!this.planner.noteLoadStarted(key, x, y, requestId, lod, distM, now)) return;
    this.pendingLoads.set(requestId, { key });
    const msg: ChunkWorkerBuildMessage = { type: 'build', requestId, z: CITY_CHUNK_ZOOM, x, y, lod };
    worker.postMessage(msg);
  }

  private cancelLoadByRequestId(requestId: number): void {
    const pending = this.pendingLoads.get(requestId);
    if (!pending) return;
    this.pendingLoads.delete(requestId);
    this.worker?.postMessage({ type: 'cancel', requestId } satisfies ChunkWorkerInboundMessage);
  }

  private cancelUpgradeByRequestId(requestId: number): void {
    const info = this.upgradeLoads.get(requestId);
    if (!info) return;
    this.upgradeLoads.delete(requestId);
    this.worker?.postMessage({ type: 'cancel', requestId } satisfies ChunkWorkerInboundMessage);
  }

  private refreshCameraPlan(): void {
    if (this.disposed || !this.map) return;
    const enabled = this.isActive();
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    const b = this.map.getBounds();
    const bounds: [number, number, number, number] | null = b
      ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]
      : null;
    const candidates = enabled && Number.isFinite(zoom)
      ? selectCameraTiles([center.lng, center.lat], bounds, CITY_MAX_CHUNKS, CITY_CHUNK_ZOOM)
      : [];
    const now = performance.now();
    let starts = this.planner.setViewport(candidates, enabled, now);

    let needRepaint = false;
    let hiddenChanged = false;
    let freedLoads = 0;

    // Cancelar cargas cuya tesela salió del conjunto deseado: libera slots y aborta red/build.
    for (const r of this.planner.listRecords()) {
      if (r.phase === 'loading' && !this.planner.isDesired(r.key)) {
        const ev = this.planner.evict(r.key);
        if (ev.requestId !== null) this.cancelLoadByRequestId(ev.requestId);
        freedLoads++;
        needRepaint = true;
      } else if (r.phase === 'ready' && !this.planner.isDesired(r.key)) {
        this.planner.evict(r.key);
        this.readyQueue = this.readyQueue.filter((it) => it.key !== r.key);
      } else if (r.phase === 'evicting' && this.planner.isDesired(r.key)) {
        if (this.planner.reactivate(r.key, now)) {
          this.evictWait.delete(r.key);
          hiddenChanged = true;
        }
      } else if (r.phase === 'active' && !this.planner.isDesired(r.key)) {
        this.startEviction(r.key, now);
        needRepaint = true;
        hiddenChanged = true;
      } else if ((r.phase === 'preparing') && !this.planner.isDesired(r.key)) {
        this.startEviction(r.key, now);
        needRepaint = true;
      }
    }

    if (freedLoads > 0 && enabled) {
      starts = this.planner.setViewport(candidates, enabled, now);
    }

    // Iniciar cargas nuevas (respeta backoff de fallos).
    for (const s of starts) {
      const until = this.retryAfter.get(s.key) ?? 0;
      if (until > now) continue;
      this.startLoad(s.key, s.x, s.y, s.lod, s.distM, now);
      needRepaint = true;
    }

    // Upgrades far->near cuando el chunk ya visible está ahora cerca (sin apagar el far).
    for (const r of this.planner.listRecords()) {
      if (r.phase !== 'active' || r.lod !== 'far' || !this.planner.isDesired(r.key)) continue;
      const bundle = this.bundles.get(r.key);
      if (!bundle || bundle.upgradeRequestId !== null || !this.worker) continue;
      if (r.distanceM > (this.opts.nearRadiusM ?? CITY_NEAR_RADIUS_M)) continue;
      const requestId = this.nextRequestId++;
      bundle.upgradeRequestId = requestId;
      this.upgradeLoads.set(requestId, { key: r.key });
      this.worker.postMessage({
        type: 'build',
        requestId,
        z: CITY_CHUNK_ZOOM,
        x: r.x,
        y: r.y,
        lod: 'near' as ChunkLod,
      } satisfies ChunkWorkerBuildMessage);
    }

    if (hiddenChanged) this.syncFilterCallback(true);
    if (needRepaint) this.map.triggerRepaint();
  }

  private startEviction(key: string, now: number): void {
    const r = this.planner.getRecord(key);
    if (!r) return;
    const bundle = this.bundles.get(key);
    if (bundle?.upgradeRequestId !== null && bundle?.upgradeRequestId !== undefined) {
      this.cancelUpgradeByRequestId(bundle.upgradeRequestId);
      bundle.upgradeRequestId = null;
    }
    const result = this.planner.evict(key);
    if (result.immediate) {
      if (result.requestId !== null) this.cancelLoadByRequestId(result.requestId);
      this.readyQueue = this.readyQueue.filter((it) => it.key !== key);
      this.upgradeQueue = this.upgradeQueue.filter((it) => it.key !== key);
      const b = this.bundles.get(key);
      if (b) {
        this.removeBundleFromScene(b);
        this.bundles.delete(key);
        for (const g of b.geometries) this.disposeQueue.push(g);
      }
      return;
    }
    if (!this.evictWait.has(key)) {
      this.evictWait.set(key, {
        since: now,
        startFilterVersion: this.filterApplyCounter,
        appliedAt: null,
        sawIdle: false,
      });
      this.scheduleRestoreKick();
      this.syncFilterCallback(true);
    }
  }

  private scheduleRestoreKick(): void {
    if (this.restoreTimer !== null || this.disposed) return;
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      if (this.disposed || this.evictWait.size === 0) return;
      const now = performance.now();
      for (const w of this.evictWait.values()) {
        if (w.appliedAt !== null && now - w.appliedAt >= 140) w.sawIdle = true;
      }
      this.map.triggerRepaint();
      if (this.evictWait.size > 0) this.scheduleRestoreKick();
    }, 180);
  }

  private handleIdle(): void {
    if (this.disposed) return;
    let repaint = false;
    for (const w of this.evictWait.values()) {
      if (w.appliedAt !== null && !w.sawIdle) {
        w.sawIdle = true;
        repaint = true;
      }
    }
    // Las cotas que falten se vuelven a leer con el evento 'terrain', que map.ts emite al llegar relieve.
    // Reintentarlas aquí repintaba sin fin: los edificios fuera del relieve nunca tienen cota.
    if (repaint || (this.map.getTerrain() && this.refineQueue.length > 0)) this.map.triggerRepaint();
  }

  private handleTerrainChange(): void {
    if (this.disposed) return;
    this.terrainGen++;
    this.refineQueue = [];
    for (const [key, b] of this.bundles) {
      b.inRefineQueue = false;
      if (b.groupAdded) this.enqueueRefine(key, b);
    }
    this.map.triggerRepaint();
  }

  private enqueueRefine(key: string, b: ChunkBundle): void {
    if (b.inRefineQueue || this.refineQueue.includes(key)) return;
    b.inRefineQueue = true;
    this.refineQueue.push(key);
  }

  private onWorkerMessage(msg: ChunkWorkerOutboundMessage): void {
    if (this.disposed) return;
    if (msg.type === 'chunk') {
      this.pendingLoads.delete(msg.requestId);
      const upKey = this.upgradeLoads.get(msg.requestId);
      if (upKey) {
        this.upgradeLoads.delete(msg.requestId);
        const r = this.planner.getRecord(upKey.key);
        const bundle = this.bundles.get(upKey.key);
        if (bundle && bundle.upgradeRequestId === msg.requestId) bundle.upgradeRequestId = null;
        if (r && r.phase === 'active' && r.lod === 'far' && this.planner.isDesired(r.key)) {
          this.upgradeQueue.push({ key: upKey.key, payload: msg });
          this.map.triggerRepaint();
        }
        return;
      }

      const r = this.planner.getRecord(msg.key);
      const covered = msg.coveredIds.filter((id) => Number.isInteger(id) && id !== CHUNK_CLOCK_ID);
      if (!r || !this.planner.isDesired(msg.key)) {
        this.planner.noteLoadFailed(msg.key, msg.requestId);
        return;
      }
      const ok = this.planner.noteLoadResult(msg.key, msg.requestId, msg.triangleCount, covered);
      if (!ok) return;
      this.readyQueue.push({ key: msg.key, payload: { ...msg, coveredIds: covered } });
      this.map.triggerRepaint();
      return;
    }

    if (msg.type === 'cancelled') {
      this.pendingLoads.delete(msg.requestId);
      this.upgradeLoads.delete(msg.requestId);
      this.planner.noteLoadFailed(msg.key, msg.requestId);
      this.refreshCameraPlan();
      return;
    }

    if (msg.type === 'error') {
      this.pendingLoads.delete(msg.requestId);
      const up = this.upgradeLoads.get(msg.requestId);
      if (up) {
        this.upgradeLoads.delete(msg.requestId);
        const b = this.bundles.get(up.key);
        if (b && b.upgradeRequestId === msg.requestId) b.upgradeRequestId = null;
      }
      const failed = this.planner.noteLoadFailed(msg.key, msg.requestId);
      if (failed && !msg.cancelled) {
        this.retryAfter.set(msg.key, performance.now() + 6000);
        if (!this.disposed) this.cb.onHiddenIdsChange?.(true);
      }
    }
  }

  private buildMeshesFromPayload(
    payload: ReadyItem['payload'],
  ): Pick<ChunkBundle, 'meshes' | 'geometries' | 'attrByKey'> {
    const three = this.three!;
    const finishes = this.finishes!;
    const shared = this.shared!;
    const meshes: Mesh[] = [];
    const geometries: BufferGeometry[] = [];
    const attrByKey = new Map<string, BufferAttribute>();

    const makeGeom = (d: GeometryData, key: string): BufferGeometry => {
      const g = new three.BufferGeometry();
      g.setAttribute('position', new three.BufferAttribute(d.positions, 3));
      g.setAttribute('normal', new three.BufferAttribute(d.normals, 3));
      g.setAttribute('uv', new three.BufferAttribute(d.uvs, 2));
      g.setAttribute('color', new three.BufferAttribute(d.colors, d.colorSize));
      g.setIndex(new three.BufferAttribute(d.indices, 1));
      attrByKey.set(key, g.getAttribute('position') as BufferAttribute);
      geometries.push(g);
      return g;
    };

    const addMesh = (g: BufferGeometry, mat: Material) => {
      const m = new three.Mesh(g, mat);
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      meshes.push(m);
    };

    for (const w of payload.walls) {
      const mat = finishes.walls[w.bucket];
      if (mat) addMesh(makeGeom(w.data, `wall:${w.bucket}`), mat);
    }
    for (const r of payload.roofs) {
      const mat = finishes.roofs[r.bucket];
      if (mat) addMesh(makeGeom(r.data, `roof:${r.bucket}`), mat);
    }
    if (payload.props) {
      addMesh(makeGeom(payload.props, 'props'), shared.getPropsMaterial());
    }
    return { meshes, geometries, attrByKey };
  }

  private removeBundleFromScene(bundle: ChunkBundle): void {
    if (bundle.groupAdded && this.group) {
      for (const m of bundle.meshes) this.group.remove(m);
    }
    bundle.groupAdded = false;
  }

  private addBundleToScene(bundle: ChunkBundle): void {
    if (bundle.groupAdded || !this.group) return;
    for (const m of bundle.meshes) this.group.add(m);
    bundle.groupAdded = true;
    this.planner.noteRevealed(bundle.key);
  }

  private applyBuildingOffsetDelta(
    bundle: ChunkBundle,
    index: number,
    targetOff: number,
    ranges?: Map<BufferAttribute, Array<[number, number]>>,
  ): boolean {
    const prevOff = bundle.elevOffsets[index];
    if (Math.abs(targetOff - prevOff) <= 0.05) return false;
    const delta = targetOff - prevOff;
    const b = bundle.buildings[index];
    for (const s of b.spans) {
      const attr = bundle.attrByKey.get(spanKey(s.kind, s.bucket));
      if (!attr) continue;
      const arr = attr.array as Float32Array;
      const start = s.start * 3;
      const end = (s.start + s.count) * 3;
      for (let k = start + 1; k < end; k += 3) arr[k] += delta;
      if (ranges && bundle.renderedOnce) {
        let list = ranges.get(attr);
        if (!list) { list = []; ranges.set(attr, list); }
        list.push([start, s.count * 3]);
      }
    }
    bundle.elevOffsets[index] = targetOff;
    return true;
  }

  private processElevationBatch(deadlineMs: number, maxQueries: number): boolean {
    if (!this.map || this.bundles.size === 0) return false;
    const terrainOn = Boolean(this.map.getTerrain());
    const lat0Rad = (this.origin[1] * Math.PI) / 180;
    let queries = 0;
    let anyProgress = false;
    let fallbackElev: number | null = null;

    const processOne = (bundle: ChunkBundle, index: number): boolean => {
      const b = bundle.buildings[index];
      let targetElev = 0;
      if (terrainOn) {
        queries++;
        const q = this.map.queryTerrainElevation(b.centroidLngLat);
        // Sin ninguna tesela de relieve MapLibre responde 0: no es una cota real.
        if (q !== null && q > 0) {
          targetElev = q;
          bundle.elevKnown[index] = q;
        } else {
          if (fallbackElev === null) {
            const qo = this.map.queryTerrainElevation(this.origin);
            const qm = this.map.getCenterElevation();
            fallbackElev = qo !== null && Number.isFinite(qo) ? qo : (Number.isFinite(qm) ? qm : 0);
          }
          targetElev = Number.isFinite(bundle.elevKnown[index]) && !Number.isNaN(bundle.elevKnown[index])
            ? bundle.elevKnown[index]
            : fallbackElev;
        }
      }
      bundle.elevCheckedGen[index] = this.terrainGen;
      const cosRatio = Math.cos(lat0Rad) / Math.cos((b.centroidLngLat[1] * Math.PI) / 180);
      const targetOff = terrainOn ? targetElev * cosRatio : 0;
      const changed = this.applyBuildingOffsetDelta(bundle, index, targetOff);
      return changed;
    };

    // 0) Si relieve se apagó durante preparación, no hacen falta queries: revelar ya.
    if (!terrainOn) {
      for (const bundle of this.bundles.values()) {
        if (!bundle.groupAdded) {
          bundle.initialCursor = bundle.buildings.length;
          this.addBundleToScene(bundle);
          anyProgress = true;
        }
      }
    }

    // 1) Primero terminar pasada inicial de chunks aún ocultos bajo la extrusión plana.
    for (const bundle of this.bundles.values()) {
      if (bundle.groupAdded || bundle.initialCursor >= bundle.buildings.length) continue;
      const ranges = new Map<BufferAttribute, Array<[number, number]>>();
      while (
        bundle.initialCursor < bundle.buildings.length &&
        queries < maxQueries &&
        (queries < 16 || performance.now() < deadlineMs)
      ) {
        const idx = bundle.initialCursor++;
        processOne(bundle, idx);
        anyProgress = true;
      }
      for (const [attr, list] of ranges) {
        for (const [start, count] of list) attr.addUpdateRange(start, count);
        attr.needsUpdate = true;
      }
      if (bundle.initialCursor >= bundle.buildings.length) {
        this.addBundleToScene(bundle);
        anyProgress = true;
      }
      // Un solo chunk de preparación por frame para acotar tiempo de CPU principal.
      break;
    }

    // 2) Refinamiento incremental de chunks ya visibles (a lo sumo 1 chunk por frame).
    if (queries === 0 || (performance.now() < deadlineMs && queries < maxQueries)) {
      while (this.refineQueue.length > 0) {
        const key = this.refineQueue[0];
        const bundle = this.bundles.get(key);
        if (!bundle || !bundle.groupAdded) {
          this.refineQueue.shift();
          if (bundle) bundle.inRefineQueue = false;
          continue;
        }
        const ranges = new Map<BufferAttribute, Array<[number, number]>>();
        const n = bundle.buildings.length;
        let visited = 0;
        let touched = 0;
        while (visited < n && touched < maxQueries && (touched < 12 || performance.now() < deadlineMs)) {
          const idx = bundle.refineCursor % n;
          bundle.refineCursor++;
          visited++;
          if (bundle.elevCheckedGen[idx] === this.terrainGen && (terrainOn || bundle.elevOffsets[idx] === 0)) continue;
          processOne(bundle, idx);
          touched++;
        }
        for (const [attr, list] of ranges) {
          for (const [start, count] of list) attr.addUpdateRange(start, count);
          attr.needsUpdate = true;
        }
        if (touched > 0) anyProgress = true;
        // ¿Quedan pendientes en esta generación?
        let remaining = false;
        for (let i = 0; i < n; i++) {
          if (bundle.elevCheckedGen[i] !== this.terrainGen || (!terrainOn && Math.abs(bundle.elevOffsets[i]) > 0.05)) {
            remaining = true;
            break;
          }
        }
        if (!remaining) {
          this.refineQueue.shift();
          bundle.inRefineQueue = false;
        }
        break;
      }
    }

    return anyProgress;
  }

  private tryUploadOne(now: number): boolean {
    // Limpiar items ya no deseados / no 'ready'.
    for (let i = this.readyQueue.length - 1; i >= 0; i--) {
      const it = this.readyQueue[i];
      const r = this.planner.getRecord(it.key);
      if (!r || r.phase !== 'ready' || !this.planner.isDesired(it.key)) {
        this.readyQueue.splice(i, 1);
        if (r && r.phase === 'ready') this.planner.evict(it.key);
      }
    }
    if (this.readyQueue.length === 0) return false;

    this.readyQueue.sort((a, b) => {
      const ra = this.planner.getRecord(a.key);
      const rb = this.planner.getRecord(b.key);
      return (ra?.distanceM ?? Infinity) - (rb?.distanceM ?? Infinity);
    });

    const protect = new Set<string>([this.readyQueue[0].key]);
    for (let i = 0; i < this.readyQueue.length; i++) {
      const it = this.readyQueue[i];
      const adm = this.planner.tryAdmit(it.key, protect);
      if (!adm.ok) {
        for (const vk of adm.evictKeys) this.startEviction(vk, now);
        continue;
      }
      this.readyQueue.splice(i, 1);
      const built = this.buildMeshesFromPayload(it.payload);
      const n = it.payload.buildings.length;
      const bundle: ChunkBundle = {
        key: it.key,
        requestId: it.payload.requestId,
        lod: it.payload.lod,
        meshes: built.meshes,
        geometries: built.geometries,
        attrByKey: built.attrByKey,
        buildings: it.payload.buildings,
        coveredIds: it.payload.coveredIds,
        triangleCount: it.payload.triangleCount,
        bounds: it.payload.bounds,
        groupAdded: false,
        renderedOnce: false,
        elevOffsets: new Float64Array(n),
        elevKnown: new Float64Array(n).fill(NaN),
        elevCheckedGen: new Int32Array(n).fill(-1),
        initialCursor: 0,
        refineCursor: 0,
        inRefineQueue: false,
        upgradeRequestId: null,
      };
      this.bundles.set(it.key, bundle);
      this.planner.noteUploaded(it.key, bundle.triangleCount, now);
      if (!this.map.getTerrain()) {
        bundle.initialCursor = n;
        this.addBundleToScene(bundle);
      }
      return true;
    }
    return false;
  }

  private tryUpgradeOne(): boolean {
    for (let i = this.upgradeQueue.length - 1; i >= 0; i--) {
      const it = this.upgradeQueue[i];
      const r = this.planner.getRecord(it.key);
      const old = this.bundles.get(it.key);
      if (!r || r.phase !== 'active' || !old || !this.planner.isDesired(it.key)) {
        this.upgradeQueue.splice(i, 1);
      }
    }
    if (this.upgradeQueue.length === 0 || !this.group) return false;
    this.upgradeQueue.sort((a, b) => {
      const ra = this.planner.getRecord(a.key)?.distanceM ?? Infinity;
      const rb = this.planner.getRecord(b.key)?.distanceM ?? Infinity;
      return ra - rb;
    });
    const it = this.upgradeQueue.shift()!;
    const old = this.bundles.get(it.key)!;
    if (old.lod === 'near') return false;

    const built = this.buildMeshesFromPayload(it.payload);
    const n = it.payload.buildings.length;
    const offsets = new Float64Array(n);
    const oldOffsetById = new Map<number, number>();
    for (let i = 0; i < old.buildings.length; i++) oldOffsetById.set(old.buildings[i].id, old.elevOffsets[i]);
    for (let i = 0; i < n; i++) offsets[i] = oldOffsetById.get(it.payload.buildings[i].id) ?? 0;

    const next: ChunkBundle = {
      key: it.key,
      requestId: it.payload.requestId,
      lod: 'near',
      meshes: built.meshes,
      geometries: built.geometries,
      attrByKey: built.attrByKey,
      buildings: it.payload.buildings,
      coveredIds: old.coveredIds,
      triangleCount: it.payload.triangleCount,
      bounds: it.payload.bounds,
      groupAdded: old.groupAdded,
      renderedOnce: old.renderedOnce,
      elevOffsets: new Float64Array(n),
      elevKnown: Float64Array.from(it.payload.buildings.map((b) => {
        const idx = old.buildings.findIndex((ob) => ob.id === b.id);
        return idx >= 0 ? old.elevKnown[idx] : NaN;
      })),
      elevCheckedGen: new Int32Array(n).fill(-1),
      initialCursor: n,
      refineCursor: 0,
      inRefineQueue: false,
      upgradeRequestId: null,
    };
    // Aplicar offset absoluto sobre posiciones base (base parte de 0) antes de subir.
    for (let i = 0; i < n; i++) this.applyBuildingOffsetDelta(next, i, offsets[i]);

    const wasAdded = old.groupAdded;
    this.removeBundleFromScene(old);
    if (wasAdded) for (const m of next.meshes) this.group.add(m);
    this.bundles.set(it.key, next);
    this.enqueueRefine(it.key, next);
    this.planner.noteLodSwap(it.key, next.triangleCount, 'near');
    for (const g of old.geometries) g.dispose();
    return true;
  }

  private finalizeEvictions(now: number): boolean {
    let changed = false;
    for (const [key, w] of this.evictWait) {
      if (w.appliedAt === null) {
        if (now - w.since < RESTORE_HARD_TIMEOUT_MS) continue;
      } else {
        const elapsedApplied = now - w.appliedAt;
        const readyToDrop = w.sawIdle ? elapsedApplied >= 60 : elapsedApplied >= 420;
        if (!readyToDrop && now - w.since < RESTORE_HARD_TIMEOUT_MS) continue;
        const bCheck = this.bundles.get(key);
        if (bCheck && now - w.since < RESTORE_HARD_TIMEOUT_MS) {
          let rehidden = false;
          for (const id of bCheck.coveredIds) {
            if (this.appliedHiddenSet.has(id)) { rehidden = true; break; }
          }
          if (rehidden) continue;
        }
      }
      const b = this.bundles.get(key);
      this.evictWait.delete(key);
      if (b) {
        this.removeBundleFromScene(b);
        this.bundles.delete(key);
        for (const g of b.geometries) this.disposeQueue.push(g);
      }
      if (this.planner.finalizeEviction(key)) changed = true;
    }
    if (this.disposeQueue.length > 0) {
      // Disponer a lo sumo un lote de geometrías de chunk por frame.
      const batch = this.disposeQueue.splice(0, 18);
      for (const g of batch) g.dispose();
      changed = true;
    }
    return changed;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (this.disposed || !this.ready || !this.shared || !this.scene || !this.group || !this.three) return;
    const frameStart = performance.now();
    const now = frameStart;
    let progress = false;

    if (this.finalizeEvictions(now)) progress = true;

    // Máximo 1 subida de chunk por frame (normal o upgrade, nunca ambas).
    if (this.planner.isEnabled) {
      if (this.readyQueue.length > 0) {
        if (this.tryUploadOne(now)) progress = true;
      } else if (this.upgradeQueue.length > 0) {
        if (this.tryUpgradeOne()) progress = true;
      }
    }

    const batch = this.map.isMoving() ? ELEV_BATCH_MOVING : ELEV_BATCH_STILL;
    if (this.bundles.size > 0 && performance.now() - frameStart < batch.ms + 1.2) {
      if (this.processElevationBatch(Math.min(frameStart + batch.ms + 1.4, performance.now() + batch.ms), batch.queries)) progress = true;
    }

    const hasDrawable = this.bundles.size > 0;
    let rendered = false;
    if (hasDrawable) {
      rendered = this.shared.renderScene(this.scene, this.origin, 0, this.mcClass, this.glContext ?? gl, options);
      if (rendered) {
        for (const b of this.bundles.values()) {
          if (b.groupAdded) b.renderedOnce = true;
        }
        if (this.planner.noteRendered()) {
          progress = true;
          this.syncFilterCallback(false);
        }
      }
    }
    // Sin bucle perpetuo: solo pedir otro frame si hubo progreso o queda trabajo acotable activo.
    const pendingEvictionsReadySoon = [...this.evictWait.values()].some((w) => w.appliedAt !== null);
    if (progress || this.disposeQueue.length > 0 || this.refineQueue.length > 0 || pendingEvictionsReadySoon) {
      this.map.triggerRepaint();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachListeners();
    if (this.restoreTimer !== null) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = null;
    }
    if (this.worker) {
      this.worker.onmessage = null;
      try {
        this.worker.postMessage({ type: 'dispose' } satisfies ChunkWorkerInboundMessage);
      } catch {
        // Worker ya cerrado.
      }
      this.worker.terminate();
      this.worker = null;
    }
    for (const b of this.bundles.values()) {
      this.removeBundleFromScene(b);
      for (const g of b.geometries) g.dispose();
    }
    for (const g of this.disposeQueue) g.dispose();
    this.disposeQueue = [];
    this.bundles.clear();
    this.evictWait.clear();
    this.readyQueue = [];
    this.upgradeQueue = [];
    this.pendingLoads.clear();
    this.upgradeLoads.clear();
    this.refineQueue = [];
    this.scene?.clear();
    this.scene = null;
    this.group = null;
    this.finishes = null;
    if (this.shared && !this.sharedReleased) {
      this.sharedReleased = true;
      this.shared.release();
    }
    this.shared = null;
    this.ready = false;
  }
}
