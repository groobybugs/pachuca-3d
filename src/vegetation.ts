import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import type {
  BufferGeometry,
  Color,
  InstancedMesh,
  Material,
  Matrix4,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { resolveLocalUrl, sharedJson } from './data';
import {
  SHADOW_RADIUS,
  TREE_GRID_CELL_CAPACITY,
  TREE_GRID_CELL_M,
  TREE_MAX_VISIBLE,
  TREE_NEAR_LOD,
  TREE_SELECTION_RADIUS_M,
  TREE_VARIANT_COUNT,
  TREE_VIEW_PADDING_M,
  VEGETATION_MIN_ZOOM,
  VEGETATION_ORIGIN,
  buildShadowGeometry,
  buildTreeLodGeometry,
  buildTreeVariantGeometry,
  packTreeGridCell,
  parseCityTrees,
  parseTreeFeatures,
  shouldRebaseLocalOriginTo,
  treeRotation,
  treeScale,
  treeTint,
  treeVariantIndex,
  writeLocalMeters,
  type TreePoint,
  type VariantGeometry,
} from './treeGeometry';
import { placeLocalFrame } from './mapUtils';

type ThreeNS = typeof import('three');

export const VEGETATION_LAYER_ID = 'vegetation-3d';
export const ELEVATION_EPSILON = 0.05;
export { VEGETATION_MIN_ZOOM };

export interface VegetationVisibilityInput {
  ready: boolean;
  is3d: boolean;
  zoom: number;
}

/** Visible en 3D con zoom >= 15.5. No depende de proyectar el origen ni del centro del mapa. */
export function shouldRenderVegetation(v: VegetationVisibilityInput): boolean {
  return Boolean(v.ready && v.is3d && Number.isFinite(v.zoom) && v.zoom >= VEGETATION_MIN_ZOOM);
}

export function vegetationActiveFromMap(
  map: Pick<MaplibreMap, 'getZoom'>,
  ready: boolean,
  is3d: boolean,
): boolean {
  return shouldRenderVegetation({ ready, is3d, zoom: map.getZoom() });
}

export function elevationChanged(previousOffset: number, nextOffset: number): boolean {
  return Math.abs(nextOffset - previousOffset) > ELEVATION_EPSILON;
}

let cachedArbolesJson: Promise<unknown | null> | null = null;

function fetchArbolesJson(): Promise<unknown | null> {
  if (!cachedArbolesJson) {
    cachedArbolesJson = fetch(resolveLocalUrl('data/arboles.json'))
      .then((res) => {
        if (!res.ok) return null;
        return res.json() as Promise<unknown>;
      })
      .catch(() => null);
  }
  return cachedArbolesJson;
}

interface TreeGridCell {
  key: number;
  cx: number;
  cy: number;
  treeIndices: number[];
}

interface VariantMeshes {
  trunk: InstancedMesh;
  crown: InstancedMesh;
}

interface VisibleTreeRecord {
  treeIndex: number;
  variant: number;
  lod: boolean;
  slot: number;
  shadowSlot: number;
  east: number;
  north: number;
  scale: number;
  rotation: number;
  elevOffset: number;
}

export class Vegetation3DLayer implements CustomLayerInterface {
  readonly id = VEGETATION_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private localOrigin: [number, number] = [VEGETATION_ORIGIN[0], VEGETATION_ORIGIN[1]];
  private originInitialized = false;

  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private three: ThreeNS | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;

  private variants: VariantMeshes[] = [];
  private lodMeshes: InstancedMesh[] = [];
  private shadowMesh: InstancedMesh | null = null;
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];

  private trees: TreePoint[] = [];
  private gridCells = new Map<number, TreeGridCell>();
  private gridEast = new Float64Array(0);
  private gridNorth = new Float64Array(0);
  private treeVariants = new Uint8Array(0);
  private treeScales = new Float64Array(0);
  private treeRotations = new Float64Array(0);
  private treeTints = new Float32Array(0);
  private knownElev = new Float64Array(0);
  private hasElev = new Uint8Array(0);

  private visibleRecords: VisibleTreeRecord[] = [];
  private visibleCount = 0;
  private nearSlotCounts = new Int32Array(TREE_VARIANT_COUNT);
  private lodSlotCounts = new Int32Array(TREE_VARIANT_COUNT);
  private visibleCellKeys = new Array<number>(TREE_GRID_CELL_CAPACITY);
  private visibleCellCount = 0;
  private scratchCells = new Array<TreeGridCell>(TREE_GRID_CELL_CAPACITY);
  private scratchCellKeys = new Array<number>(TREE_GRID_CELL_CAPACITY);
  private candidateIndices: number[] = [];
  private candidateDistances = new Float64Array(0);
  private scratchLocal: [number, number] = [0, 0];
  private scratchCenter: [number, number] = [0, 0];
  private scratchBoundA: [number, number] = [0, 0];
  private scratchBoundB: [number, number] = [0, 0];
  private queryLngLat = { lng: 0, lat: 0 };

  private scratchMatrix: Matrix4 | null = null;
  private scratchPosition: Vector3 | null = null;
  private scratchQuaternion: Quaternion | null = null;
  private identityQuaternion: Quaternion | null = null;
  private scratchScale: Vector3 | null = null;
  private yAxis: Vector3 | null = null;
  private scratchColor: Color | null = null;
  private renderMv: Matrix4 | null = null;
  private renderLocal: Matrix4 | null = null;
  private renderProj: Matrix4 | null = null;
  private renderScaleVec: Vector3 | null = null;

  private originMercX = 0;
  private originMercY = 0;
  private originElev = 0;

  private loadPromise: Promise<void> | null = null;
  private failed = false;
  private ready = false;
  private active = false;
  private mode3d = true;
  private disposed = false;
  private listenersAttached = false;

  private compareCandidates = (a: number, b: number): number => {
    const diff = this.candidateDistances[a] - this.candidateDistances[b];
    return diff !== 0 ? diff : a - b;
  };

  constructor(map: MaplibreMap, mercatorCoordinate: typeof MercatorCoordinate) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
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

  isReady(): boolean {
    return this.ready;
  }

  setMode3D(is3d: boolean): void {
    this.mode3d = Boolean(is3d);
    this.updateActive(true);
  }

  setDetailEnabled(_enabled: boolean): void {
    // La vegetación usa LOD por distancia; se conserva el método por simetría con District3DLayer.
  }

  handleCameraChange(): void {
    this.updateActive(false);
  }

  handleIdle(): void {
    if (!this.ready) return;
    const changedSelection = this.updateActive(false);
    const changedElev = this.refreshElevations();
    if ((changedElev || changedSelection) && !this.disposed) this.map.triggerRepaint();
  }

  handleTerrainChange(): void {
    if (!this.ready) return;
    this.updateActive(true);
    const changedElev = this.refreshElevations();
    if (changedElev && !this.disposed) this.map.triggerRepaint();
  }

  retryIfFailed(): void {
    if (this.disposed || !this.failed || this.ready) return;
    this.failed = false;
    void this.ensureLoaded();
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
    this.handleIdle();
  };

  private handleTerrainEvent = (): void => {
    this.handleTerrainChange();
  };

  private handleMoveEvent = (): void => {
    this.handleCameraChange();
  };

  private computeActive(): boolean {
    return vegetationActiveFromMap(this.map, this.ready, this.mode3d);
  }

  private updateActive(forceRepaint: boolean): boolean {
    if (this.disposed) return false;
    const next = this.computeActive();
    const changed = next !== this.active;
    this.active = next;
    const selectionChanged = next && this.ready ? this.syncViewSelection(false) : false;
    if ((changed || selectionChanged) && forceRepaint) this.map.triggerRepaint();
    return changed || selectionChanged;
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
      const [threeMod, rawPlaza, rawArboles] = await Promise.all([
        import('three'),
        sharedJson('data/plaza.geojson'),
        fetchArbolesJson(),
      ]);
      if (this.disposed) return;
      this.three = threeMod;
      const trees = parseTreeFeatures(rawPlaza).concat(parseCityTrees(rawArboles));
      if (trees.length === 0) throw new Error('plaza.geojson no contiene puntos kind=tree');

      const total = trees.length;
      const gridEast = new Float64Array(total);
      const gridNorth = new Float64Array(total);
      const treeVariants = new Uint8Array(total);
      const treeScales = new Float64Array(total);
      const treeRotations = new Float64Array(total);
      const treeTints = new Float32Array(total * 3);
      const knownElev = new Float64Array(total);
      const hasElev = new Uint8Array(total);
      const gridCells = new Map<number, TreeGridCell>();
      const counts = new Array<number>(TREE_VARIANT_COUNT).fill(0);
      const localScratch: [number, number] = [0, 0];

      for (let i = 0; i < total; i++) {
        const tree = trees[i];
        writeLocalMeters(tree.lng, tree.lat, VEGETATION_ORIGIN, localScratch);
        const east = localScratch[0];
        const north = localScratch[1];
        gridEast[i] = east;
        gridNorth[i] = north;
        const cx = Math.floor(east / TREE_GRID_CELL_M);
        const cy = Math.floor(north / TREE_GRID_CELL_M);
        const key = packTreeGridCell(cx, cy);
        let cell = gridCells.get(key);
        if (!cell) {
          cell = { key, cx, cy, treeIndices: [] };
          gridCells.set(key, cell);
        }
        cell.treeIndices.push(i);
        const variant = treeVariantIndex(tree);
        treeVariants[i] = variant;
        counts[variant] += 1;
        treeScales[i] = treeScale(tree);
        treeRotations[i] = treeRotation(tree);
        const tint = treeTint(tree);
        treeTints[i * 3] = tint[0];
        treeTints[i * 3 + 1] = tint[1];
        treeTints[i * 3 + 2] = tint[2];
      }

      const shadowGeometry = buildShadowGeometry(threeMod);
      const variantGeometries: VariantGeometry[] = [];
      for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
        variantGeometries.push(buildTreeVariantGeometry(v, threeMod));
      }
      const lodGeometries = [];
      for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
        lodGeometries.push(buildTreeLodGeometry(v, threeMod));
      }

      const scene = new threeMod.Scene();
      const hemi = new threeMod.HemisphereLight(0xfdf5e8, 0xb9c596, 1.75);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 1.6);
      sun.position.set(-70, 95, 38);
      sun.castShadow = false;
      const fill = new threeMod.DirectionalLight(0xeef3f8, 0.36);
      fill.position.set(60, 42, -55);
      fill.castShadow = false;
      scene.add(hemi, sun, fill);

      const crownMaterial = new threeMod.MeshLambertMaterial({
        vertexColors: true,
      });
      const trunkMaterial = new threeMod.MeshLambertMaterial({
        vertexColors: true,
      });
      const shadowMaterial = new threeMod.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });

      const geometries: BufferGeometry[] = [shadowGeometry];
      const materials: Material[] = [crownMaterial, trunkMaterial, shadowMaterial];
      const variants: VariantMeshes[] = [];
      const lodMeshes: InstancedMesh[] = [];

      const configure = (mesh: InstancedMesh, capacity: number): void => {
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        mesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
        const colorAttr = new threeMod.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
        colorAttr.setUsage(threeMod.DynamicDrawUsage);
        mesh.instanceColor = colorAttr;
      };

      for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
        const geo = variantGeometries[v];
        geometries.push(geo.trunk, geo.crown);
        const nearCapacity = Math.max(1, Math.min(TREE_NEAR_LOD, counts[v]));
        const lodCapacity = Math.max(1, Math.min(TREE_MAX_VISIBLE, counts[v]));
        const trunk = new threeMod.InstancedMesh(geo.trunk, trunkMaterial, nearCapacity);
        const crown = new threeMod.InstancedMesh(geo.crown, crownMaterial, nearCapacity);
        configure(trunk, nearCapacity);
        configure(crown, nearCapacity);
        const lodGeo = lodGeometries[v];
        geometries.push(lodGeo.geometry);
        const lodMesh = new threeMod.InstancedMesh(lodGeo.geometry, crownMaterial, lodCapacity);
        configure(lodMesh, lodCapacity);
        scene.add(trunk, crown, lodMesh);
        variants.push({ trunk, crown });
        lodMeshes.push(lodMesh);
      }

      const shadowCapacity = Math.max(1, Math.min(TREE_MAX_VISIBLE, total));
      const shadowMesh = new threeMod.InstancedMesh(shadowGeometry, shadowMaterial, shadowCapacity);
      configure(shadowMesh, shadowCapacity);
      shadowMesh.renderOrder = -1;
      scene.add(shadowMesh);

      const visibleRecords: VisibleTreeRecord[] = [];
      for (let i = 0; i < TREE_MAX_VISIBLE; i++) {
        visibleRecords.push({
          treeIndex: 0,
          variant: 0,
          lod: false,
          slot: 0,
          shadowSlot: 0,
          east: 0,
          north: 0,
          scale: 1,
          rotation: 0,
          elevOffset: 0,
        });
      }

      this.scene = scene;
      this.variants = variants;
      this.lodMeshes = lodMeshes;
      this.shadowMesh = shadowMesh;
      this.geometries = geometries;
      this.materials = materials;
      this.trees = trees;
      this.gridCells = gridCells;
      this.gridEast = gridEast;
      this.gridNorth = gridNorth;
      this.treeVariants = treeVariants;
      this.treeScales = treeScales;
      this.treeRotations = treeRotations;
      this.treeTints = treeTints;
      this.knownElev = knownElev;
      this.hasElev = hasElev;
      this.visibleRecords = visibleRecords;
      this.visibleCount = 0;
      this.visibleCellCount = 0;
      this.candidateIndices = new Array<number>(total);
      this.candidateDistances = new Float64Array(total);
      this.rotX = new threeMod.Matrix4().makeRotationX(Math.PI / 2);
      this.scratchMatrix = new threeMod.Matrix4();
      this.scratchPosition = new threeMod.Vector3();
      this.scratchQuaternion = new threeMod.Quaternion();
      this.identityQuaternion = new threeMod.Quaternion();
      this.scratchScale = new threeMod.Vector3();
      this.yAxis = new threeMod.Vector3(0, 1, 0);
      this.scratchColor = new threeMod.Color();
      this.renderMv = new threeMod.Matrix4();
      this.renderLocal = new threeMod.Matrix4();
      this.renderProj = new threeMod.Matrix4();
      this.renderScaleVec = new threeMod.Vector3();
      this.ready = true;
      this.failed = false;
      this.originInitialized = false;
      this.updateOriginMercator();
      this.updateActive(true);
      this.refreshElevations();
      if (!this.disposed) this.map.triggerRepaint();
    })().catch((err) => {
      if (!this.disposed) {
        this.failed = true;
        this.ready = false;
        this.loadPromise = null;
        this.active = false;
        console.warn(
          '[atlas] Vegetación 3D no disponible:',
          err instanceof Error ? err.message : String(err),
        );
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

  private syncViewSelection(forceRebuild: boolean): boolean {
    if (!this.ready || this.trees.length === 0) return false;
    const center = this.map.getCenter();
    const centerLng = center.lng;
    const centerLat = center.lat;
    let rebuild = forceRebuild;

    if (!this.originInitialized) {
      this.localOrigin[0] = centerLng;
      this.localOrigin[1] = centerLat;
      this.originInitialized = true;
      this.updateOriginElevation();
      this.updateOriginMercator();
      rebuild = true;
    } else if (shouldRebaseLocalOriginTo(this.localOrigin, centerLng, centerLat)) {
      this.localOrigin[0] = centerLng;
      this.localOrigin[1] = centerLat;
      this.updateOriginElevation();
      this.updateOriginMercator();
      rebuild = true;
    }

    writeLocalMeters(centerLng, centerLat, VEGETATION_ORIGIN, this.scratchCenter);
    const centerX = this.scratchCenter[0];
    const centerY = this.scratchCenter[1];

    const bounds = this.map.getBounds();
    writeLocalMeters(bounds.getWest(), bounds.getSouth(), VEGETATION_ORIGIN, this.scratchBoundA);
    writeLocalMeters(bounds.getEast(), bounds.getNorth(), VEGETATION_ORIGIN, this.scratchBoundB);
    const minX = Math.min(this.scratchBoundA[0], this.scratchBoundB[0]);
    const maxX = Math.max(this.scratchBoundA[0], this.scratchBoundB[0]);
    const minY = Math.min(this.scratchBoundA[1], this.scratchBoundB[1]);
    const maxY = Math.max(this.scratchBoundA[1], this.scratchBoundB[1]);

    const minCx = Math.floor((minX - TREE_VIEW_PADDING_M) / TREE_GRID_CELL_M);
    const maxCx = Math.floor((maxX + TREE_VIEW_PADDING_M) / TREE_GRID_CELL_M);
    const minCy = Math.floor((minY - TREE_VIEW_PADDING_M) / TREE_GRID_CELL_M);
    const maxCy = Math.floor((maxY + TREE_VIEW_PADDING_M) / TREE_GRID_CELL_M);
    const radiusSq = TREE_SELECTION_RADIUS_M * TREE_SELECTION_RADIUS_M;

    let count = 0;
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = packTreeGridCell(cx, cy);
        const cell = this.gridCells.get(key);
        if (!cell) continue;
        const x0 = cell.cx * TREE_GRID_CELL_M;
        const x1 = x0 + TREE_GRID_CELL_M;
        const y0 = cell.cy * TREE_GRID_CELL_M;
        const y1 = y0 + TREE_GRID_CELL_M;
        const dx = centerX < x0 ? x0 - centerX : centerX > x1 ? centerX - x1 : 0;
        const dy = centerY < y0 ? y0 - centerY : centerY > y1 ? centerY - y1 : 0;
        if (dx * dx + dy * dy > radiusSq) continue;
        if (count < TREE_GRID_CELL_CAPACITY) {
          this.scratchCells[count] = cell;
          this.scratchCellKeys[count] = key;
          count += 1;
        }
      }
    }

    let same = !rebuild && count === this.visibleCellCount;
    if (same) {
      for (let i = 0; i < count; i++) {
        if (this.visibleCellKeys[i] !== this.scratchCellKeys[i]) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;

    for (let i = 0; i < count; i++) this.visibleCellKeys[i] = this.scratchCellKeys[i];
    this.visibleCellCount = count;
    this.refillVisible(count, centerX, centerY);
    return true;
  }

  private refillVisible(cellCount: number, centerX: number, centerY: number): void {
    const three = this.three;
    if (
      !three ||
      !this.scratchMatrix ||
      !this.scratchPosition ||
      !this.scratchQuaternion ||
      !this.identityQuaternion ||
      !this.scratchScale ||
      !this.yAxis ||
      !this.scratchColor ||
      !this.shadowMesh
    ) {
      return;
    }

    const radiusSq = TREE_SELECTION_RADIUS_M * TREE_SELECTION_RADIUS_M;
    let candidateCount = 0;
    const candidates = this.candidateIndices;
    for (let ci = 0; ci < cellCount; ci++) {
      const cell = this.scratchCells[ci];
      const indices = cell.treeIndices;
      for (let j = 0; j < indices.length; j++) {
        const idx = indices[j];
        const dx = this.gridEast[idx] - centerX;
        const dy = this.gridNorth[idx] - centerY;
        const d2 = dx * dx + dy * dy;
        if (d2 > radiusSq) continue;
        candidates[candidateCount] = idx;
        this.candidateDistances[idx] = d2;
        candidateCount += 1;
      }
    }
    candidates.length = candidateCount;
    candidates.sort(this.compareCandidates);

    const visible = Math.min(candidateCount, TREE_MAX_VISIBLE);
    this.nearSlotCounts.fill(0);
    this.lodSlotCounts.fill(0);
    const terrainOn = Boolean(this.map.getTerrain());

    for (let rank = 0; rank < visible; rank++) {
      const idx = candidates[rank];
      const tree = this.trees[idx];
      const variant = this.treeVariants[idx];
      const lod = rank >= TREE_NEAR_LOD;
      let slot: number;
      if (lod) {
        slot = this.lodSlotCounts[variant];
        this.lodSlotCounts[variant] = slot + 1;
      } else {
        slot = this.nearSlotCounts[variant];
        this.nearSlotCounts[variant] = slot + 1;
      }
      writeLocalMeters(tree.lng, tree.lat, this.localOrigin, this.scratchLocal);
      const rec = this.visibleRecords[rank];
      rec.treeIndex = idx;
      rec.variant = variant;
      rec.lod = lod;
      rec.slot = slot;
      rec.shadowSlot = rank;
      rec.east = this.scratchLocal[0];
      rec.north = this.scratchLocal[1];
      rec.scale = this.treeScales[idx];
      rec.rotation = this.treeRotations[idx];
      let up = 0;
      if (terrainOn && this.hasElev[idx]) up = this.knownElev[idx] - this.originElev;
      rec.elevOffset = up;

      const tintOffset = idx * 3;
      this.scratchColor.setRGB(
        this.treeTints[tintOffset],
        this.treeTints[tintOffset + 1],
        this.treeTints[tintOffset + 2],
      );
      if (lod) {
        this.lodMeshes[variant].setColorAt(slot, this.scratchColor);
      } else {
        const mesh = this.variants[variant];
        mesh.trunk.setColorAt(slot, this.scratchColor);
        mesh.crown.setColorAt(slot, this.scratchColor);
      }
      this.writeVisibleMatrix(rec, up);
    }

    this.visibleCount = visible;
    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const mesh = this.variants[v];
      mesh.trunk.count = this.nearSlotCounts[v];
      mesh.crown.count = this.nearSlotCounts[v];
      mesh.trunk.instanceMatrix.needsUpdate = true;
      mesh.crown.instanceMatrix.needsUpdate = true;
      if (mesh.trunk.instanceColor) mesh.trunk.instanceColor.needsUpdate = true;
      if (mesh.crown.instanceColor) mesh.crown.instanceColor.needsUpdate = true;
      const lodMesh = this.lodMeshes[v];
      lodMesh.count = this.lodSlotCounts[v];
      lodMesh.instanceMatrix.needsUpdate = true;
      if (lodMesh.instanceColor) lodMesh.instanceColor.needsUpdate = true;
    }
    this.shadowMesh.count = visible;
    this.shadowMesh.instanceMatrix.needsUpdate = true;
  }

  private writeVisibleMatrix(rec: VisibleTreeRecord, up: number): void {
    const matrix = this.scratchMatrix;
    const position = this.scratchPosition;
    const quaternion = this.scratchQuaternion;
    const scale = this.scratchScale;
    const yAxis = this.yAxis;
    const identity = this.identityQuaternion;
    const shadow = this.shadowMesh;
    if (!matrix || !position || !quaternion || !scale || !yAxis || !identity || !shadow) return;
    const size = rec.scale;
    position.set(rec.east, up, -rec.north);
    quaternion.setFromAxisAngle(yAxis, rec.rotation);
    scale.set(size, size, size);
    matrix.compose(position, quaternion, scale);
    if (rec.lod) {
      this.lodMeshes[rec.variant].setMatrixAt(rec.slot, matrix);
    } else {
      const mesh = this.variants[rec.variant];
      mesh.trunk.setMatrixAt(rec.slot, matrix);
      mesh.crown.setMatrixAt(rec.slot, matrix);
    }
    scale.set(size * SHADOW_RADIUS, 1, size * SHADOW_RADIUS);
    matrix.compose(position, identity, scale);
    shadow.setMatrixAt(rec.shadowSlot, matrix);
  }

  private markVisibleMatricesDirty(): void {
    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const mesh = this.variants[v];
      mesh.trunk.instanceMatrix.needsUpdate = true;
      mesh.crown.instanceMatrix.needsUpdate = true;
      const lodMesh = this.lodMeshes[v];
      if (lodMesh) lodMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.shadowMesh) this.shadowMesh.instanceMatrix.needsUpdate = true;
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
    for (let i = 0; i < this.visibleCount; i++) {
      const rec = this.visibleRecords[i];
      const idx = rec.treeIndex;
      const tree = this.trees[idx];
      let targetAbs = 0;
      if (terrainOn) {
        this.queryLngLat.lng = tree.lng;
        this.queryLngLat.lat = tree.lat;
        const q = this.map.queryTerrainElevation(this.queryLngLat);
        if (q !== null && Number.isFinite(q)) {
          this.knownElev[idx] = q;
          this.hasElev[idx] = 1;
          targetAbs = q;
        } else if (this.hasElev[idx]) {
          targetAbs = this.knownElev[idx];
        } else {
          targetAbs = nextOriginElev;
        }
      }
      const targetOffset = terrainOn ? targetAbs - nextOriginElev : 0;
      if (!elevationChanged(rec.elevOffset, targetOffset)) continue;
      rec.elevOffset = targetOffset;
      this.writeVisibleMatrix(rec, targetOffset);
      wrote = true;
      changed = true;
    }
    if (wrote) this.markVisibleMatricesDirty();
    return changed;
  }

  render(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput,
  ): void {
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
    if (
      !this.renderer ||
      !this.camera ||
      !three ||
      !renderMv ||
      !renderLocal ||
      !renderProj ||
      !renderScaleVec
    ) {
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
    for (const mesh of this.variants) {
      mesh.trunk.dispose();
      mesh.crown.dispose();
    }
    this.variants = [];
    for (const mesh of this.lodMeshes) mesh.dispose();
    this.lodMeshes = [];
    this.shadowMesh?.dispose();
    this.shadowMesh = null;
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
    this.trees = [];
    this.gridCells.clear();
    this.visibleRecords = [];
    this.visibleCount = 0;
    this.visibleCellCount = 0;
    this.candidateIndices = [];
    this.scratchMatrix = null;
    this.scratchPosition = null;
    this.scratchQuaternion = null;
    this.identityQuaternion = null;
    this.scratchScale = null;
    this.yAxis = null;
    this.scratchColor = null;
    this.renderMv = null;
    this.renderLocal = null;
    this.renderProj = null;
    this.renderScaleVec = null;
    this.ready = false;
    this.active = false;
  }
}
