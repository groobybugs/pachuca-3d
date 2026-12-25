import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap, MercatorCoordinate } from 'maplibre-gl';
import type { BufferGeometry, Material, Mesh, MeshLambertMaterial, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { resolveLocalUrl, sharedJson } from './data';
import { localMeterScale } from './mapUtils';

type ThreeNS = typeof import('three');
type GeomModule = typeof import('./districtGeometry');
type CentroData = import('./districtGeometry').CentroData;
type BuiltDistrictGeometry = import('./districtGeometry').BuiltDistrictGeometry;
type ExpressionSpecification = import('maplibre-gl').ExpressionSpecification;
type UsesData = import('./districtGeometry').UsesData;

export const USOS_DATA_REL = 'data/usos.json';
const usesCache = new Map<string, Promise<UsesData>>();

function defaultUsesUrl(): string {
  return typeof document !== 'undefined' ? resolveLocalUrl(USOS_DATA_REL) : USOS_DATA_REL;
}

/**
 * Carga usos.json una sola vez por URL (patrón idempotente, URL relativa, sin force-cache).
 * Si falla la descarga degrada a listas vacías y permite reintentar en la siguiente llamada.
 */
export function loadUses(url?: string): Promise<UsesData> {
  const key = url ?? defaultUsesUrl();
  const existing = usesCache.get(key);
  if (existing) return existing;
  const p = fetch(key)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status} al leer ${key}`);
      return res.json() as Promise<unknown>;
    })
    .then((raw) => {
      // Import diferido evita ciclo estático; parseUsesData es puro.
      return import('./districtGeometry').then((m) => m.parseUsesData(raw));
    })
    .catch(() => ({ school: [], health: [], retail: [], worship: [], civic: [] }));
  usesCache.set(key, p);
  return p;
}

/** Todo lo que necesita el centro. main.ts lo pide al arrancar para que baje mientras el mapa se monta. */
export function loadDistrictParts() {
  return Promise.all([
    import('three'),
    import('./finishes') as Promise<FinishesModule>,
    import('./districtGeometry'),
    sharedJson('data/centro.json'),
    loadUses(),
  ]);
}

export interface FinishesBundle {
  walls: MeshLambertMaterial[];
  roofs: MeshLambertMaterial[];
  dispose: () => void;
}

interface FinishesModule {
  createFinishes: (three: ThreeNS) => FinishesBundle;
}

export const DISTRICT_LAYER_ID = 'district-3d';
export const DISTRICT_MIN_ZOOM = 16;
export const DISTRICT_NEAR_PLAZA_METERS = 1350;
export const CLOCK_BUILDING_ID = 81099;
export const DEFAULT_PLAZA_ORIGIN: [number, number] = [-98.7318009, 20.1275717];

export interface DistrictVisibilityInput {
  ready: boolean;
  detailEnabled: boolean;
  is3d: boolean;
  zoom: number;
  centerDistanceM: number;
  inView: boolean;
}

/** El distrito heroico solo se dibuja en 3D, cerca de la plaza y desde z>=16. */
export function shouldRenderDistrict(v: DistrictVisibilityInput): boolean {
  return Boolean(
    v.ready &&
    v.detailEnabled &&
    v.is3d &&
    Number.isFinite(v.zoom) &&
    v.zoom >= DISTRICT_MIN_ZOOM &&
    Number.isFinite(v.centerDistanceM) &&
    v.centerDistanceM <= DISTRICT_NEAR_PLAZA_METERS &&
    v.inView,
  );
}

/**
 * Compone el filtro de buildings-3d con el ocultamiento dinámico del Reloj (id 81099).
 * Usa feature id (`['id']`) como CLOCK_BUILDING_FILTER y elimina duplicados.
 */
export function collectHiddenBuildingIds(
  hiddenDistrictIds: readonly number[],
  hideClock: boolean,
  streamedHiddenIds: readonly number[] = [],
): number[] {
  const ids = new Set<number>();
  for (const id of hiddenDistrictIds) {
    if (Number.isInteger(id)) ids.add(id);
  }
  for (const id of streamedHiddenIds) {
    if (Number.isInteger(id) && id !== CLOCK_BUILDING_ID) ids.add(id);
  }
  if (hideClock) ids.add(CLOCK_BUILDING_ID);
  return [...ids].sort((a, b) => a - b);
}

export function composeBuildings3dFilter(
  hiddenDistrictIds: readonly number[],
  hideClock: boolean,
  streamedHiddenIds: readonly number[] = [],
): ExpressionSpecification | null {
  const sorted = collectHiddenBuildingIds(hiddenDistrictIds, hideClock, streamedHiddenIds);
  if (sorted.length === 0) return null;
  // match con arreglo de etiquetas compila a tabla hash O(1) en MapLibre (sin cientos de != encadenados).
  return ['match', ['id'], sorted, false, true] as unknown as ExpressionSpecification;
}

/**
 * Debounce con espera máxima: agrupa ráfagas de setFilter (que recargan teselas en
 * MapLibre) y da paso rápido a restauraciones urgentes sin dejar trabajo pendiente.
 */
export class FilterDebouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstAt = 0;
  private pendingUrgent = false;

  constructor(
    private readonly run: () => void,
    private readonly debounceMs = 110,
    private readonly urgentMs = 30,
    private readonly maxWaitMs = 260,
  ) {}

  get pending(): boolean {
    return this.timer !== null;
  }

  schedule(urgent = false): void {
    const now = Date.now();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    } else {
      this.firstAt = now;
    }
    this.pendingUrgent = this.pendingUrgent || urgent;
    const delay = this.pendingUrgent ? this.urgentMs : this.debounceMs;
    const capped = Math.max(0, Math.min(delay, this.maxWaitMs - (now - this.firstAt)));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.firstAt = 0;
      this.pendingUrgent = false;
      this.run();
    }, capped);
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.firstAt = 0;
    this.pendingUrgent = false;
    this.run();
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.firstAt = 0;
    this.pendingUrgent = false;
  }
}

/** Comparte un único createFinishes y un único WebGLRenderer entre Centro y CityChunks. */
export class SharedFacadeRuntime {
  private static readonly byMap = new WeakMap<MaplibreMap, SharedFacadeRuntime>();
  private refs = 0;
  private released = false;
  private finishes: FinishesBundle | null = null;
  private finishesPromise: Promise<FinishesBundle> | null = null;
  private renderer: WebGLRenderer | null = null;
  private propsMaterial: Material | null = null;
  private camera: PerspectiveCamera | null = null;
  private rotX: import('three').Matrix4 | null = null;
  private scratchLocal: import('three').Matrix4 | null = null;
  private scratchScale: import('three').Vector3 | null = null;

  private constructor(
    private readonly map: MaplibreMap,
    private readonly three: ThreeNS,
    private readonly createFinishesFn: (three: ThreeNS) => FinishesBundle,
  ) {}

  static acquire(
    map: MaplibreMap,
    three: ThreeNS,
    createFinishesFn: (three: ThreeNS) => FinishesBundle,
  ): SharedFacadeRuntime {
    let inst = SharedFacadeRuntime.byMap.get(map);
    if (!inst || inst.released) {
      inst = new SharedFacadeRuntime(map, three, createFinishesFn);
      SharedFacadeRuntime.byMap.set(map, inst);
    }
    inst.refs++;
    return inst;
  }

  get materials(): FinishesBundle | null {
    return this.finishes;
  }

  getPropsMaterial(): Material {
    if (!this.propsMaterial) {
      this.propsMaterial = new this.three.MeshLambertMaterial({
        vertexColors: true,
        name: 'city-chunks-rooftop-props',
      });
    }
    return this.propsMaterial;
  }

  getFinishes(): Promise<FinishesBundle> {
    if (this.finishes) return Promise.resolve(this.finishes);
    if (!this.finishesPromise) {
      this.finishesPromise = Promise.resolve()
        .then(() => this.createFinishesFn(this.three))
        .then((f) => {
          if (f.walls.length === 0 || f.roofs.length === 0) {
            f.dispose();
            throw new Error('createFinishes no devolvió variantes de muro/techo');
          }
          this.finishes = f;
          return f;
        })
        .catch((err) => {
          this.finishesPromise = null;
          throw err;
        });
    }
    return this.finishesPromise;
  }

  ensureRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): WebGLRenderer {
    if (!this.renderer) {
      const three = this.three;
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
    return this.renderer;
  }

  renderScene(
    scene: Scene,
    origin: [number, number],
    originElev: number,
    mcClass: typeof MercatorCoordinate,
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput,
  ): boolean {
    const defaultProj = (options as unknown as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } })
      .defaultProjectionData;
    const mv = defaultProj?.mainMatrix;
    if (!mv) return false;
    const renderer = this.ensureRenderer(gl);
    const three = this.three;
    if (!this.camera) this.camera = new three.PerspectiveCamera();
    if (!this.rotX) this.rotX = new three.Matrix4().makeRotationX(Math.PI / 2);
    if (!this.scratchLocal) this.scratchLocal = new three.Matrix4();
    if (!this.scratchScale) this.scratchScale = new three.Vector3();

    const coord = mcClass.fromLngLat({ lng: origin[0], lat: origin[1] }, originElev);
    const scale = coord.meterInMercatorCoordinateUnits();
    const flat = localMeterScale(origin[1]);
    const m = new three.Matrix4().fromArray(Array.from(mv) as number[]);
    const local = this.scratchLocal
      .makeTranslation(coord.x, coord.y, coord.z)
      .scale(this.scratchScale.set(flat, -flat, scale))
      .multiply(this.rotX);
    this.camera.projectionMatrix.copy(m.multiply(local));
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    renderer.resetState();
    renderer.render(scene, this.camera);
    renderer.resetState();
    return true;
  }

  release(): void {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs > 0 || this.released) return;
    this.released = true;
    this.renderer?.dispose();
    this.renderer = null;
    this.finishes?.dispose();
    this.finishes = null;
    this.finishesPromise = null;
    this.propsMaterial?.dispose();
    this.propsMaterial = null;
    this.sceneClearRefs();
    SharedFacadeRuntime.byMap.delete(this.map);
  }

  private sceneClearRefs(): void {
    this.camera = null;
    this.rotX = null;
    this.scratchLocal = null;
    this.scratchScale = null;
  }
}

export interface DistrictLayerCallbacks {
  onStateChange?: (state: { ready: boolean; drawn: boolean; active: boolean; coveredIds: number[] }) => void;
}

export class District3DLayer implements CustomLayerInterface {
  readonly id = DISTRICT_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private cb: DistrictLayerCallbacks;
  private origin: [number, number] = [...DEFAULT_PLAZA_ORIGIN];

  private three: ThreeNS | null = null;
  private geom: GeomModule | null = null;
  private shared: SharedFacadeRuntime | null = null;
  private sharedReleased = false;
  private propsMaterial: Material | null = null;
  private shadowMaterial: Material | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: import('three').Matrix4 | null = null;

  private built: BuiltDistrictGeometry | null = null;
  private wallGeoms = new Map<number, BufferGeometry>();
  private roofGeoms = new Map<number, BufferGeometry>();

  private loadPromise: Promise<void> | null = null;
  private failed = false;
  private ready = false;
  private drawn = false;
  private active = false;
  private detailEnabled = true;
  private mode3d = true;
  private disposed = false;
  private listenersAttached = false;

  private originElev = 0;
  private knownElev: number[] = [];
  private elevOffsets: number[] = [];

  constructor(
    map: MaplibreMap,
    mercatorCoordinate: typeof MercatorCoordinate,
    cb: DistrictLayerCallbacks = {},
  ) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
    this.cb = cb;
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.glContext = gl;
    this.attachMapListeners();
    this.handleCameraChange();
    void this.ensureLoaded();
  }

  onRemove(): void {
    this.dispose();
  }

  private attachMapListeners(): void {
    if (this.listenersAttached) return;
    this.map.on('idle', this.handleIdleEvent);
    this.map.on('terrain', this.handleTerrainEvent);
    this.listenersAttached = true;
  }

  private detachMapListeners(): void {
    if (!this.listenersAttached) return;
    this.map.off('idle', this.handleIdleEvent);
    this.map.off('terrain', this.handleTerrainEvent);
    this.listenersAttached = false;
  }

  private handleIdleEvent = (): void => {
    this.handleIdle();
  };

  private handleTerrainEvent = (): void => {
    this.handleTerrainChange();
  };

  setDetailEnabled(enabled: boolean): void {
    this.detailEnabled = Boolean(enabled);
    this.updateActive(true);
  }

  setMode3D(is3d: boolean): void {
    this.mode3d = Boolean(is3d);
    this.updateActive(true);
  }

  getRenderState(): { ready: boolean; drawn: boolean; active: boolean; coveredIds: number[] } {
    return {
      ready: this.ready,
      drawn: this.ready && this.drawn,
      active: this.active,
      coveredIds: this.ready ? this.built?.coveredIds ?? [] : [],
    };
  }

  isFailed(): boolean {
    return this.failed && !this.ready;
  }

  handleCameraChange(): void {
    this.updateActive(false);
  }

  handleIdle(): void {
    if (!this.ready) return;
    this.updateActive(false);
    const changed = this.refreshElevations();
    if (changed && !this.disposed) this.map.triggerRepaint();
  }

  handleTerrainChange(): void {
    if (!this.ready) return;
    const changed = this.refreshElevations();
    this.updateActive(true);
    if (changed && !this.disposed) this.map.triggerRepaint();
  }

  retryIfFailed(): void {
    if (this.disposed || !this.failed || this.ready) return;
    this.failed = false;
    void this.ensureLoaded();
  }

  private computeActive(): boolean {
    const center = this.map.getCenter();
    const geom = this.geom;
    const dist = geom
      ? geom.approxDistanceMeters([center.lng, center.lat], this.origin)
      : Math.hypot(center.lng - this.origin[0], center.lat - this.origin[1]) * 111320;
    // Por extensión geográfica: proyectar solo el origen apagaba todo el distrito en acercamientos.
    const bounds = this.map.getBounds();
    const pad = 0.0045;
    const inView = bounds.getWest() <= this.origin[0] + pad && bounds.getEast() >= this.origin[0] - pad &&
      bounds.getSouth() <= this.origin[1] + pad && bounds.getNorth() >= this.origin[1] - pad;
    return shouldRenderDistrict({
      ready: this.ready,
      detailEnabled: this.detailEnabled,
      is3d: this.mode3d,
      zoom: this.map.getZoom(),
      centerDistanceM: dist,
      inView,
    });
  }

  private updateActive(forceRepaint: boolean): void {
    if (this.disposed) return;
    const next = this.computeActive();
    const changed = next !== this.active;
    this.active = next;
    if (changed) {
      this.cb.onStateChange?.(this.getRenderState());
    }
    if (changed && forceRepaint) this.map.triggerRepaint();
  }

  private acquireShared(threeMod: ThreeNS, createFn: (three: ThreeNS) => FinishesBundle): SharedFacadeRuntime {
    if (this.shared && !this.sharedReleased) return this.shared;
    this.shared = SharedFacadeRuntime.acquire(this.map, threeMod, createFn);
    this.sharedReleased = false;
    return this.shared;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const [threeMod, finishesMod, geomMod, rawJson, uses] = await loadDistrictParts();
      if (this.disposed) return;
      const shared = this.acquireShared(threeMod, finishesMod.createFinishes);
      const finishes = await shared.getFinishes();
      if (this.disposed) return;
      const parsed = geomMod.parseCentroData(rawJson);
      if (!parsed.ok) throw new Error(parsed.reason);
      const data: CentroData = parsed.value;
      const descOf = (m: MeshLambertMaterial) => ({
        name: m.name || undefined,
        finish: typeof m.userData?.finish === 'string' ? (m.userData.finish as string) : undefined,
      });
      const built = geomMod.buildDistrictGeometry(data, finishes.walls.length, finishes.roofs.length, {
        wallFinishes: finishes.walls.map(descOf),
        roofFinishes: finishes.roofs.map(descOf),
        useById: geomMod.buildUseStyleMap(uses),
      });
      if (this.disposed) {
        for (const w of built.walls) w.geometry.dispose();
        for (const r of built.roofs) r.geometry.dispose();
        built.props?.dispose();
        built.shadow.dispose();
        return;
      }
      if (built.buildings.length === 0 || built.coveredIds.length === 0) {
        for (const w of built.walls) w.geometry.dispose();
        for (const r of built.roofs) r.geometry.dispose();
        built.props?.dispose();
        built.shadow.dispose();
        throw new Error('Sin edificios heroicos válidos en centro.json');
      }

      this.three = threeMod;
      this.geom = geomMod;
      this.built = built;
      this.origin = [...built.origin] as [number, number];

      const scene = new threeMod.Scene();
      const group = new threeMod.Group();
      group.matrixAutoUpdate = false;

      const makeMesh = (geometry: BufferGeometry, material: Material): Mesh => {
        const mesh = new threeMod.Mesh(geometry, material);
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        group.add(mesh);
        return mesh;
      };

      for (const wb of built.walls) {
        this.wallGeoms.set(wb.bucket, wb.geometry);
        makeMesh(wb.geometry, finishes.walls[wb.bucket]);
      }
      for (const rb of built.roofs) {
        this.roofGeoms.set(rb.bucket, rb.geometry);
        makeMesh(rb.geometry, finishes.roofs[rb.bucket]);
      }
      if (built.props) {
        // Un único material sin textura para todos los elementos de azotea (1 draw call, color real).
        this.propsMaterial = new threeMod.MeshLambertMaterial({
          vertexColors: true,
          name: 'district-rooftop-props',
        });
        makeMesh(built.props, this.propsMaterial);
      }
      this.shadowMaterial = new threeMod.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      makeMesh(built.shadow, this.shadowMaterial).renderOrder = -1;

      // Iluminación cálida direccional + cielo/suelo; AO ya horneado en colores de vértice.
      const hemi = new threeMod.HemisphereLight(0xfdf5e8, 0xb8ab94, 1.55);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 1.75);
      sun.position.set(-70, 95, 38);
      sun.castShadow = false;
      const fill = new threeMod.DirectionalLight(0xf6f1e8, 1.0);
      fill.position.set(60, 42, -55);
      fill.castShadow = false;
      scene.add(hemi, sun, fill, group);
      this.scene = scene;
      this.rotX = new threeMod.Matrix4().makeRotationX(Math.PI / 2);

      this.knownElev = built.buildings.map(() => 0);
      this.elevOffsets = built.buildings.map(() => 0);
      this.ready = true;
      this.failed = false;
      this.refreshElevations();
      this.updateActive(true);
      this.cb.onStateChange?.(this.getRenderState());
      this.map.triggerRepaint();
    })().catch((err) => {
      if (!this.disposed) {
        this.failed = true;
        this.ready = false;
        this.loadPromise = null; // permite reintento posterior (retryAll)
        this.active = false;
        this.cb.onStateChange?.(this.getRenderState());
        console.warn('[atlas] Distrito heroico no disponible; se conserva extrusión base:', err instanceof Error ? err.message : err);
        this.map.triggerRepaint();
      }
    });
    return this.loadPromise;
  }

  private ensureRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (this.renderer || !this.three || !this.shared || this.sharedReleased) return;
    if (!this.camera) this.camera = new this.three.PerspectiveCamera();
    this.renderer = this.shared.ensureRenderer(gl);
  }

  private refreshElevations(): boolean {
    if (!this.built || !this.three) return false;
    const terrainOn = Boolean(this.map.getTerrain());
    let nextOriginElev = 0;
    if (terrainOn) {
      const q0 = this.map.queryTerrainElevation(this.origin);
      if (q0 !== null && Number.isFinite(q0)) nextOriginElev = q0;
      else nextOriginElev = this.originElev;
    }

    const dirty = new Set<import('three').BufferAttribute>();
    let changed = Math.abs(nextOriginElev - this.originElev) > 0.01;
    const buildings = this.built.buildings;

    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      let targetAbs = 0;
      if (terrainOn) {
        const q = this.map.queryTerrainElevation(b.centroidLngLat);
        if (q !== null && Number.isFinite(q)) {
          this.knownElev[i] = q;
          targetAbs = q;
        } else {
          targetAbs = this.knownElev[i] || nextOriginElev;
        }
      }
      const targetOff = targetAbs - nextOriginElev;
      const prevOff = this.elevOffsets[i];
      if (Math.abs(targetOff - prevOff) <= 0.05) continue;
      const delta = targetOff - prevOff;
      for (const span of b.spans) {
        const geom = span.kind === 'wall'
          ? this.wallGeoms.get(span.bucket)
          : span.kind === 'roof'
            ? this.roofGeoms.get(span.bucket)
            : span.kind === 'props'
              ? (this.built.props ?? undefined)
              : this.built.shadow;
        if (!geom) continue;
        const attr = geom.getAttribute('position') as import('three').BufferAttribute;
        const arr = attr.array as Float32Array;
        const end = (span.start + span.count) * 3 + 1;
        for (let k = span.start * 3 + 1; k < end; k += 3) arr[k] += delta;
        dirty.add(attr);
      }
      this.elevOffsets[i] = targetOff;
      changed = true;
    }

    this.originElev = nextOriginElev;
    if (dirty.size > 0) {
      for (const attr of dirty) attr.needsUpdate = true;
      changed = true;
    }
    return changed;
  }

  /** Punto-en-polígono local para conservar popups de clic en edificios heroicos ocultos en PMTiles. */
  hitTest(lngLat: [number, number]): { id: number; h: number; source: string } | null {
    if (!this.active || !this.built || !this.geom) return null;
    const [east, north] = this.geom.lngLatToLocalMeters(lngLat[0], lngLat[1], this.built.origin);
    for (const b of this.built.buildings) {
      if (east < b.minEast - 0.4 || east > b.maxEast + 0.4 || north < b.minNorth - 0.4 || north > b.maxNorth + 0.4) continue;
      if (this.geom.pointInFootprint(east, north, b.rings)) {
        return { id: b.id, h: b.h, source: b.source };
      }
    }
    return null;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (this.disposed || !this.three || !this.ready || !this.active || !this.scene || !this.rotX) return;
    const defaultProj = (options as unknown as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } })
      .defaultProjectionData;
    const mv = defaultProj?.mainMatrix;
    if (!mv) return;

    if (!this.renderer || !this.camera) {
      const glCtx = this.glContext ?? gl;
      this.glContext = glCtx as WebGLRenderingContext;
      this.ensureRenderer(glCtx);
    }
    if (!this.renderer || !this.camera) return;

    const three = this.three;
    const renderer = this.renderer;
    const camera = this.camera;

    const coord = this.mcClass.fromLngLat({ lng: this.origin[0], lat: this.origin[1] }, this.originElev);
    const scale = coord.meterInMercatorCoordinateUnits();
    const m = new three.Matrix4().fromArray(Array.from(mv) as number[]);
    const local = new three.Matrix4()
      .makeTranslation(coord.x, coord.y, coord.z)
      .scale(new three.Vector3(scale, -scale, scale))
      .multiply(this.rotX);
    camera.projectionMatrix.copy(m.multiply(local));
    camera.matrixWorld.identity();
    camera.matrixWorldInverse.identity();

    renderer.resetState();
    renderer.render(this.scene, camera);
    renderer.resetState();
    // Los edificios simples se ocultan solo cuando los texturizados ya están en pantalla.
    if (!this.drawn) {
      this.drawn = true;
      this.cb.onStateChange?.(this.getRenderState());
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachMapListeners();
    for (const g of this.wallGeoms.values()) g.dispose();
    for (const g of this.roofGeoms.values()) g.dispose();
    this.built?.shadow.dispose();
    this.built?.props?.dispose();
    this.wallGeoms.clear();
    this.roofGeoms.clear();
    this.propsMaterial?.dispose();
    this.propsMaterial = null;
    this.shadowMaterial?.dispose();
    this.shadowMaterial = null;
    if (this.shared && !this.sharedReleased) {
      this.sharedReleased = true;
      this.shared.release();
    }
    this.shared = null;
    this.scene?.clear();
    this.scene = null;
    this.renderer = null;
    this.camera = null;
    this.ready = false;
    this.active = false;
  }
}
