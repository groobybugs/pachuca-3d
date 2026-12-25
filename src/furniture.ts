import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import type { BufferGeometry, InstancedMesh, Material, Matrix4, Quaternion, Scene, Vector3, WebGLRenderer } from 'three';
import {
  FURNITURE_TYPES,
  buildFurnitureGeometry,
  buildMemorialGeometry,
  furnitureYawRadians,
  parseFurniture,
  writeLocalMeters,
  type FurnitureType,
} from './furnitureGeometry';
import { placeLocalFrame } from './mapUtils';

type ThreeNS = typeof import('three');

export const FURNITURE_LAYER_ID = 'furniture-3d';
export const FURNITURE_MIN_ZOOM = 16.5;
export const FURNITURE_RADIUS_M = 900;
export const FURNITURE_REFILL_M = 100;
export const FURNITURE_ELEVATION_EPSILON = 0.05;
/** Relative URL. fetch() uses the browser default cache mode. */
export const FURNITURE_DATA_URL = 'data/mobiliario.json';

const LABEL_ANCHORS = [
  'landmarks-halo',
  'landmarks-label',
  'roads-label-major',
  'roads-label-local',
  'parks-label',
  'graticule-labels',
];
const INSTALL_FLAG = '__furniture3dPromise';
const ORDER_FLAG = '__furnitureOrderListener';
const LAYER_FLAG = '__furniture3dLayer';
const TYPE_COUNT = FURNITURE_TYPES.length;

const TYPE_INDEX: Record<FurnitureType, number> = {
  traffic_signals: 0,
  bus_stop: 1,
  street_lamp: 2,
  bench: 3,
  fountain: 4,
  memorial: 5,
  monument: 6,
};

export interface FurnitureVisibilityInput {
  ready: boolean;
  is3d: boolean;
  zoom: number;
}

export function shouldRenderFurniture(v: FurnitureVisibilityInput): boolean {
  return Boolean(v.ready && v.is3d && Number.isFinite(v.zoom) && v.zoom >= FURNITURE_MIN_ZOOM);
}

export interface FurnitureInstallOptions {
  mercatorCoordinate?: typeof MercatorCoordinate;
  is3d?: boolean;
}

interface FurnitureSlot {
  index: number;
  east: number;
  north: number;
  yaw: number;
  elevOffset: number;
}

let cachedFurnitureJson: Promise<unknown> | null = null;

