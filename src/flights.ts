import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import type { BufferGeometry, InstancedMesh, Material, Matrix4, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from 'three';
import { buildCraft, type CraftKind, type CraftModel } from './aircraftGeometry';
import { resolveLocalUrl } from './data';
import {
  FLIGHTS_MIN_ZOOM,
  PLANE_COUNT,
  buildCircuit,
  buildHeliRoutes,
  parseFlightData,
  sampleHeli,
  samplePlane,
  writeCraftMatrix,
  type CircuitTable,
  type CraftState,
  type FlightData,
  type HeliRoute,
} from './flightMath';
import { placeLocalFrame, requestAnimationRepaint } from './mapUtils';
import { lngLatToLocalMetersInto } from './matchMath';

export const FLIGHTS_LAYER_ID = 'flights-3d';
/** Cinco modelos, palas, discos y sombras. */
export const FLIGHTS_DRAW_CALLS = 8;

type ThreeNS = typeof import('three');
const KINDS: readonly CraftKind[] = ['single', 'twin', 'jet', 'heli', 'heliLarge'];
/** Avión que vuela en cada turno del circuito y helicóptero de cada ruta. */
const PLANES: readonly CraftKind[] = ['single', 'twin', 'jet', 'single'];
const HELIS: readonly CraftKind[] = ['heli', 'heliLarge', 'heli'];
const MAX_CRAFT = 12;
const MAX_BLADES = 40;
const ORIGIN: readonly [number, number] = [-98.783, 20.0767];
const EARTH_M = 2 * Math.PI * 6378137;
/** De lejos una avioneta mide dos pixeles: en vuelo se agranda, en tierra conserva su tamaño real. */
const MAX_AIR_SCALE = 3.2;
const WATCH_MS = 700;

export class Flights3DLayer implements CustomLayerInterface {
  readonly id = FLIGHTS_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private three: ThreeNS | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private gl: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;
  private projMat: Matrix4 | null = null;
  private localMat: Matrix4 | null = null;
  private scaleVec: Vector3 | null = null;

  private data: FlightData | null = null;
  private circuit: CircuitTable | null = null;
  private heliRoutes: HeliRoute[] = [];
  private models = new Map<CraftKind, CraftModel>();
  private meshes = new Map<CraftKind, InstancedMesh>();
  private blades: InstancedMesh | null = null;
  private discs: InstancedMesh | null = null;
  private shadows: InstancedMesh | null = null;
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];

  private parkedEast = new Float64Array(0);
  private parkedNorth = new Float64Array(0);
  private parkedGround = new Float64Array(0);
  private padElevation = new Float64Array(0);
  private readonly planeGround = new Float64Array(PLANE_COUNT);
  private airportElevation = 0;
  private readonly positions = new Float64Array(MAX_CRAFT * 3);
  private moving = 0;

  private readonly state: CraftState = { east: 0, north: 0, height: 0, heading: 0, pitch: 0, bank: 0 };
  private readonly lngLat = { lng: 0, lat: 0 };
  private readonly x0 = (ORIGIN[0] + 180) / 360;
  private readonly y0 = (1 - Math.asinh(Math.tan((ORIGIN[1] * Math.PI) / 180)) / Math.PI) / 2;
  private readonly perMeter = 1 / (EARTH_M * Math.cos((ORIGIN[1] * Math.PI) / 180));

  private loading: Promise<void> | null = null;
  private ready = false;
  private playing = true;
  private mode3d = true;
  private disposed = false;
  private inView = false;
  private clock = 0;
  private lastMs = 0;
  private watch: ReturnType<typeof setInterval> | null = null;
  private motion: MediaQueryList | null = null;

  constructor(private readonly map: MaplibreMap) {}

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext): void {
    this.gl = gl;
    this.map.on('idle', this.refreshGround);
    this.map.on('terrain', this.refreshGround);
    if (typeof window !== 'undefined') {
      window.addEventListener?.('atlas-life', this.onLife as EventListener);
      this.motion = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
    }
    this.watch = setInterval(this.checkEntering, WATCH_MS);
    void this.ensureLoaded();
  }

  onRemove(): void {
    this.dispose();
  }

  setMode3D(enabled: boolean): void {
    this.mode3d = enabled;
    if (this.ready && this.visible()) this.map.triggerRepaint();
  }

  getRenderState(): { ready: boolean; active: boolean; inView: boolean; moving: number; drawCalls: number } {
    return { ready: this.ready, active: this.visible(), inView: this.inView, moving: this.moving, drawCalls: FLIGHTS_DRAW_CALLS };
  }

  private visible(): boolean {
    return this.ready && !this.disposed && this.mode3d && this.map.getZoom() >= FLIGHTS_MIN_ZOOM;
  }

  private animating(): boolean {
    const hidden = typeof document !== 'undefined' && Boolean(document.hidden);
    return this.visible() && this.playing && !hidden && !this.motion?.matches;
  }

  private readonly onLife = (ev: Event): void => {
    this.playing = Boolean((ev as CustomEvent<unknown>).detail);
    this.lastMs = 0;
    if (this.animating()) this.map.triggerRepaint();
  };

  /** Fuera de cuadro no se dibuja: cada tanto se revisa si alguna aeronave ya entró a la vista. */
  private readonly checkEntering = (): void => {
    if (this.inView || !this.animating() || this.map.isMoving()) return;
    this.advance(performance.now());
    this.write();
    if (this.anyInView()) this.map.triggerRepaint();
  };

  private readonly refreshGround = (): void => {
    if (!this.ready || !this.data) return;
    const { runway, parked, pads } = this.data;
    this.airportElevation = this.elevation((runway[0][0] + runway[1][0]) / 2, (runway[0][1] + runway[1][1]) / 2, this.airportElevation);
    for (let i = 0; i < parked.length; i++) this.parkedGround[i] = this.elevation(parked[i][0], parked[i][1], this.parkedGround[i]);
    for (let i = 0; i < pads.length; i++) this.padElevation[i] = this.elevation(pads[i][0], pads[i][1], this.padElevation[i] - pads[i][2]) + pads[i][2];
  };

  private elevation(lng: number, lat: number, fallback: number): number {
    if (!this.map.getTerrain?.()) return 0;
    this.lngLat.lng = lng;
    this.lngLat.lat = lat;
    const q = this.map.queryTerrainElevation(this.lngLat);
    return q !== null && Number.isFinite(q) ? q : fallback;
  }

  private groundAt(east: number, north: number, fallback: number): number {
    const y = this.y0 - north * this.perMeter;
    return this.elevation(
      (this.x0 + east * this.perMeter) * 360 - 180,
      (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI,
      fallback,
    );
  }

  private advance(now: number): void {
    if (this.lastMs > 0) this.clock += Math.min(2, Math.max(0, (now - this.lastMs) / 1000));
    this.lastMs = now;
  }

  /** Coloca todas las aeronaves en los búferes de instancias, sin crear objetos. */
  private write(): void {
    const { circuit, blades, discs, shadows } = this;
    if (!circuit || !blades || !discs || !shadows) return;
    const zoomScale = Math.min(MAX_AIR_SCALE, Math.max(1, 2 ** (16.6 - this.map.getZoom())));
    for (const mesh of this.meshes.values()) mesh.count = 0;
    blades.count = discs.count = shadows.count = 0;
    this.moving = 0;
    const s = this.state;
    for (let i = 0; i < PLANE_COUNT; i++) {
      samplePlane(circuit, i, this.clock, s);
      const near = Math.max(0, 1 - s.height / 60);
      let ground = this.planeGround[i];
      if (s.height < 200) ground = this.planeGround[i] = this.groundAt(s.east, s.north, ground || this.airportElevation);
      const up = this.airportElevation + s.height + (ground - this.airportElevation) * near;
      this.place(PLANES[i], up, 1 + (zoomScale - 1) * Math.min(1, s.height / 80), s.height < 200 ? ground : Number.NaN, up - ground, true);
    }
    for (let i = 0; i < this.heliRoutes.length; i++) {
      const [a, b] = this.data!.heliRoutes[i];
      sampleHeli(this.heliRoutes[i], this.padElevation[a], this.padElevation[b], this.clock, s);
      const pad = Math.min(Math.abs(s.height - this.padElevation[a]), Math.abs(s.height - this.padElevation[b]));
      this.place(HELIS[i], s.height, 1 + (zoomScale - 1) * Math.min(1, pad / 80), Number.NaN, 0, true);
    }
    s.pitch = s.bank = 0;
    for (let i = 0; i < this.parkedEast.length; i++) {
      s.east = this.parkedEast[i];
      s.north = this.parkedNorth[i];
      s.heading = (this.data!.parked[i][2] * Math.PI) / 180;
      this.place('single', this.parkedGround[i], 1, this.parkedGround[i], 0, false);
    }
    for (const mesh of this.meshes.values()) mesh.instanceMatrix.needsUpdate = true;
    blades.instanceMatrix.needsUpdate = discs.instanceMatrix.needsUpdate = shadows.instanceMatrix.needsUpdate = true;
  }

  private place(kind: CraftKind, up: number, scale: number, ground: number, above: number, running: boolean): void {
    const mesh = this.meshes.get(kind)!;
    const model = this.models.get(kind)!;
    const m = mesh.instanceMatrix.array as Float32Array;
    const o = mesh.count++ * 16;
    writeCraftMatrix(m, o, this.state, up, scale);
    if (running) {
      const p = this.moving++ * 3;
      this.positions[p] = this.state.east;
      this.positions[p + 1] = up;
      this.positions[p + 2] = -this.state.north;
    }
    for (const spinner of model.spinners) {
      const [x, y, z] = spinner.at;
      const px = m[o] * x + m[o + 4] * y + m[o + 8] * z + m[o + 12];
      const py = m[o + 1] * x + m[o + 5] * y + m[o + 9] * z + m[o + 13];
      const pz = m[o + 2] * x + m[o + 6] * y + m[o + 10] * z + m[o + 14];
      const a = o + (spinner.axis === 'x' ? 4 : 0);
      const b = o + (spinner.axis === 'z' ? 4 : 8);
      const n = o + (spinner.axis === 'x' ? 0 : spinner.axis === 'y' ? 4 : 8);
      const r = spinner.radius;
      const angle = running ? this.clock * (spinner.axis === 'y' ? 23 : 41) : 0.6;
      for (let k = 0; k < spinner.blades; k++) {
        const c = Math.cos(angle + (k * Math.PI) / 2);
        const s = Math.sin(angle + (k * Math.PI) / 2);
        const chord = 0.1 + r * 0.045;
        const t = this.blades!.instanceMatrix.array as Float32Array;
        const q = this.blades!.count++ * 16;
        for (let i = 0; i < 3; i++) {
          t[q + i] = (m[a + i] * c + m[b + i] * s) * 2 * r;
          t[q + 4 + i] = m[n + i] * 0.06;
          t[q + 8 + i] = (m[b + i] * c - m[a + i] * s) * chord;
        }
        t[q + 12] = px; t[q + 13] = py; t[q + 14] = pz; t[q + 15] = 1;
      }
      if (!running) continue;
      const t = this.discs!.instanceMatrix.array as Float32Array;
      const q = this.discs!.count++ * 16;
      for (let i = 0; i < 3; i++) {
        t[q + i] = m[a + i] * r;
        t[q + 4 + i] = m[b + i] * r;
        t[q + 8 + i] = m[n + i];
      }
      t[q + 12] = px; t[q + 13] = py; t[q + 14] = pz; t[q + 15] = 1;
    }
    if (Number.isNaN(ground)) return;
    const t = this.shadows!.instanceMatrix.array as Float32Array;
    const q = this.shadows!.count++ * 16;
    const r = model.shadow * scale * Math.max(0, 1 - above / 200);
    t.fill(0, q, q + 16);
    t[q] = r; t[q + 6] = -r; t[q + 9] = 1;
    t[q + 12] = this.state.east; t[q + 13] = ground + 0.3; t[q + 14] = -this.state.north; t[q + 15] = 1;
  }

  private anyInView(): boolean {
    const e = this.projMat?.elements;
    if (!e) return true;
    for (let i = 0; i < this.moving; i++) {
      const x = this.positions[i * 3];
      const y = this.positions[i * 3 + 1];
      const z = this.positions[i * 3 + 2];
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w <= 0) continue;
      if (Math.abs(e[0] * x + e[4] * y + e[8] * z + e[12]) < 1.08 * w && Math.abs(e[1] * x + e[5] * y + e[9] * z + e[13]) < 1.12 * w) return true;
    }
    return false;
  }

  ensureLoaded(): Promise<void> {
    this.loading ??= (async () => {
      const [three, raw] = await Promise.all([
        import('three'),
        fetch(resolveLocalUrl('data/vuelos.json', typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status} al leer data/vuelos.json`);
          return r.json() as Promise<unknown>;
        }),
      ]);
      if (this.disposed) return;
      const data = parseFlightData(raw);
      this.data = data;
      this.circuit = buildCircuit(data, ORIGIN);
      this.heliRoutes = buildHeliRoutes(data, ORIGIN);
      this.parkedEast = new Float64Array(data.parked.length);
      this.parkedNorth = new Float64Array(data.parked.length);
      this.parkedGround = new Float64Array(data.parked.length);
      this.padElevation = Float64Array.from(data.pads, (p) => p[2]);
      const local = { east: 0, north: 0 };
      data.parked.forEach((p, i) => {
        lngLatToLocalMetersInto(p[0], p[1], ORIGIN, local);
        this.parkedEast[i] = local.east;
        this.parkedNorth[i] = local.north;
      });
      this.three = three;
      this.buildScene(three);
      this.ready = true;
      this.refreshGround();
      if (this.visible()) this.map.triggerRepaint();
    })().catch((err) => {
      this.loading = null;
      if (!this.disposed) console.warn('Vuelos no disponibles', err);
    });
    return this.loading;
  }

  private buildScene(three: ThreeNS): void {
    const scene = new three.Scene();
    const sun = new three.DirectionalLight(0xffe9cf, 1.75);
    sun.position.set(-60, 90, 40);
    scene.add(new three.HemisphereLight(0xfdf7ec, 0x8b917e, 1.45), sun);
    const body = new three.MeshLambertMaterial({ vertexColors: true });
    const blade = new three.MeshLambertMaterial({ color: 0x2a2c2f, side: three.DoubleSide });
    const disc = new three.MeshBasicMaterial({ color: 0xdfe6ea, transparent: true, opacity: 0.2, side: three.DoubleSide, depthWrite: false });
    const shadow = new three.MeshBasicMaterial({ color: 0x1b1f18, transparent: true, opacity: 0.26, side: three.DoubleSide, depthWrite: false });
    this.materials.push(body, blade, disc, shadow);
    const add = (geometry: BufferGeometry, material: Material, capacity: number): InstancedMesh => {
      const mesh = new three.InstancedMesh(geometry, material, capacity);
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(three.DynamicDrawUsage);
      mesh.count = 0;
      this.geometries.push(geometry);
      scene.add(mesh);
      return mesh;
    };
    for (const kind of KINDS) {
      const model = buildCraft(kind);
      const geometry = new three.BufferGeometry();
      geometry.setAttribute('position', new three.BufferAttribute(model.mesh.positions, 3));
      geometry.setAttribute('normal', new three.BufferAttribute(model.mesh.normals, 3));
      geometry.setAttribute('color', new three.BufferAttribute(model.mesh.colors, 3));
      this.models.set(kind, model);
      this.meshes.set(kind, add(geometry, body, MAX_CRAFT));
    }
    const circle = new three.CircleGeometry(1, 20);
    this.shadows = add(circle, shadow, MAX_CRAFT);
    this.blades = add(new three.BoxGeometry(1, 1, 1), blade, MAX_BLADES);
    this.discs = add(circle, disc, MAX_BLADES);
    this.scene = scene;
    this.rotX = new three.Matrix4().makeRotationX(Math.PI / 2);
    this.projMat = new three.Matrix4();
    this.localMat = new three.Matrix4();
    this.scaleVec = new three.Vector3();
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.visible() || !this.three || !this.scene || !this.projMat || !this.localMat || !this.scaleVec || !this.rotX) {
      this.inView = false;
      this.lastMs = 0;
      return;
    }
    const matrix = options.defaultProjectionData?.mainMatrix;
    if (!matrix) return;
    const animating = this.animating();
    if (animating) this.advance(performance.now());
    this.write();

    this.projMat.fromArray(matrix as unknown as number[]);
    placeLocalFrame(this.map, this.localMat, this.scaleVec, this.x0, this.y0, ORIGIN[1], 0).multiply(this.rotX);
    this.projMat.multiply(this.localMat);
    this.inView = this.anyInView();
    if (animating && this.inView) requestAnimationRepaint(this.map);

    if (!this.renderer || !this.camera) {
      this.camera = new this.three.PerspectiveCamera();
      this.renderer = new this.three.WebGLRenderer({ canvas: this.map.getCanvas(), context: (this.gl ?? gl) as WebGLRenderingContext, antialias: true });
      this.renderer.autoClear = false;
      this.renderer.toneMapping = this.three.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.05;
      this.renderer.outputColorSpace = this.three.SRGBColorSpace;
    }
    this.camera.projectionMatrix.copy(this.projMat);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
    this.renderer.resetState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.watch) clearInterval(this.watch);
    this.map.off('idle', this.refreshGround);
    this.map.off('terrain', this.refreshGround);
    if (typeof window !== 'undefined') window.removeEventListener?.('atlas-life', this.onLife as EventListener);
    for (const mesh of [...this.meshes.values(), this.blades, this.discs, this.shadows]) mesh?.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.renderer?.dispose();
    this.scene = null;
    this.renderer = null;
    this.ready = false;
  }
}
