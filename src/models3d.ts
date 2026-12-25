import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap, MercatorCoordinate } from 'maplibre-gl';
import type { Object3D, Scene, WebGLRenderer, PerspectiveCamera } from 'three';
import { resolveLocalUrl } from './data';
import { STADIUM_CLEARANCE_M, STADIUM_HALF_SPAN_M, highestGround } from './mapUtils';
import type { Landmark } from './types';

type ThreeNS = typeof import('three');
type GLTFLoaderInstance = import('three/examples/jsm/loaders/GLTFLoader.js').GLTFLoader;

interface ModelEntry {
  landmark: Landmark;
  lod0: Object3D | null;
  lod1: Object3D | null;
  lod0Requested: boolean;
  lod1Requested: boolean;
  loaded: boolean;
  lod1Failed: boolean;
  failed: boolean;
  activeLod: 0 | 1;
  elevation: number;
}

export const LOD1_ZOOM = 17.2;
export const LOD1_SELECTED_ZOOM = 16.4;
const MODEL_LOAD_RADIUS_M = 2500;

export function chooseLod(zoom: number, isSelected: boolean): 0 | 1 {
  return zoom >= (isSelected ? LOD1_SELECTED_ZOOM : LOD1_ZOOM) ? 1 : 0;
}

export function shouldDrawModel(screenX: number, screenY: number, width: number, height: number, margin = 320): boolean {
  return screenX >= -margin && screenX <= width + margin && screenY >= -margin && screenY <= height + margin;
}

/**
 * Pure local matrix used by the renderer: model metres (X east, Y up, Z south) ->
 * MapLibre Mercator coordinates relative to (tx, ty, tz), where Mercator +Y points south.
 *
 * headingDeg is degrees CLOCKWISE from north applied to the model (default 0).
 * With model Z = south, model north is -Z; a positive compass heading rotates the
 * model clockwise seen from above, which is makeRotationY(-headingRad) around model +Y
 * (the vertical axis through the model centre at x=0, z=0). Applying Ry first, then
 * Rx(PI/2) and scale(s, -s, s) maps model (x, y, z) to local Mercator so that
 * east = x*cos(h) - z*sin(h) and north = -(x*sin(h) + z*cos(h)).
 */
export function buildLandmarkLocalMatrix(
  three: Pick<ThreeNS, 'Matrix4' | 'Vector3'>,
  tx: number,
  ty: number,
  tz: number,
  scale: number,
  headingDeg = 0,
): import('three').Matrix4 {
  const headingRad = (headingDeg * Math.PI) / 180;
  return new three.Matrix4()
    .makeTranslation(tx, ty, tz)
    .scale(new three.Vector3(scale, -scale, scale))
    .multiply(new three.Matrix4().makeRotationX(Math.PI / 2))
    .multiply(new three.Matrix4().makeRotationY(-headingRad));
}

/** Semiancho de huella (m) de los modelos que abarcan terreno inclinado. */
const MODEL_SPAN_M: Readonly<Record<string, number>> = {
  'estadio-hidalgo': STADIUM_HALF_SPAN_M,
  'plaza-toros-vicente-segura': 47,
};

export class Landmarks3DLayer implements CustomLayerInterface {
  private readonly spanElevation = new Map<string, { at: number; value: number | null }>();
  readonly id = 'landmarks-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private entries = new Map<string, ModelEntry>();
  private three: ThreeNS | null = null;
  private loader: GLTFLoaderInstance | null = null;
  private scenes = new Map<string, Scene>();
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private modulesPromise: Promise<void> | null = null;
  private selectedId: string | null = null;
  private reliefFallback = 0;
  private disposed = false;
  private running = false;
  private pending: Array<{ entry: ModelEntry; lod: 0 | 1 }> = [];
  private onChange?: (info: { loaded: number; failed: number; lods: Record<string, 0 | 1>; loadedIds: string[] }) => void;

