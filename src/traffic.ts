import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import { placeLocalFrame, requestAnimationRepaint } from './mapUtils';
import type {
  BufferGeometry,
  InstancedMesh,
  Material,
  Matrix4,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { sharedJson } from './data';
import {
  FRAME_INTERVAL_MS,
  MAX_BUSES,
  MAX_PEDESTRIANS,
  MAX_VEHICLES,
  SIM_RADIUS_M,
  TRAFFIC_DRAW_CALLS,
  TRAFFIC_LAYER_ID,
  TRAFFIC_MIN_ZOOM,
  UNKNOWN_ELEV,
  VEHICLE_TYPES,
  ZONE_KEEP_RADIUS_M,
  ZONE_LOAD_RADIUS_M,
  TrafficSimulation,
  buildContactShadowMeshData,
  buildPedestrianBodyMeshData,
  buildPedestrianHeadMeshData,
  buildTrafficLanes,
  buildVehicleMeshData,
  lngLatToLocalMeters,
  lngLatToLocalMetersInto,
  localMetersToLngLatInto,
  mergeVidaZones,
  parsePedestrianAreas,
  shouldAnimateTraffic,
  shouldRenderTraffic,
  writeInstanceMatrix,
  zonesNear,
  type MeshData,
  type VidaZone,
  type VidaZones,
} from './trafficMath';

export {
  TRAFFIC_LAYER_ID,
  TRAFFIC_MIN_ZOOM,
  MAX_VEHICLES,
  MAX_PEDESTRIANS,
  MAX_BUSES,
  SIM_RADIUS_M,
  shouldRenderTraffic,
  shouldAnimateTraffic,
};

type ThreeNS = typeof import('three');

const DEFAULT_SEED = 20261224;

function toGeometry(three: ThreeNS, data: MeshData): BufferGeometry {
  const geo = new three.BufferGeometry();
  geo.setAttribute('position', new three.Float32BufferAttribute(data.positions, 3));
  geo.setAttribute('normal', new three.Float32BufferAttribute(data.normals, 3));
  geo.setAttribute('color', new three.Float32BufferAttribute(data.colors, data.colorItemSize));
  geo.computeBoundingSphere();
  return geo;
}

function smoothFade(f: number): number {
  const t = Math.max(0, Math.min(1, f));
  return t * t * (3 - 2 * t);
}

const PED_ELEV_STEP_M = 1.5;
export class Traffic3DLayer implements CustomLayerInterface {
  readonly id = TRAFFIC_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private origin: [number, number] = [-98.7318, 20.1276];

  private three: ThreeNS | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;
  private projMat: Matrix4 | null = null;
  private localMat: Matrix4 | null = null;
  private scaleVec: Vector3 | null = null;

  private vehicleMeshes: InstancedMesh[] = [];
  private shadowMesh: InstancedMesh | null = null;
  private pedBodyMesh: InstancedMesh | null = null;
  private pedHeadMesh: InstancedMesh | null = null;
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];
  private readonly typeCounts = new Int32Array(4);

  private sim: TrafficSimulation | null = null;
  private zoneIndex: VidaZones | null = null;
  private zones = new Map<string, VidaZone>();
  private zonesLoading = false;
  private plazaRaw: unknown = null;

  private loadPromise: Promise<void> | null = null;
  private failed = false;
  private ready = false;
  private active = false;
  private playing = true;
  private mode3d = true;
  private disposed = false;
  private simDirty = true;
  private cameraDirty = true;
  private lastFrameMs = 0;
  private lastRecycleMs = 0;

  private originElev = 0;
  private pedElevAbs = new Float32Array(MAX_PEDESTRIANS).fill(UNKNOWN_ELEV);
  /** Punto donde se midió la altura de cada peatón: al caminar o reubicarse se vuelve a medir. */
  private readonly pedElevEast = new Float64Array(MAX_PEDESTRIANS).fill(Number.NaN);
  private readonly pedElevNorth = new Float64Array(MAX_PEDESTRIANS).fill(Number.NaN);
  private elevCursor = 0;
  private mcX = 0;
  private mcY = 0;
  private mcOriginElev = Number.NaN;
  private readonly scratchLocal = { east: 0, north: 0 };
  private readonly scratchLngLat = { lng: 0, lat: 0 };

  private listenersAttached = false;
  private winListenersAttached = false;
  private motionQuery: MediaQueryList | null = null;
  private reducedMotion = false;

  constructor(map: MaplibreMap, mercatorCoordinate: typeof MercatorCoordinate) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
    this.initMotionQuery();
    this.attachWindowListeners();
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.glContext = gl;
    this.attachMapListeners();
    this.initMotionQuery();
    this.handleCameraChange();
    void this.ensureLoaded();
  }

  onRemove(): void {
    this.dispose();
  }

  isReady(): boolean {
    return this.ready;
  }

  isFailed(): boolean {
    return this.failed && !this.ready;
  }

  setMode3D(is3d: boolean): void {
    this.mode3d = Boolean(is3d);
    this.updateActive(true);
    this.lastFrameMs = 0;
  }

  setPlaying(playing: boolean): void {
    this.playing = Boolean(playing);
    this.sim?.setPlaying(this.playing);
    this.lastFrameMs = 0;
    if (this.playing) {
      // Resume cleanly with one repaint kick if currently allowed to animate.
      if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
    }
    // When paused: never call triggerRepaint here; animation stops immediately.
  }

  isPlaying(): boolean {
    return this.playing;
  }

  setDetailEnabled(_enabled: boolean): void {
    // Traffic follows zoom >= 16.2 and 3D mode; kept for symmetry with sibling layers.
  }

  getRenderState(): { ready: boolean; active: boolean; playing: boolean; vehicles: number; pedestrians: number; drawCalls: number } {
    return {
      ready: this.ready,
      active: this.active,
      playing: this.playing,
      vehicles: this.sim ? this.sim.vehicleCount : 0,
      pedestrians: this.sim ? this.sim.pedestrianCount : 0,
      drawCalls: TRAFFIC_DRAW_CALLS,
    };
  }

  handleCameraChange(): void {
    this.cameraDirty = true;
    this.updateActive(false);
    if (!this.computeCanAnimate() && this.active && !this.disposed) {
      // Static frame refresh on camera change (e.g. while paused) — single redraw, no loop.
      this.map.triggerRepaint();
    }
  }

  handleIdle(): void {
    if (!this.ready || this.disposed || !this.sim) return;
    this.updateActive(false);
    if (!this.active) return; // En 2D o lejos no se dibuja: pedir un cuadro aquí se repetía sin fin.
    this.refreshVehicleGround();
    if (this.computeCanAnimate()) return; // Animation loop already handles camera recycling.
    if (this.cameraDirty) {
      this.recycleAtCamera(100);
      this.cameraDirty = false;
    }
    this.refreshElevations(1400);
    if (this.simDirty) this.map.triggerRepaint();
  }

  handleTerrainChange(): void {
    if (!this.ready || this.disposed) return;
    this.refreshElevations(1400, true);
    this.simDirty = true;
    if (!this.disposed) this.map.triggerRepaint();
  }

  retryIfFailed(): void {
    if (this.disposed || !this.failed || this.ready) return;
    this.failed = false;
    void this.ensureLoaded();
  }

  /**
   * Animation tick shared by render() and unit tests: advances simulation and updates
   * instance buffers at <= 30 fps, and chains map.triggerRepaint ONLY while animating.
   * Returns true when the animation loop should continue.
   */
  tick(nowMs: number): boolean {
    if (this.disposed || !this.ready) return false;
    this.updateActive(false);
    const canAnimate = this.computeCanAnimate();
    if (!canAnimate) {
      this.lastFrameMs = 0;
      // Even when paused, refresh placement once if the camera moved or finer relief arrived.
      if (this.sim && (this.cameraDirty || this.simDirty)) {
        if (this.cameraDirty) this.recycleAtCamera(60);
        this.cameraDirty = false;
        this.writeInstances();
      }
      return false;
    }

    if (this.lastFrameMs === 0) this.lastFrameMs = nowMs;
    const elapsed = nowMs - this.lastFrameMs;
    if (elapsed >= FRAME_INTERVAL_MS - 1.5) {
      const dt = Math.min(0.1, elapsed / 1000);
      if (this.sim) this.sim.step(dt);
      this.lastFrameMs = nowMs - (elapsed % FRAME_INTERVAL_MS);
      this.simDirty = true;
    }

    if (this.cameraDirty || nowMs - this.lastRecycleMs >= 350) {
      this.recycleAtCamera(80);
      this.cameraDirty = false;
      this.lastRecycleMs = nowMs;
    }

    if (this.simDirty) this.writeInstances();

    // Chain repaint so MapLibre renders the next frame; stepping itself is capped at 30 fps.
    requestAnimationRepaint(this.map);
    return true;
  }

  private computeCanAnimate(): boolean {
    // Inline equivalent of shouldAnimateTraffic with zero object allocations per frame.
    const tabHidden = typeof document !== 'undefined' && Boolean(document.hidden);
    return Boolean(this.active && this.playing && !tabHidden && !this.reducedMotion);
  }

  private computeActive(): boolean {
    // Inline equivalent of shouldRenderTraffic with zero allocations and no origin projection.
    const zoom = this.map.getZoom();
    return Boolean(!this.disposed && this.ready && this.mode3d && Number.isFinite(zoom) && zoom >= TRAFFIC_MIN_ZOOM);
  }

  private updateActive(forceRepaint: boolean): void {
    if (this.disposed) return;
    const next = this.computeActive();
    const changed = next !== this.active;
    this.active = next;
    if (changed) {
      this.lastFrameMs = 0;
      this.cameraDirty = true;
      this.simDirty = true;
      if (forceRepaint || (next && this.computeCanAnimate())) this.map.triggerRepaint();
    }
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

  private handleIdleEvent = (): void => this.handleIdle();
  private handleTerrainEvent = (): void => this.handleTerrainChange();
  private handleMoveEvent = (): void => this.handleCameraChange();

  private handleVisibilityChange = (): void => {
    this.lastFrameMs = 0;
    if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
  };

  private handleMotionChange = (): void => {
    this.reducedMotion = this.motionQuery ? Boolean(this.motionQuery.matches) : false;
    this.lastFrameMs = 0;
    if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
  };

  private handleAtlasLifeEvent = (ev: Event): void => {
    const detail = (ev as CustomEvent<unknown>).detail;
    this.setPlaying(Boolean(detail));
  };

  private initMotionQuery(): void {
    if (this.motionQuery || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    try {
      this.motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = Boolean(this.motionQuery.matches);
      if (typeof this.motionQuery.addEventListener === 'function') {
        this.motionQuery.addEventListener('change', this.handleMotionChange);
      }
    } catch {
      this.motionQuery = null;
      this.reducedMotion = false;
    }
  }

  private attachWindowListeners(): void {
    if (this.winListenersAttached) return;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('atlas-life', this.handleAtlasLifeEvent as EventListener);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.winListenersAttached = true;
  }

  private detachWindowListeners(): void {
    if (!this.winListenersAttached) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('atlas-life', this.handleAtlasLifeEvent as EventListener);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (this.motionQuery && typeof this.motionQuery.removeEventListener === 'function') {
      this.motionQuery.removeEventListener('change', this.handleMotionChange);
    }
    this.winListenersAttached = false;
  }

  private ensureRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (this.renderer || !this.three) return;
    this.camera = new this.three.PerspectiveCamera();
    this.renderer = new this.three.WebGLRenderer({
      canvas: this.map.getCanvas(),
      context: gl as WebGLRenderingContext,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.autoClearColor = false;
    this.renderer.autoClearDepth = false;
    this.renderer.autoClearStencil = false;
    this.renderer.toneMapping = this.three.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = this.three.SRGBColorSpace;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const [threeMod, , plazaRaw] = await Promise.all([
        import('three'),
        this.loadFirstZones(),
        sharedJson('data/plaza.geojson'),
      ]);
      if (this.disposed) return;

      this.plazaRaw = plazaRaw;
      const { network, lanes, pedAreas } = this.buildNetwork();
      const sim = new TrafficSimulation(network, lanes, pedAreas, {
        seed: DEFAULT_SEED,
        maxVehicles: MAX_VEHICLES,
        maxPedestrians: MAX_PEDESTRIANS,
        radiusM: SIM_RADIUS_M,
      });
      sim.setPlaying(this.playing);

      this.three = threeMod;
      const scene = new threeMod.Scene();
      const hemi = new threeMod.HemisphereLight(0xfdf7ec, 0x7d7262, 1.25);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 1.95);
      sun.position.set(-70, 95, 38);
      const fill = new threeMod.DirectionalLight(0xeef3f8, 0.42);
      fill.position.set(60, 42, -55);
      scene.add(hemi, sun, fill);

      const vehicleMat = new threeMod.MeshLambertMaterial({
        vertexColors: true,
      });
      const pedMat = new threeMod.MeshLambertMaterial({
        vertexColors: true,
      });
      const shadowMat = new threeMod.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      this.materials.push(vehicleMat, pedMat, shadowMat);

      const whiteColor = new threeMod.Color(1, 1, 1);
      const vehicleMeshes: InstancedMesh[] = [];
      for (const vt of VEHICLE_TYPES) {
        const data = buildVehicleMeshData(vt);
        const geo = toGeometry(threeMod, data);
        this.geometries.push(geo);
        const mesh = new threeMod.InstancedMesh(geo, vehicleMat, MAX_VEHICLES);
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
        // Buses use baked red/white livery vertex colours; cars, combis and taxis get instanceColor tints.
        if (vt !== 'bus') {
          for (let i = 0; i < MAX_VEHICLES; i++) mesh.setColorAt(i, whiteColor);
          if (mesh.instanceColor) mesh.instanceColor.setUsage(threeMod.DynamicDrawUsage);
        }
        mesh.count = 0;
        scene.add(mesh);
        vehicleMeshes.push(mesh);
      }
      this.vehicleMeshes = vehicleMeshes;

      const shadowGeo = toGeometry(threeMod, buildContactShadowMeshData());
      this.geometries.push(shadowGeo);
      const shadowMesh = new threeMod.InstancedMesh(shadowGeo, shadowMat, MAX_VEHICLES);
      shadowMesh.frustumCulled = false;
      shadowMesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
      shadowMesh.count = 0;
      scene.add(shadowMesh);
      this.shadowMesh = shadowMesh;

      const pedBodyGeo = toGeometry(threeMod, buildPedestrianBodyMeshData());
      const pedHeadGeo = toGeometry(threeMod, buildPedestrianHeadMeshData());
      this.geometries.push(pedBodyGeo, pedHeadGeo);
      const pedBodyMesh = new threeMod.InstancedMesh(pedBodyGeo, pedMat, MAX_PEDESTRIANS);
      const pedHeadMesh = new threeMod.InstancedMesh(pedHeadGeo, pedMat, MAX_PEDESTRIANS);
      for (const pm of [pedBodyMesh, pedHeadMesh]) {
        pm.frustumCulled = false;
        pm.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
        for (let i = 0; i < MAX_PEDESTRIANS; i++) pm.setColorAt(i, whiteColor);
        if (pm.instanceColor) pm.instanceColor.setUsage(threeMod.DynamicDrawUsage);
        pm.count = 0;
        scene.add(pm);
      }
      this.pedBodyMesh = pedBodyMesh;
      this.pedHeadMesh = pedHeadMesh;

      this.scene = scene;
      this.rotX = new threeMod.Matrix4().makeRotationX(Math.PI / 2);
      this.projMat = new threeMod.Matrix4();
      this.localMat = new threeMod.Matrix4();
      this.scaleVec = new threeMod.Vector3();
      this.sim = sim;

      if (this.glContext) this.ensureRenderer(this.glContext);

      // Initial population around camera so streets are alive from the very first frame.
      const center = this.map.getCenter();
      if (center) {
        const [ce, cn] = lngLatToLocalMeters(center.lng, center.lat, this.origin);
        if (this.ensureZones(ce, cn)) sim.updateCamera(ce, cn);
      }
      this.cameraDirty = false;
      this.refreshElevations(1400, true);
      this.ready = true;
      this.failed = false;
      this.simDirty = true;
      this.writeInstances();
      this.updateActive(true);
      if (!this.disposed) this.map.triggerRepaint();
    })().catch((err) => {
      this.loadPromise = null;
      if (!this.disposed) {
        this.failed = true;
        console.warn('Traffic3DLayer load failed', err);
      }
    });
    return this.loadPromise;
  }

  private async loadFirstZones(): Promise<void> {
    this.zoneIndex = (await sharedJson('data/vida/zonas.json')) as VidaZones;
    this.origin = [this.zoneIndex.origin[0], this.zoneIndex.origin[1]];
    const c = this.map.getCenter();
    const [east, north] = lngLatToLocalMeters(c.lng, c.lat, this.origin);
    const keys = zonesNear(this.zoneIndex, east, north, ZONE_LOAD_RADIUS_M);
    const loaded = await Promise.all(keys.map((key) => sharedJson(`data/vida/${key}.json`)));
    keys.forEach((key, i) => this.zones.set(key, loaded[i] as VidaZone));
  }

  private buildNetwork(): Pick<TrafficSimulation, 'network' | 'lanes' | 'pedAreas'> {
    const network = mergeVidaZones(this.zoneIndex!, this.zones.values());
    return { network, lanes: buildTrafficLanes(network), pedAreas: parsePedestrianAreas(this.plazaRaw, network) };
  }

  /** Verdadero si ya están las calles alrededor del punto; si faltan, las pide y avisa al llegar. */
  private ensureZones(east: number, north: number): boolean {
    const index = this.zoneIndex!;
    const missing = zonesNear(index, east, north, ZONE_LOAD_RADIUS_M).filter((key) => !this.zones.has(key));
    if (missing.length === 0) return true;
    if (this.zonesLoading) return false;
    this.zonesLoading = true;
    void Promise.all(missing.map((key) => sharedJson(`data/vida/${key}.json`).catch((err) => {
      console.warn('Calles sin tráfico en la zona', key, err);
      return { ids: [], roads: [] };
    }))).then((loaded) => {
      this.zonesLoading = false;
      if (this.disposed || !this.sim) return;
      const keep = new Set(zonesNear(index, east, north, ZONE_KEEP_RADIUS_M));
      for (const key of this.zones.keys()) if (!keep.has(key)) this.zones.delete(key);
      missing.forEach((key, i) => this.zones.set(key, loaded[i] as VidaZone));
      const { network, lanes, pedAreas } = this.buildNetwork();
      this.sim.setNetwork(network, lanes, pedAreas);
      this.cameraDirty = true;
      this.map.triggerRepaint();
    });
    return false;
  }

  /** Query camera centre and recycle simulated traffic near it; refresh terrain for active lanes. */
  private recycleAtCamera(terrainBudget: number): void {
    if (!this.sim || !this.map.getCenter) return;
    const c = this.map.getCenter();
    if (!c || !Number.isFinite(c.lng) || !Number.isFinite(c.lat)) return;
    lngLatToLocalMetersInto(c.lng, c.lat, this.origin, this.scratchLocal);
    // Sin las calles de alrededor no se recicla: al llegar, updateCamera ve el salto completo y puebla todo.
    if (!this.ensureZones(this.scratchLocal.east, this.scratchLocal.north)) return;
    this.sim.updateCamera(this.scratchLocal.east, this.scratchLocal.north);
    this.refreshElevations(terrainBudget, false);
    this.simDirty = true;
  }

  private updateMercatorOriginCache(): void {
    if (!this.mcClass || this.mcOriginElev === this.originElev) return;
    this.scratchLngLat.lng = this.origin[0];
    this.scratchLngLat.lat = this.origin[1];
    const coord = this.mcClass.fromLngLat(this.scratchLngLat, this.originElev);
    this.mcX = coord.x;
    this.mcY = coord.y;
    this.mcOriginElev = this.originElev;
  }

  /** Cache queryTerrainElevation per polyline vertex (and pedestrian ground), on idle / budgeted. */
  private refreshElevations(budget: number, forceAll = false): boolean {
    if (!this.sim || !this.map.queryTerrainElevation) return false;
    const terrainOn = Boolean(this.map.getTerrain && this.map.getTerrain());
    let nextOriginElev = 0;
    if (terrainOn) {
      try {
        this.scratchLngLat.lng = this.origin[0];
        this.scratchLngLat.lat = this.origin[1];
        const q = this.map.queryTerrainElevation(this.scratchLngLat);
        if (q !== null && Number.isFinite(q)) nextOriginElev = q;
        else nextOriginElev = this.originElev;
      } catch {
        nextOriginElev = this.originElev;
      }
    }

    let changed = Math.abs(nextOriginElev - this.originElev) > 0.001;
    if (!terrainOn) {
      for (let li = 0; li < this.sim.lanes.length; li++) this.sim.lanes[li].absElev.fill(UNKNOWN_ELEV);
      this.originElev = 0;
      this.updateMercatorOriginCache();
      return true;
    }

    let remaining = Math.max(0, budget);
    const lanes = this.sim.lanes;
    const nLanes = lanes.length;
    if (nLanes === 0) {
      this.originElev = nextOriginElev;
      this.updateMercatorOriginCache();
      return changed;
    }

    // Pass 0: unknown vertices on lanes near camera; pass 1: round-robin across city.
    for (let pass = 0; pass < 2 && remaining > 0; pass++) {
      for (let k = 0; k < nLanes && remaining > 0; k++) {
        const li = pass === 0 ? k : (this.elevCursor + k) % nLanes;
        const lane = lanes[li];
        if (pass === 0) {
          const dx = lane.ox[0] - this.sim.lastRecycleEast;
          const dy = lane.oy[0] - this.sim.lastRecycleNorth;
          if (dx * dx + dy * dy > (SIM_RADIUS_M + 80) ** 2) continue;
        }
        for (let j = 0; j < lane.n && remaining > 0; j++) {
          if (!forceAll && lane.absElev[j] > UNKNOWN_ELEV + 1) continue;
          localMetersToLngLatInto(lane.ox[j], lane.oy[j], this.origin, this.scratchLngLat);
          try {
            const q = this.map.queryTerrainElevation(this.scratchLngLat);
            if (q !== null && Number.isFinite(q)) {
              // Las calles lejanas (pasada 1) se guardan sin repintar: no se ven.
              if (pass === 0 && Math.abs(q - lane.absElev[j]) > 0.05) changed = true;
              lane.absElev[j] = q;
              remaining--;
            }
          } catch {
            // Keep previous cached elevation when terrain tile not ready.
          }
        }
      }
    }
    this.elevCursor = (this.elevCursor + 37) % nLanes;

    if (forceAll) this.pedElevEast.fill(Number.NaN);

    this.originElev = nextOriginElev;
    this.updateMercatorOriginCache();
    if (changed) this.simDirty = true;
    return changed;
  }

  private refreshPedestrianGround(i: number, east: number, north: number): void {
    const de = east - this.pedElevEast[i];
    const dn = north - this.pedElevNorth[i];
    if (de * de + dn * dn < PED_ELEV_STEP_M * PED_ELEV_STEP_M) return;
    localMetersToLngLatInto(east, north, this.origin, this.scratchLngLat);
    const q = this.map.queryTerrainElevation(this.scratchLngLat);
    if (q === null || !Number.isFinite(q)) return; // Tesela pendiente: se reintenta en el siguiente cuadro.
    this.pedElevAbs[i] = q;
    this.pedElevEast[i] = east;
    this.pedElevNorth[i] = north;
  }

  /** El relieve afina su resolución al acercarse: vuelve a medir el tramo bajo cada vehículo visible. */
  private refreshVehicleGround(): void {
    if (!this.sim || !this.map.getTerrain || !this.map.getTerrain()) return;
    for (const v of this.sim.vehicles) {
      if (!v.active) continue;
      const lane = this.sim.lanes[v.laneIndex];
      for (let j = v.segIndex; j <= Math.min(lane.n - 1, v.segIndex + 1); j++) {
        localMetersToLngLatInto(lane.ox[j], lane.oy[j], this.origin, this.scratchLngLat);
        const q = this.map.queryTerrainElevation(this.scratchLngLat);
        if (q !== null && Number.isFinite(q)) lane.absElev[j] = q;
      }
    }
  }

  /** Write active instances into preallocated InstancedMesh buffers (zero allocations). */
  private writeInstances(): void {
    if (!this.sim || !this.three || !this.shadowMesh || !this.pedBodyMesh || !this.pedHeadMesh) return;
    const sim = this.sim;
    const meshes = this.vehicleMeshes;
    if (meshes.length !== 4) return;

    const typeCounts = this.typeCounts;
    typeCounts[0] = 0;
    typeCounts[1] = 0;
    typeCounts[2] = 0;
    typeCounts[3] = 0;

    let shadowCount = 0;
    const shadowArr = this.shadowMesh.instanceMatrix.array as Float32Array;
    const originElev = this.originElev;

    for (let i = 0; i < sim.vehicles.length; i++) {
      const v = sim.vehicles[i];
      if (!v.active || v.fade <= 0.004) continue;
      const t = v.typeIndex;
      const mesh = meshes[t];
      const slot = typeCounts[t];
      if (slot >= MAX_VEHICLES) continue;
      const lane = sim.lanes[v.laneIndex];
      let absUp = originElev;
      const a0 = lane.absElev[v.segIndex];
      const a1 = lane.absElev[Math.min(lane.n - 1, v.segIndex + 1)];
      const known0 = a0 > UNKNOWN_ELEV + 1;
      const known1 = a1 > UNKNOWN_ELEV + 1;
      if (known0 && known1) absUp = a0 + (a1 - a0) * v.segT;
      else if (known0) absUp = a0;
      else if (known1) absUp = a1;
      const up = absUp - originElev;
      const fs = smoothFade(v.fade);
      const rotY = -v.headingRad;
      writeInstanceMatrix(mesh.instanceMatrix.array as Float32Array, slot * 16, v.east, up, v.north, rotY, fs, fs, fs);

      if (mesh.instanceColor && t !== 3) {
        const carr = mesh.instanceColor.array as Float32Array;
        carr[slot * 3] = v.color[0];
        carr[slot * 3 + 1] = v.color[1];
        carr[slot * 3 + 2] = v.color[2];
      }
      typeCounts[t] = slot + 1;

      if (shadowCount < MAX_VEHICLES) {
        writeInstanceMatrix(
          shadowArr,
          shadowCount * 16,
          v.east,
          up + 0.04,
          v.north,
          rotY,
          v.width * 0.72 * fs,
          1,
          v.length * 0.56 * fs,
        );
        shadowCount++;
      }
    }

    for (let t = 0; t < 4; t++) {
      const mesh = meshes[t];
      mesh.count = typeCounts[t];
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor && t !== 3) mesh.instanceColor.needsUpdate = true;
    }
    this.shadowMesh.count = shadowCount;
    this.shadowMesh.instanceMatrix.needsUpdate = true;

    // Pedestrians: body and head share transform, separate colours.
    const bodyArr = this.pedBodyMesh.instanceMatrix.array as Float32Array;
    const headArr = this.pedHeadMesh.instanceMatrix.array as Float32Array;
    const bodyCol = this.pedBodyMesh.instanceColor ? (this.pedBodyMesh.instanceColor.array as Float32Array) : null;
    const headCol = this.pedHeadMesh.instanceColor ? (this.pedHeadMesh.instanceColor.array as Float32Array) : null;
    const terrainOn = Boolean(this.map.getTerrain && this.map.getTerrain());
    let pedCount = 0;
    for (let i = 0; i < sim.pedestrians.length && pedCount < MAX_PEDESTRIANS; i++) {
      const p = sim.pedestrians[i];
      if (!p.active || (p.kind === 'path' && p.s1 <= p.s0)) continue;
      let baseElev = originElev;
      if (terrainOn) {
        this.refreshPedestrianGround(i, p.east, p.north);
        if (this.pedElevAbs[i] > UNKNOWN_ELEV + 1) baseElev = this.pedElevAbs[i];
      }
      const up = baseElev - originElev + p.bob;
      const s = p.scale;
      const rotY = -p.headingRad;
      writeInstanceMatrix(bodyArr, pedCount * 16, p.east, up, p.north, rotY, s, s, s);
      writeInstanceMatrix(headArr, pedCount * 16, p.east, up, p.north, rotY, s, s, s);
      if (bodyCol) {
        bodyCol[pedCount * 3] = p.clothing[0];
        bodyCol[pedCount * 3 + 1] = p.clothing[1];
        bodyCol[pedCount * 3 + 2] = p.clothing[2];
      }
      if (headCol) {
        headCol[pedCount * 3] = p.skin[0];
        headCol[pedCount * 3 + 1] = p.skin[1];
        headCol[pedCount * 3 + 2] = p.skin[2];
      }
      pedCount++;
    }
    this.pedBodyMesh.count = pedCount;
    this.pedHeadMesh.count = pedCount;
    this.pedBodyMesh.instanceMatrix.needsUpdate = true;
    this.pedHeadMesh.instanceMatrix.needsUpdate = true;
    if (this.pedBodyMesh.instanceColor) this.pedBodyMesh.instanceColor.needsUpdate = true;
    if (this.pedHeadMesh.instanceColor) this.pedHeadMesh.instanceColor.needsUpdate = true;

    this.simDirty = false;
  }

  render(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput,
  ): void {
    if (this.disposed || !this.ready || !this.active || !this.scene || !this.rotX) return;
    const defaultProj = (
      options as unknown as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> }; modelViewProjectionMatrix?: ArrayLike<number> }
    );
    const mv = defaultProj.defaultProjectionData?.mainMatrix ?? defaultProj.modelViewProjectionMatrix;
    if (!mv || !this.projMat || !this.localMat || !this.scaleVec) return;

    // Keep simulation and instance buffers moving (capped at 30 fps; chains triggerRepaint only while active).
    this.tick(typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!this.active) return;

    if (!this.renderer || !this.camera) {
      const glCtx = this.glContext ?? gl;
      this.glContext = glCtx as WebGLRenderingContext;
      this.ensureRenderer(glCtx);
    }
    if (!this.renderer || !this.camera) return;

    this.updateMercatorOriginCache();
    // Preallocated matrices only (no per-frame object allocations).
    this.projMat.fromArray(mv);
    placeLocalFrame(this.map, this.localMat, this.scaleVec, this.mcX, this.mcY, this.origin[1], this.originElev)
      .multiply(this.rotX);
    this.projMat.multiply(this.localMat);
    this.camera.projectionMatrix.copy(this.projMat);
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    const renderer = this.renderer;
    renderer.resetState();
    renderer.render(this.scene, this.camera);
    renderer.resetState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachMapListeners();
    this.detachWindowListeners();
    for (const mesh of this.vehicleMeshes) mesh.dispose();
    this.vehicleMeshes = [];
    this.shadowMesh?.dispose();
    this.shadowMesh = null;
    this.pedBodyMesh?.dispose();
    this.pedHeadMesh?.dispose();
    this.pedBodyMesh = null;
    this.pedHeadMesh = null;
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries = [];
    for (const material of this.materials) material.dispose();
    this.materials = [];
    this.scene?.clear();
    this.scene = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.camera = null;
    this.rotX = null;
    this.projMat = null;
    this.localMat = null;
    this.scaleVec = null;
    this.sim = null;
    this.ready = false;
    this.active = false;
  }
}
