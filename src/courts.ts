import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  ExpressionSpecification,
  LayerSpecification,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import { sharedJson } from './data';
import type {
  BufferGeometry,
  InstancedMesh,
  Material,
  Matrix4,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { placeLocalFrame } from './mapUtils';

type ThreeNS = typeof import('three');

export const COURT_SOURCE = 'court-markings';
export const COURT_LINE_LAYER = 'court-markings';
export const COURT_PROPS_LAYER_ID = 'court-props-3d';
export const COURT_MARK_MIN_ZOOM = 16;
export const COURT_PROPS_MIN_ZOOM = 16.5;
export const COURT_LINE_WIDTH_M = 0.12;
export const COURT_PROP_RADIUS_M = 900;
export const COURT_ORIGIN_REBASE_M = 1000;
export const ELEVATION_EPSILON = 0.05;

export const COURT_SOURCE_ATTRIBUTION =
  'Canchas: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API';

const ROAD_ANCHORS = [
  'roads-casing',
  'roads-local-casing',
  'roads-major',
  'roads-secondary',
  'roads-local',
  'roads-path',
];
const BUILDING_ANCHORS = ['buildings-3d'];
const INSTALL_FLAG = '__courtMarkingsPromise';
const ORDER_FLAG = '__courtOrderListener';

export interface CourtProp {
  type: 'goal' | 'hoop';
  lng: number;
  lat: number;
  heading: number;
}

interface CourtFile {
  lines: number[][][];
  props: CourtProp[];
}

interface VisibleProp {
  index: number;
  slot: number;
  kind: 0 | 1;
  east: number;
  north: number;
  heading: number;
  elevOffset: number;
}

export function courtLineWidthExpr(): ExpressionSpecification {
  // MapLibre exige 'zoom' en el interpolate de nivel superior: 1 px fijo hasta que 0.12 m reales lo superan.
  const pxAt = (zoom: number): number => (COURT_LINE_WIDTH_M * 2 ** zoom) / (78271.517 * Math.cos((20.12 * Math.PI) / 180));
  const onePxZoom = 22 - Math.log2(pxAt(22));
  return ['interpolate', ['exponential', 2], ['zoom'], onePxZoom, 1, 22, pxAt(22)] as unknown as ExpressionSpecification;
}

export function courtLayerDefinition(): LayerSpecification {
  return {
    id: COURT_LINE_LAYER,
    type: 'line',
    source: COURT_SOURCE,
    minzoom: COURT_MARK_MIN_ZOOM,
    layout: { 'line-cap': 'butt', 'line-join': 'miter' },
    paint: {
      'line-color': '#ffffff',
      'line-width': courtLineWidthExpr(),
      'line-opacity': 1,
    },
  };
}

export function shouldRenderCourtProps(v: { ready: boolean; is3d: boolean; zoom: number }): boolean {
  return Boolean(v.ready && v.is3d && Number.isFinite(v.zoom) && v.zoom >= COURT_PROPS_MIN_ZOOM);
}

/** Distancia aproximada en metros. Misma proyección local que la vegetación. */
export function courtPropDistanceM(
  lng: number,
  lat: number,
  centerLng: number,
  centerLat: number,
): number {
  const latMid = ((lat + centerLat) * 0.5 * Math.PI) / 180;
  const dx = ((lng - centerLng) * Math.PI) / 180 * 6378137 * Math.cos(latMid);
  const dy = ((lat - centerLat) * Math.PI) / 180 * 6378137;
  return Math.hypot(dx, dy);
}

export function isCourtPropInRange(distanceM: number, radiusM = COURT_PROP_RADIUS_M): boolean {
  return distanceM <= radiusM;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function parseCourtData(raw: unknown): CourtFile {
  if (!isRecord(raw) || !Array.isArray(raw.lines) || !Array.isArray(raw.props)) {
    throw new Error('canchas.json no tiene lines y props');
  }
  const lines: number[][][] = [];
  for (const line of raw.lines) {
    if (!Array.isArray(line) || line.length < 2) continue;
    const coords: number[][] = [];
    let ok = true;
    for (const pt of line) {
      if (!Array.isArray(pt) || pt.length < 2 || !isFiniteNum(pt[0]) || !isFiniteNum(pt[1])) {
        ok = false;
        break;
      }
      coords.push([pt[0], pt[1]]);
    }
    if (ok && coords.length >= 2) lines.push(coords);
  }
  const props: CourtProp[] = [];
  for (const item of raw.props) {
    if (!Array.isArray(item) || item.length < 4) continue;
    const type = item[0];
    if (type !== 'goal' && type !== 'hoop') continue;
    if (!isFiniteNum(item[1]) || !isFiniteNum(item[2]) || !isFiniteNum(item[3])) continue;
    props.push({ type, lng: item[1], lat: item[2], heading: item[3] });
  }
  return { lines, props };
}

function linesToGeoJSON(lines: number[][][]): {
  type: 'FeatureCollection';
  features: Array<{ type: 'Feature'; properties: Record<string, never>; geometry: { type: 'LineString'; coordinates: number[][] } }>;
} {
  return {
    type: 'FeatureCollection',
    features: lines.map((coordinates) => ({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates },
    })),
  };
}

function findAnchor(map: MaplibreMap): string | undefined {
  for (const id of [...ROAD_ANCHORS, ...BUILDING_ANCHORS]) {
    if (map.getLayer(id)) return id;
  }
  return undefined;
}

/** Marcas blancas encima de green-pitch-* y debajo de vialidades y edificios. */
export function ensureCourtLayerOrder(map: MaplibreMap): void {
  if (!map.getLayer(COURT_LINE_LAYER)) return;
  const layers = map.getStyle().layers.map((l) => l.id);
  const anchor = findAnchor(map);
  const anchorIdx = anchor ? layers.indexOf(anchor) : layers.length;
  let lastPitch = -1;
  for (let i = 0; i < anchorIdx; i++) {
    if (layers[i].startsWith('green-pitch-')) lastPitch = i;
  }
  let beforeId = anchor;
  if (lastPitch >= 0) {
    const next = layers[lastPitch + 1];
    if (next === COURT_LINE_LAYER) {
      const myIdx = layers.indexOf(COURT_LINE_LAYER);
      if (!anchor || myIdx < anchorIdx) return;
      beforeId = anchor;
    } else if (next) {
      beforeId = next;
    }
  }
  if (anchor && beforeId) {
    const beforeIdx = layers.indexOf(beforeId);
    if (beforeIdx < 0 || beforeIdx > anchorIdx) beforeId = anchor;
  }
  const myIdx = layers.indexOf(COURT_LINE_LAYER);
  const targetIdx = beforeId ? layers.indexOf(beforeId) : layers.length;
  if (beforeId && myIdx === targetIdx - 1) return;
  if (!beforeId && myIdx === layers.length - 1) return;
  if (beforeId) map.moveLayer(COURT_LINE_LAYER, beforeId);
  else map.moveLayer(COURT_LINE_LAYER);
}

/**
 * Líneas blancas de cancha desde zoom 16. Idempotente.
 * URL relativa, sin force-cache. El coordinador no necesita tocar el estilo.
 */
export function installCourts(map: MaplibreMap): Promise<void> {
  const bag = map as unknown as Record<string, unknown>;
  const existing = bag[INSTALL_FLAG] as Promise<void> | undefined;
  if (existing) return existing;

  const promise = (async () => {
    const parsed = parseCourtData(await sharedJson('data/canchas.json'));
    if (!map.getSource(COURT_SOURCE)) {
      map.addSource(COURT_SOURCE, {
        type: 'geojson',
        data: linesToGeoJSON(parsed.lines),
        attribution: COURT_SOURCE_ATTRIBUTION,
      });
    }
    if (!map.getLayer(COURT_LINE_LAYER)) {
      const anchor = findAnchor(map);
      const layer = courtLayerDefinition();
      if (anchor) map.addLayer(layer, anchor);
      else map.addLayer(layer);
    }
    ensureCourtLayerOrder(map);
    if (!bag[ORDER_FLAG]) {
      bag[ORDER_FLAG] = true;
      let scheduled = false;
      map.on('styledata', () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!map.getSource(COURT_SOURCE)) return;
          try {
            ensureCourtLayerOrder(map);
          } catch {
            // Estilo en transición.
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

const EARTH = 2 * Math.PI * 6378137;

function writeLocalMeters(lng: number, lat: number, origin: [number, number], out: [number, number]): void {
  const lat0 = (origin[1] * Math.PI) / 180;
  const s = 1 / (EARTH * Math.cos(lat0));
  const x0 = (origin[0] + 180) / 360;
  const y0 = (1 - Math.asinh(Math.tan(lat0)) / Math.PI) / 2;
  const cl = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (cl * Math.PI) / 180;
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2;
  out[0] = (x - x0) / s;
  out[1] = -(y - y0) / s;
}

function mergeParts(three: ThreeNS, parts: BufferGeometry[]): BufferGeometry {
  const opened = parts.map((g) => (g.index ? g.toNonIndexed() : g));
  let count = 0;
  for (const g of opened) count += g.getAttribute('position').count;
  const pos = new Float32Array(count * 3);
  const nrm = new Float32Array(count * 3);
  let cursor = 0;
  for (const g of opened) {
    const p = g.getAttribute('position').array as Float32Array;
    const n = g.getAttribute('normal').array as Float32Array;
    pos.set(p, cursor);
    nrm.set(n, cursor);
    cursor += p.length;
  }
  const geo = new three.BufferGeometry();
  geo.setAttribute('position', new three.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new three.BufferAttribute(nrm, 3));
  return geo;
}

function box(
  three: ThreeNS,
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
): BufferGeometry {
  const geo = new three.BoxGeometry(width, height, depth);
  geo.translate(x, y, z);
  return geo;
}

/** Portería representativa (7.32 x 2.44 m). Cara hacia -Z (norte con rotación 0). */
function buildGoalGeometry(three: ThreeNS): BufferGeometry {
  const w = 7.32;
  const h = 2.44;
  const t = 0.12;
  const parts = [
    box(three, t, h, t, -w / 2, h / 2, 0),
    box(three, t, h, t, w / 2, h / 2, 0),
    box(three, w, t, t, 0, h, 0),
  ];
  for (let i = 0; i < 5; i++) {
    const x = -w / 2 + (w * i) / 4;
    parts.push(box(three, 0.03, h * 0.92, 0.02, x, h * 0.46, 0.45));
  }
  parts.push(box(three, w, 0.03, 0.02, 0, 0.08, 0.7));
  return mergeParts(three, parts);
}

/** Aro representativo. Tablero en z=0, aro hacia -Z, poste hacia +Z. */
function buildHoopGeometry(three: ThreeNS): BufferGeometry {
  const back = box(three, 1.8, 1.05, 0.06, 0, 3.425, 0);
  const pole = box(three, 0.12, 3.35, 0.12, 0, 1.67, 0.2);
  const rim = new three.TorusGeometry(0.225, 0.018, 6, 14);
  rim.rotateX(Math.PI / 2);
  rim.translate(0, 3.05, -0.28);
  return mergeParts(three, [pole, back, rim]);
}

/**
 * Porterías y aros como InstancedMesh desde zoom 16.5, a menos de 900 m del centro.
 * Misma técnica de renderer, elevación y matriz que Vegetation3DLayer. Como mucho 2 draw calls.
 */
export class CourtProps3DLayer implements CustomLayerInterface {
  readonly id = COURT_PROPS_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private mode3d = true;
  private ready = false;
  private disposed = false;
  private active = false;
  private listenersAttached = false;
  private originReady = false;
  private loadPromise: Promise<void> | null = null;

  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private three: ThreeNS | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;
  private goalMesh: InstancedMesh | null = null;
  private hoopMesh: InstancedMesh | null = null;
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];

  private props: CourtProp[] = [];
  private headings: Float64Array = new Float64Array(0);
  private knownElev = new Float64Array(0);
  private hasElev = new Uint8Array(0);
  private visible: VisibleProp[] = [];

  private localOrigin: [number, number] = [-98.7525, 20.1175];
  private originElev = 0;
  private originMercX = 0;
  private originMercY = 0;

  private scratchMatrix: Matrix4 | null = null;
  private scratchPosition: Vector3 | null = null;
  private scratchQuaternion: Quaternion | null = null;
  private scratchScale: Vector3 | null = null;
  private yAxis: Vector3 | null = null;
  private renderMv: Matrix4 | null = null;
  private renderLocal: Matrix4 | null = null;
  private renderProj: Matrix4 | null = null;
  private renderScaleVec: Vector3 | null = null;
  private scratchLocal: [number, number] = [0, 0];
  private queryLngLat = { lng: 0, lat: 0 };

  constructor(map: MaplibreMap, mercatorCoordinate: typeof MercatorCoordinate) {
    this.map = map;
    this.mcClass = mercatorCoordinate;
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.glContext = gl;
    this.attachListeners();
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

  handleCameraChange(): void {
    this.updateActive(false);
  }

  private attachListeners(): void {
    if (this.listenersAttached) return;
    this.map.on('idle', this.onIdle);
    this.map.on('terrain', this.onTerrain);
    this.map.on('move', this.onMove);
    this.listenersAttached = true;
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    this.map.off('idle', this.onIdle);
    this.map.off('terrain', this.onTerrain);
    this.map.off('move', this.onMove);
    this.listenersAttached = false;
  }

  private onIdle = (): void => {
    if (!this.ready || this.disposed) return;
    const selection = this.updateActive(false);
    const elev = this.refreshElevations();
    if ((selection || elev) && !this.disposed) this.map.triggerRepaint();
  };

  private onTerrain = (): void => {
    if (!this.ready || this.disposed) return;
    this.updateActive(true);
    if (this.refreshElevations() && !this.disposed) this.map.triggerRepaint();
  };

  private onMove = (): void => {
    this.handleCameraChange();
  };

  private updateActive(forceRepaint: boolean): boolean {
    if (this.disposed) return false;
    const next = shouldRenderCourtProps({
      ready: this.ready,
      is3d: this.mode3d,
      zoom: this.map.getZoom(),
    });
    const changed = next !== this.active;
    this.active = next;
    const selection = this.ready ? this.syncVisible(false) : false;
    if ((changed || selection) && forceRepaint && !this.disposed) this.map.triggerRepaint();
    return changed || selection;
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
      const [threeMod, raw] = await Promise.all([import('three'), sharedJson('data/canchas.json')]);
      if (this.disposed) return;
      const parsed = parseCourtData(raw);
      this.props = parsed.props;
      this.headings = new Float64Array(parsed.props.length);
      this.knownElev = new Float64Array(parsed.props.length);
      this.hasElev = new Uint8Array(parsed.props.length);
      let goals = 0;
      let hoops = 0;
      for (let i = 0; i < parsed.props.length; i++) {
        this.headings[i] = (parsed.props[i].heading * Math.PI) / 180;
        if (parsed.props[i].type === 'goal') goals += 1;
        else hoops += 1;
      }

      const scene = new threeMod.Scene();
      const hemi = new threeMod.HemisphereLight(0xfdf5e8, 0x8c7d67, 1.18);
      const sun = new threeMod.DirectionalLight(0xffe7c7, 2.05);
      sun.position.set(-70, 95, 38);
      sun.castShadow = false;
      scene.add(hemi, sun);

      const goalMaterial = new threeMod.MeshLambertMaterial({
        color: 0xf4f1ea,
      });
      const hoopMaterial = new threeMod.MeshLambertMaterial({
        color: 0xe07a2f,
      });
      const goalGeo = buildGoalGeometry(threeMod);
      const hoopGeo = buildHoopGeometry(threeMod);
      const goalMesh = new threeMod.InstancedMesh(goalGeo, goalMaterial, Math.max(1, goals));
      const hoopMesh = new threeMod.InstancedMesh(hoopGeo, hoopMaterial, Math.max(1, hoops));
      for (const mesh of [goalMesh, hoopMesh]) {
        mesh.count = 0;
        mesh.visible = false;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
      }
      scene.add(goalMesh, hoopMesh);

      this.three = threeMod;
      this.scene = scene;
      this.goalMesh = goalMesh;
      this.hoopMesh = hoopMesh;
      this.geometries = [goalGeo, hoopGeo];
      this.materials = [goalMaterial, hoopMaterial];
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
      this.updateOriginElevation();
      this.updateOriginMercator();
      this.updateActive(true);
      if (!this.disposed) this.map.triggerRepaint();
    })().catch((err) => {
      if (!this.disposed) {
        this.ready = false;
        this.loadPromise = null;
        this.active = false;
        console.warn(
          '[atlas] Porterías 3D no disponibles:',
          err instanceof Error ? err.message : String(err),
        );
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

  private syncVisible(force: boolean): boolean {
    if (!this.ready || !this.goalMesh || !this.hoopMesh) return false;
    const center = this.map.getCenter();
    const show = this.active;
    if (!this.originReady) {
      this.localOrigin[0] = center.lng;
      this.localOrigin[1] = center.lat;
      this.originReady = true;
      this.updateOriginElevation();
      this.updateOriginMercator();
      force = true;
    } else if (courtPropDistanceM(this.localOrigin[0], this.localOrigin[1], center.lng, center.lat) > COURT_ORIGIN_REBASE_M) {
      this.localOrigin[0] = center.lng;
      this.localOrigin[1] = center.lat;
      this.updateOriginElevation();
      this.updateOriginMercator();
      force = true;
    }
    if (!show) {
      const had = this.visible.length > 0;
      this.visible = [];
      this.goalMesh.count = 0;
      this.hoopMesh.count = 0;
      this.goalMesh.visible = false;
      this.hoopMesh.visible = false;
      return had || force;
    }

    const next: VisibleProp[] = [];
    let goalSlot = 0;
    let hoopSlot = 0;
    for (let i = 0; i < this.props.length; i++) {
      const prop = this.props[i];
      const dist = courtPropDistanceM(prop.lng, prop.lat, center.lng, center.lat);
      if (!isCourtPropInRange(dist)) continue;
      writeLocalMeters(prop.lng, prop.lat, this.localOrigin, this.scratchLocal);
      const kind: 0 | 1 = prop.type === 'goal' ? 0 : 1;
      const slot = kind === 0 ? goalSlot++ : hoopSlot++;
      let up = 0;
      if (this.map.getTerrain() && this.hasElev[i]) up = this.knownElev[i] - this.originElev;
      next.push({
        index: i,
        slot,
        kind,
        east: this.scratchLocal[0],
        north: this.scratchLocal[1],
        heading: this.headings[i],
        elevOffset: up,
      });
    }

    let same = !force && next.length === this.visible.length;
    if (same) {
      for (let i = 0; i < next.length; i++) {
        if (next[i].index !== this.visible[i].index) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;
    this.visible = next;
    this.goalMesh.count = goalSlot;
    this.hoopMesh.count = hoopSlot;
    this.goalMesh.visible = goalSlot > 0;
    this.hoopMesh.visible = hoopSlot > 0;
    for (const rec of next) this.writeMatrix(rec);
    this.goalMesh.instanceMatrix.needsUpdate = true;
    this.hoopMesh.instanceMatrix.needsUpdate = true;
    return true;
  }

  private writeMatrix(rec: VisibleProp): void {
    const matrix = this.scratchMatrix;
    const position = this.scratchPosition;
    const quaternion = this.scratchQuaternion;
    const scale = this.scratchScale;
    const yAxis = this.yAxis;
    if (!matrix || !position || !quaternion || !scale || !yAxis) return;
    const mesh = rec.kind === 0 ? this.goalMesh : this.hoopMesh;
    if (!mesh) return;
    position.set(rec.east, rec.elevOffset, -rec.north);
    quaternion.setFromAxisAngle(yAxis, -rec.heading);
    scale.set(1, 1, 1);
    matrix.compose(position, quaternion, scale);
    mesh.setMatrixAt(rec.slot, matrix);
  }

  private refreshElevations(): boolean {
    if (!this.ready || this.visible.length === 0) return false;
    const terrainOn = Boolean(this.map.getTerrain());
    let nextOrigin = 0;
    if (terrainOn) {
      const q = this.map.queryTerrainElevation(this.localOrigin);
      if (q !== null && Number.isFinite(q)) nextOrigin = q;
      else nextOrigin = this.originElev;
    }
    let changed = false;
    if (Math.abs(nextOrigin - this.originElev) > 0.001) {
      this.originElev = nextOrigin;
      this.updateOriginMercator();
      changed = true;
    }
    if (!terrainOn) return changed;
    let wrote = false;
    for (const rec of this.visible) {
      const prop = this.props[rec.index];
      this.queryLngLat.lng = prop.lng;
      this.queryLngLat.lat = prop.lat;
      const q = this.map.queryTerrainElevation(this.queryLngLat);
      let abs = nextOrigin;
      if (q !== null && Number.isFinite(q)) {
        this.knownElev[rec.index] = q;
        this.hasElev[rec.index] = 1;
        abs = q;
      } else if (this.hasElev[rec.index]) {
        abs = this.knownElev[rec.index];
      }
      const offset = abs - nextOrigin;
      if (Math.abs(offset - rec.elevOffset) <= ELEVATION_EPSILON) continue;
      rec.elevOffset = offset;
      this.writeMatrix(rec);
      wrote = true;
      changed = true;
    }
    if (wrote) {
      if (this.goalMesh) this.goalMesh.instanceMatrix.needsUpdate = true;
      if (this.hoopMesh) this.hoopMesh.instanceMatrix.needsUpdate = true;
    }
    return changed;
  }

  render(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput,
  ): void {
    if (this.disposed || !this.ready || !this.active || !this.scene || !this.rotX) return;
    if (this.visible.length === 0) return;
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
    const renderMv = this.renderMv;
    const renderLocal = this.renderLocal;
    const renderProj = this.renderProj;
    const renderScaleVec = this.renderScaleVec;
    if (!this.renderer || !this.camera || !renderMv || !renderLocal || !renderProj || !renderScaleVec) return;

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

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachListeners();
    this.goalMesh?.dispose();
    this.hoopMesh?.dispose();
    this.goalMesh = null;
    this.hoopMesh = null;
    for (const geo of this.geometries) geo.dispose();
    this.geometries = [];
    for (const mat of this.materials) mat.dispose();
    this.materials = [];
    this.scene?.clear();
    this.scene = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.camera = null;
    this.three = null;
    this.rotX = null;
    this.ready = false;
    this.active = false;
    this.visible = [];
  }
}