  constructor(
    map: MaplibreMap,
    items: Landmark[],
    mercatorCoordinate: typeof MercatorCoordinate,
    onChange?: Landmarks3DLayer['onChange'],
  ) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
    this.onChange = onChange;
    this.setLandmarks(items);
  }

  setReliefFallback(elevation: number): void {
    this.reliefFallback = elevation;
    this.refreshElevations();
    this.map.triggerRepaint();
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.updateLodVisibility();
    this.scheduleLoads();
    this.map.triggerRepaint();
  }

  setLandmarks(items: Landmark[]): void {
    const models = items.filter((l) => l.model);
    const keep = new Set(models.map((m) => m.id));
    for (const id of [...this.entries.keys()]) {
      if (!keep.has(id)) this.entries.delete(id);
      if (!keep.has(id)) this.scenes.delete(id);
    }
    for (const l of models) {
      if (!this.entries.has(l.id)) {
        this.entries.set(l.id, {
          landmark: l,
          lod0: null,
          lod1: null,
          lod0Requested: false,
          lod1Requested: false,
          loaded: false,
          lod1Failed: false,
          failed: false,
          activeLod: 0,
          elevation: this.map.getTerrain() ? this.reliefFallback : 0,
        });
      }
    }
    if (this.entries.size > 0) {
      void this.ensureModules().then(() => this.scheduleLoads()).catch(() => undefined);
    }
  }

  private ensureModules(): Promise<void> {
    if (!this.modulesPromise) {
      this.modulesPromise = (async () => {
        const [threeMod, loaderMod] = await Promise.all([
          import('three'),
          import('three/examples/jsm/loaders/GLTFLoader.js'),
        ]);
        if (this.disposed) return;
        this.three = threeMod;
        this.loader = new loaderMod.GLTFLoader();
      })().catch((err) => {
        this.modulesPromise = null;
        throw err;
      });
    }
    return this.modulesPromise;
  }

  private ensureRenderer(gl: WebGLRenderingContext): void {
    if (this.renderer || !this.three) return;
    this.camera = new this.three.PerspectiveCamera();
    this.renderer = new this.three.WebGLRenderer({
      canvas: this.map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.toneMapping = this.three.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.outputColorSpace = this.three.SRGBColorSpace;
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.glContext = gl;
    this.ensureRenderer(gl);
  }

  private buildSceneFor(obj: Object3D): Scene {
    const three = this.three!;
    const scene = new three.Scene();
    const hemi = new three.HemisphereLight(0xfdf7ec, 0x8c7b63, 1.35);
    const dir = new three.DirectionalLight(0xffe7c7, 2.0);
    dir.position.set(-0.6, 0.5, 1.4);
    const fill = new three.DirectionalLight(0xf4efe6, 0.5);
    fill.position.set(0.8, -0.4, 0.8);
    // Lights stay in the scene root (fixed relative to world), never inside a rotated model node.
    scene.add(hemi, dir, fill, obj);
    return scene;
  }

  private async loadGlb(url: string): Promise<Object3D> {
    if (!this.loader) throw new Error('GLTFLoader no inicializado');
    const gltf = await this.loader.loadAsync(url);
    const obj = gltf.scene;
    obj.traverse((child) => {
      const mesh = child as import('three').Mesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;
      // Mate: la cámara de MapLibre no da posición de ojo a Three y el especular salía como mancha blanca.
      const matte = (m: import('three').Material): import('three').Material => {
        const src = m as import('three').MeshStandardMaterial;
        const out = new this.three!.MeshLambertMaterial({
          name: src.name,
          color: src.color,
          map: src.map,
          vertexColors: src.vertexColors,
          side: src.side,
          transparent: src.transparent,
          opacity: src.opacity,
          alphaTest: src.alphaTest,
        });
        src.dispose();
        return out;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(matte) : matte(mesh.material);
    });
    return obj;
  }

  handleMapMove(): void {
    this.updateLodVisibility();
    this.scheduleLoads();
  }

  private scheduleLoads(): void {
    if (!this.loader || this.disposed) return;
    const bounds = this.map.getBounds();
    const zoom = this.map.getZoom();
    const camera = this.map.getCenter();
    for (const entry of this.entries.values()) {
      const [lon, lat] = entry.landmark.center;
      const inView = bounds.contains([lon, lat]);
      const selected = entry.landmark.id === this.selectedId;
      const detailed = inView && !entry.lod1Failed && (selected || chooseLod(zoom, false) === 1);
      if (detailed && !entry.lod1Requested) {
        entry.lod1Requested = true;
        this.enqueue(entry, 1);
      }
      // Con el modelo detallado no hace falta el simple; los hitos lejanos esperan a que la cámara se acerque.
      const metres = Math.hypot((lon - camera.lng) * Math.cos((lat * Math.PI) / 180), lat - camera.lat) * 111_320;
      const near = inView || selected || metres < MODEL_LOAD_RADIUS_M;
      if (near && !entry.lod0Requested && !entry.failed && (!entry.lod1Requested || entry.lod1Failed)) {
        entry.lod0Requested = true;
        this.enqueue(entry, 0);
      }
    }
  }

  private enqueue(entry: ModelEntry, lod: 0 | 1): void {
    this.pending.push({ entry, lod });
    if (this.running) return;
    this.running = true;
    const pump = async () => {
      while (this.pending.length > 0 && !this.disposed) {
        const next = this.pending.shift()!;
        try {
          const file = `landmarks/${encodeURIComponent(next.entry.landmark.id)}/lod${next.lod}.glb`;
          const obj = await this.loadGlb(resolveLocalUrl(file));
          if (this.disposed) return;
          if (next.lod === 0) {
            next.entry.lod0 = obj;
          } else {
            next.entry.lod1 = obj;
          }
          next.entry.loaded = true;
          next.entry.failed = false;
          if (!this.scenes.has(next.entry.landmark.id)) this.scenes.set(next.entry.landmark.id, this.buildSceneFor(obj));
          this.refreshElevations();
          this.updateLodVisibility();
          this.map?.triggerRepaint();
        } catch {
          if (next.lod === 0) {
            next.entry.failed = true;
            next.entry.lod0Requested = false;
          } else {
            next.entry.lod1Failed = true;
          }
          this.emitChange();
        }
      }
      this.running = false;
      // Re-evaluar por si nuevos GLB abrieron paso a LOD1 cercano
      this.scheduleLoads();
    };
    void pump();
  }

  private updateLodVisibility(): void {
    const zoom = this.map.getZoom();
    for (const entry of this.entries.values()) {
      const want = chooseLod(zoom, entry.landmark.id === this.selectedId);
      const use1 = entry.lod1 !== null && (want === 1 || entry.lod0 === null);
      entry.activeLod = use1 ? 1 : 0;
      if (entry.lod0 && entry.lod0.parent) entry.lod0.parent.remove(entry.lod0);
      if (entry.lod1 && entry.lod1.parent) entry.lod1.parent.remove(entry.lod1);
      const scene = this.scenes.get(entry.landmark.id);
      if (scene) {
        const active = use1 ? entry.lod1 : entry.lod0;
        if (active && active.parent !== scene) scene.add(active);
      }
    }
    this.emitChange();
  }

  /** Modelos de gran planta se asientan en el punto más alto de su huella para que la ladera no los tape. */
  private groundElevation(landmark: Landmark): number | null {
    const [lng, lat] = landmark.center;
    const span = MODEL_SPAN_M[landmark.id];
    if (!span) return this.map.queryTerrainElevation([lng, lat]);
    const now = performance.now();
    const cached = this.spanElevation.get(landmark.id);
    if (cached && now - cached.at < 400) return cached.value;
    const top = highestGround(this.map, lng, lat, span);
    const value = top === null ? null : top + STADIUM_CLEARANCE_M;
    this.spanElevation.set(landmark.id, { at: now, value });
    return value;
  }

  private refreshElevations(): void {
    const terrainOn = Boolean(this.map.getTerrain());
    for (const entry of this.entries.values()) {
      let next = 0;
      if (terrainOn) {
        const q = this.groundElevation(entry.landmark);
        next = q !== null && Number.isFinite(q) ? q : (entry.elevation || this.reliefFallback);
      }
      entry.elevation = next;
    }
  }

  onTerrainChange(fallbackElevation?: number): void {
    this.spanElevation.clear();
    if (typeof fallbackElevation === 'number') this.reliefFallback = fallbackElevation;
    this.refreshElevations();
    this.map.triggerRepaint();
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (this.disposed || !this.three) return;
    const glCtx = this.glContext ?? (gl as WebGLRenderingContext);
    if (!this.renderer) {
      this.glContext = glCtx;
      this.ensureRenderer(glCtx);
    }
    if (!this.renderer || !this.camera) return;

    // Sincronizar elevación desde el DEM una sola vez por coordenada, sin bucle perpetuo.
    const terrainOn = Boolean(this.map.getTerrain());
    let changed = false;
    if (terrainOn) {
      for (const entry of this.entries.values()) {
        if (!entry.loaded) continue;
        const q = this.groundElevation(entry.landmark);
        if (q !== null && Number.isFinite(q) && Math.abs(q - entry.elevation) > 0.05) {
          entry.elevation = q;
          changed = true;
        }
      }
    }

    const w = this.map.getCanvas().clientWidth;
    const h = this.map.getCanvas().clientHeight;
    const defaultProj = (options as unknown as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } }).defaultProjectionData;
    const mv = defaultProj?.mainMatrix;
    if (!mv) return;

    const three = this.three;
    const renderer = this.renderer;
    const camera = this.camera;
    renderer.resetState();
    renderer.setClearColor(0x000000, 0);

    for (const entry of this.entries.values()) {
      if (!entry.loaded) continue;
      const [lon, lat] = entry.landmark.center;
      const pt = this.map.project([lon, lat]);
      if (!shouldDrawModel(pt.x, pt.y, w, h)) continue;
      const scene = this.scenes.get(entry.landmark.id);
      if (!scene) continue;
      const coord = this.mcClass.fromLngLat({ lng: lon, lat }, entry.elevation);
      const scale = coord.meterInMercatorCoordinateUnits();
      const m = new three.Matrix4().fromArray(Array.from(mv) as number[]);
      const local = buildLandmarkLocalMatrix(
        three,
        coord.x,
        coord.y,
        coord.z,
        scale,
        entry.landmark.heading_deg ?? 0,
      );
      camera.projectionMatrix.copy(m.multiply(local));
      camera.matrixWorld.identity();
      camera.matrixWorldInverse.identity();
      renderer.render(scene, camera);
    }
    renderer.resetState();
    if (changed) {
      queueMicrotask(() => {
        if (!this.disposed) this.map.triggerRepaint();
      });
    }
  }

  private emitChange(): void {
    const lods: Record<string, 0 | 1> = {};
    const loadedIds: string[] = [];
    let loaded = 0;
    let failed = 0;
    for (const [id, e] of this.entries) {
      if (e.loaded) {
        loaded++;
        loadedIds.push(id);
      }
      if (e.failed && !e.loaded) failed++;
      lods[id] = e.activeLod;
    }
    this.onChange?.({ loaded, failed, lods, loadedIds });
  }

  onRemove(): void {
    this.dispose();
  }

  dispose(): void {
    this.disposed = true;
    for (const scene of this.scenes.values()) {
      scene.traverse((child) => {
        const mesh = child as import('three').Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of mats) m?.dispose();
        }
      });
    }
    this.scenes.clear();
    this.renderer?.dispose();
    this.renderer = null;
  }
}