function fetchFurnitureJson(): Promise<unknown> {
  if (!cachedFurnitureJson) {
    cachedFurnitureJson = fetch(FURNITURE_DATA_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} al leer ${FURNITURE_DATA_URL}`);
        return res.json() as Promise<unknown>;
      })
      .catch((err) => {
        cachedFurnitureJson = null;
        throw err;
      });
  }
  return cachedFurnitureJson;
}

function labelAnchor(map: MaplibreMap): string | undefined {
  for (const id of LABEL_ANCHORS) {
    if (map.getLayer(id)) return id;
  }
  return undefined;
}

/** Keeps the custom layer under labels. Safe to call repeatedly. */
export function ensureFurnitureLayerOrder(map: MaplibreMap): void {
  if (!map.getLayer(FURNITURE_LAYER_ID)) return;
  const before = labelAnchor(map);
  if (!before) return;
  const layers = map.getStyle().layers;
  const myIdx = layers.findIndex((layer) => layer.id === FURNITURE_LAYER_ID);
  const beforeIdx = layers.findIndex((layer) => layer.id === before);
  if (myIdx >= 0 && beforeIdx >= 0 && myIdx > beforeIdx) {
    map.moveLayer(FURNITURE_LAYER_ID, before);
  }
}

export function furnitureLayerFrom(map: MaplibreMap): Furniture3DLayer | null {
  const stored = (map as unknown as Record<string, unknown>)[LAYER_FLAG];
  return stored instanceof Furniture3DLayer ? stored : null;
}

async function resolveMercator(options: FurnitureInstallOptions): Promise<typeof MercatorCoordinate> {
  if (options.mercatorCoordinate) return options.mercatorCoordinate;
  const mod = (await import('maplibre-gl')) as unknown as {
    MercatorCoordinate?: typeof MercatorCoordinate;
    default?: { MercatorCoordinate?: typeof MercatorCoordinate };
  };
  const mc = mod.MercatorCoordinate ?? mod.default?.MercatorCoordinate;
  if (!mc) throw new Error('MercatorCoordinate no disponible');
  return mc;
}

/**
 * Idempotent install: one custom layer, stable order under labels.
 * Relative data URL is fetched by the layer with the default cache mode.
 */
export function installFurniture(map: MaplibreMap, options: FurnitureInstallOptions = {}): Promise<void> {
  const bag = map as unknown as Record<string, unknown>;
  const existing = bag[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const promise = (async () => {
    const mc = await resolveMercator(options);
    let layer = furnitureLayerFrom(map);
    if (!layer && !map.getLayer(FURNITURE_LAYER_ID)) {
      layer = new Furniture3DLayer(map, mc);
      layer.setMode3D(options.is3d ?? true);
      const before = labelAnchor(map);
      if (before) map.addLayer(layer, before);
      else map.addLayer(layer);
      bag[LAYER_FLAG] = layer;
    }
    ensureFurnitureLayerOrder(map);
    if (!bag[ORDER_FLAG]) {
      bag[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getLayer(FURNITURE_LAYER_ID)) return;
          try {
            ensureFurnitureLayerOrder(map);
          } catch {
            // Style in transition (setStyle); do not block rendering.
          }
        });
      });
    }
  })().catch((err) => {
    delete bag[INSTALL_FLAG];
    throw err;
  });

  bag[INSTALL_FLAG] = promise;
  return promise;
}

export class Furniture3DLayer implements CustomLayerInterface {
  readonly id = FURNITURE_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private localOrigin: [number, number] = [-98.7525, 20.1175];
  private scene: Scene | null = null;
  private camera: import('three').PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private three: ThreeNS | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;
  private meshes: Array<InstancedMesh | null> = new Array(TYPE_COUNT).fill(null);
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];
  private slots: FurnitureSlot[][] = [];
  private visibleCounts = new Int32Array(TYPE_COUNT);
  private lngs = new Float64Array(0);
  private lats = new Float64Array(0);
  private headings = new Float64Array(0);
  private typeIndex = new Uint8Array(0);
  private knownElev = new Float64Array(0);
  private hasElev = new Uint8Array(0);
  private total = 0;
  private scratchMeters: [number, number] = [0, 0];
  private scratchMatrix: Matrix4 | null = null;
  private scratchPosition: Vector3 | null = null;
  private scratchQuaternion: Quaternion | null = null;
  private scratchScale: Vector3 | null = null;
  private yAxis: Vector3 | null = null;
  private renderMv: Matrix4 | null = null;
  private renderLocal: Matrix4 | null = null;
  private renderProj: Matrix4 | null = null;
  private renderScaleVec: Vector3 | null = null;
  private queryLngLat = { lng: 0, lat: 0 };
  private originMercX = 0;
  private originMercY = 0;
  private originElev = 0;
  private loadPromise: Promise<void> | null = null;
  private ready = false;
  private active = false;
  private mode3d = true;
  private disposed = false;
  private refilled = false;
  private listenersAttached = false;

  constructor(map: MaplibreMap, mercatorCoordinate: typeof MercatorCoordinate) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
  }

  onAdd(map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.map = map;
    this.glContext = gl;
    this.attachMapListeners();
    this.handleCameraChange();
    void this.ensureLoaded();
  }

  onRemove(): void {
    this.dispose();
  }

  isReady(): boolean {
    return this.ready;
  }

  setMode3D(is3d: boolean): void {
    this.mode3d = Boolean(is3d);
    this.updateActive(true);
  }

  private attachMapListeners(): void {
    if (this.listenersAttached) return;
    this.map.on('idle', this.handleIdleEvent);
    this.map.on('terrain', this.handleTerrainEvent);
    this.map.on('move', this.handleMoveEvent);
    this.listenersAttached = true;
  }

  private detachMapListeners(): void {
    if (!this.listenersAttached) return;
    this.map.off('idle', this.handleIdleEvent);
    this.map.off('terrain', this.handleTerrainEvent);
    this.map.off('move', this.handleMoveEvent);
    this.listenersAttached = false;
  }

  private handleIdleEvent = (): void => {
    if (!this.ready || !this.active || this.disposed) return;
    if (this.refreshElevations()) this.map.triggerRepaint();
  };

  private handleTerrainEvent = (): void => {
    if (!this.ready || this.disposed) return;
    this.updateOriginElevation();
    this.updateOriginMercator();
    if (this.active && this.refreshElevations()) this.map.triggerRepaint();
  };

  private handleMoveEvent = (): void => {
    this.handleCameraChange();
  };

  private handleCameraChange(): void {
    this.updateActive(false);
  }

  private updateActive(forceRepaint: boolean): void {
    if (this.disposed) return;
    const next = shouldRenderFurniture({
      ready: this.ready,
      is3d: this.mode3d,
      zoom: this.map.getZoom(),
    });
    const became = next && !this.active;
    this.active = next;
    if (next) this.maybeRefill(became);
    if ((forceRepaint || became) && !this.disposed) this.map.triggerRepaint();
  }

  private maybeRefill(force: boolean): void {
    if (!this.ready || this.total === 0) return;
    const center = this.map.getCenter();
    if (!force && this.refilled) {
      writeLocalMeters(center.lng, center.lat, this.localOrigin, this.scratchMeters);
      if (Math.hypot(this.scratchMeters[0], this.scratchMeters[1]) <= FURNITURE_REFILL_M) return;
    }
    this.refill(center.lng, center.lat);
  }

  private ensureRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (this.renderer || !this.three) return;
    const three = this.three;
    this.camera = new three.PerspectiveCamera();
    this.renderer = new three.WebGLRenderer({
      canvas: this.map.getCanvas(),
      context: gl as WebGLRenderingContext,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.autoClearColor = false;
    this.renderer.autoClearDepth = false;
    this.renderer.autoClearStencil = false;
    this.renderer.toneMapping = three.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = three.SRGBColorSpace;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const [threeMod, raw] = await Promise.all([import('three'), fetchFurnitureJson()]);
      if (this.disposed) return;
      this.three = threeMod;
      const points = parseFurniture(raw);
      const total = points.length;
      const lngs = new Float64Array(total);
      const lats = new Float64Array(total);
      const headings = new Float64Array(total);
      const typeIndex = new Uint8Array(total);
      const capacities = new Array<number>(TYPE_COUNT).fill(0);
      for (let i = 0; i < total; i++) {
        const point = points[i];
        lngs[i] = point.lng;
        lats[i] = point.lat;
        headings[i] = point.heading;
        const idx = TYPE_INDEX[point.type];
        typeIndex[i] = idx;
        capacities[idx] += 1;
      }

      const scene = new threeMod.Scene();
      const hemi = new threeMod.HemisphereLight(0xfdf5e8, 0x8c7d67, 1.18);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 2.05);
      sun.position.set(-70, 95, 38);
      sun.castShadow = false;
      const fill = new threeMod.DirectionalLight(0xeef3f8, 0.36);
      fill.position.set(60, 42, -55);
      fill.castShadow = false;
      scene.add(hemi, sun, fill);

      const material = new threeMod.MeshLambertMaterial({
        vertexColors: true,
      });
      const geometries: BufferGeometry[] = [];
      const seen = new Set<BufferGeometry>();
      const meshes: Array<InstancedMesh | null> = new Array(TYPE_COUNT).fill(null);
      const slots: FurnitureSlot[][] = new Array(TYPE_COUNT);
      const memorialGeo = buildMemorialGeometry(threeMod);
      seen.add(memorialGeo);
      geometries.push(memorialGeo);

      for (let t = 0; t < TYPE_COUNT; t++) {
        const capacity = Math.max(1, capacities[t]);
        const type = FURNITURE_TYPES[t];
        const geo = type === 'memorial' || type === 'monument' ? memorialGeo : buildFurnitureGeometry(type, threeMod);
        if (!seen.has(geo)) {
          seen.add(geo);
          geometries.push(geo);
        }
        const mesh = new threeMod.InstancedMesh(geo, material, capacity);
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        mesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
        scene.add(mesh);
        meshes[t] = mesh;
        const typeSlots: FurnitureSlot[] = new Array(capacity);
        for (let s = 0; s < capacity; s++) {
          typeSlots[s] = { index: 0, east: 0, north: 0, yaw: 0, elevOffset: 0 };
        }
        slots[t] = typeSlots;
      }

      this.scene = scene;
      this.meshes = meshes;
      this.geometries = geometries;
      this.materials = [material];
      this.slots = slots;
      this.lngs = lngs;
      this.lats = lats;
      this.headings = headings;
      this.typeIndex = typeIndex;
      this.knownElev = new Float64Array(total);
      this.hasElev = new Uint8Array(total);
      this.total = total;
      this.rotX = new threeMod.Matrix4().makeRotationX(Math.PI / 2);
      this.scratchMatrix = new threeMod.Matrix4();
      this.scratchPosition = new threeMod.Vector3();
      this.scratchQuaternion = new threeMod.Quaternion();
      this.scratchScale = new threeMod.Vector3(1, 1, 1);
      this.yAxis = new threeMod.Vector3(0, 1, 0);
      this.renderMv = new threeMod.Matrix4();
      this.renderLocal = new threeMod.Matrix4();
      this.renderProj = new threeMod.Matrix4();
      this.renderScaleVec = new threeMod.Vector3();
      this.ready = true;
      this.updateOriginMercator();
      this.updateActive(true);
      this.refreshElevations();
      if (!this.disposed) this.map.triggerRepaint();
    })().catch((err) => {
      if (!this.disposed) {
        this.ready = false;
        this.loadPromise = null;
        console.warn('[atlas] Mobiliario 3D no disponible:', err instanceof Error ? err.message : String(err));
        this.map.triggerRepaint();
      }
    });
    return this.loadPromise;
  }

  private updateOriginMercator(): void {
    const coord = this.mcClass.fromLngLat(this.localOrigin, this.originElev);
    this.originMercX = coord.x;
    this.originMercY = coord.y;
  }

  private updateOriginElevation(): void {
    let next = 0;
    if (this.map.getTerrain()) {
      const q = this.map.queryTerrainElevation(this.localOrigin);
      if (q !== null && Number.isFinite(q)) next = q;
    }
    this.originElev = next;
  }

  private absoluteElev(index: number): number {
    if (!this.map.getTerrain()) return 0;
    this.queryLngLat.lng = this.lngs[index];
    this.queryLngLat.lat = this.lats[index];
    const q = this.map.queryTerrainElevation(this.queryLngLat);
    if (q !== null && Number.isFinite(q)) {
      this.knownElev[index] = q;
      this.hasElev[index] = 1;
      return q;
    }
    if (this.hasElev[index]) return this.knownElev[index];
    return this.originElev;
  }

  private refill(centerLng: number, centerLat: number): void {
    if (!this.scratchMatrix || !this.scratchPosition || !this.scratchQuaternion || !this.scratchScale || !this.yAxis) {
      return;
    }
    this.localOrigin[0] = centerLng;
    this.localOrigin[1] = centerLat;
    this.refilled = true;
    this.updateOriginElevation();
    this.updateOriginMercator();

    this.visibleCounts.fill(0);
    const radiusSq = FURNITURE_RADIUS_M * FURNITURE_RADIUS_M;
    for (let i = 0; i < this.total; i++) {
      writeLocalMeters(this.lngs[i], this.lats[i], this.localOrigin, this.scratchMeters);
      const east = this.scratchMeters[0];
      const north = this.scratchMeters[1];
      if (east * east + north * north > radiusSq) continue;
      const typeIndex = this.typeIndex[i];
      const slot = this.visibleCounts[typeIndex];
      const rec = this.slots[typeIndex][slot];
      rec.index = i;
      rec.east = east;
      rec.north = north;
      rec.yaw = furnitureYawRadians(this.headings[i]);
      rec.elevOffset = this.map.getTerrain() ? this.absoluteElev(i) - this.originElev : 0;
      this.visibleCounts[typeIndex] = slot + 1;
    }
    for (let t = 0; t < TYPE_COUNT; t++) {
      const mesh = this.meshes[t];
      if (!mesh) continue;
      const n = this.visibleCounts[t];
      for (let s = 0; s < n; s++) this.writeSlot(t, s);
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private writeSlot(typeIndex: number, slot: number): void {
    const mesh = this.meshes[typeIndex];
    const matrix = this.scratchMatrix;
    const position = this.scratchPosition;
    const quaternion = this.scratchQuaternion;
    const scale = this.scratchScale;
    const yAxis = this.yAxis;
    if (!mesh || !matrix || !position || !quaternion || !scale || !yAxis) return;
    const rec = this.slots[typeIndex][slot];
    position.set(rec.east, rec.elevOffset, -rec.north);
    quaternion.setFromAxisAngle(yAxis, rec.yaw);
    scale.set(1, 1, 1);
    matrix.compose(position, quaternion, scale);
    mesh.setMatrixAt(slot, matrix);
  }

  private refreshElevations(): boolean {
    if (!this.ready) return false;
    const terrainOn = Boolean(this.map.getTerrain());
    let nextOriginElev = 0;
    if (terrainOn) {
      const originQuery = this.map.queryTerrainElevation(this.localOrigin);
      if (originQuery !== null && Number.isFinite(originQuery)) nextOriginElev = originQuery;
      else nextOriginElev = this.originElev;
    }
    let changed = false;
    if (nextOriginElev !== this.originElev) {
      const diff = Math.abs(nextOriginElev - this.originElev);
      this.originElev = nextOriginElev;
      this.updateOriginMercator();
      if (diff > 0.001) changed = true;
    }
    let wrote = false;
    for (let t = 0; t < TYPE_COUNT; t++) {
      const n = this.visibleCounts[t];
      for (let s = 0; s < n; s++) {
        const rec = this.slots[t][s];
        const targetOffset = terrainOn ? this.absoluteElev(rec.index) - nextOriginElev : 0;
        if (Math.abs(targetOffset - rec.elevOffset) <= FURNITURE_ELEVATION_EPSILON) continue;
        rec.elevOffset = targetOffset;
        this.writeSlot(t, s);
        wrote = true;
        changed = true;
      }
      if (wrote) {
        const mesh = this.meshes[t];
        if (mesh) mesh.instanceMatrix.needsUpdate = true;
      }
    }
    return changed;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (this.disposed || !this.ready || !this.active || !this.scene || !this.rotX) return;
    const defaultProj = (
      options as unknown as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } }
    ).defaultProjectionData;
    const mv = defaultProj?.mainMatrix;
    if (!mv) return;

    if (!this.renderer || !this.camera) {
      const glCtx = this.glContext ?? gl;
      this.glContext = glCtx as WebGLRenderingContext;
      this.ensureRenderer(glCtx);
    }
    const three = this.three;
    const renderMv = this.renderMv;
    const renderLocal = this.renderLocal;
    const renderProj = this.renderProj;
    const renderScaleVec = this.renderScaleVec;
    if (!this.renderer || !this.camera || !three || !renderMv || !renderLocal || !renderProj || !renderScaleVec) {
      return;
    }

    for (let i = 0; i < 16; i++) renderMv.elements[i] = Number(mv[i]);
    placeLocalFrame(
      this.map, renderLocal, renderScaleVec, this.originMercX, this.originMercY, this.localOrigin[1], this.originElev,
    ).multiply(this.rotX);
    renderProj.copy(renderMv).multiply(renderLocal);
    this.camera.projectionMatrix.copy(renderProj);
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
    this.renderer.resetState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachMapListeners();
    for (const mesh of this.meshes) mesh?.dispose();
    this.meshes = [];
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries = [];
    for (const material of this.materials) material.dispose();
    this.materials = [];
    this.scene?.clear();
    this.scene = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.three = null;
    this.camera = null;
    this.rotX = null;
    this.glContext = null;
    this.scratchMatrix = null;
    this.scratchPosition = null;
    this.scratchQuaternion = null;
    this.scratchScale = null;
    this.yAxis = null;
    this.renderMv = null;
    this.renderLocal = null;
    this.renderProj = null;
    this.renderScaleVec = null;
    this.ready = false;
    this.active = false;
  }
}
