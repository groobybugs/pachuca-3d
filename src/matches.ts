import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
  MercatorCoordinate,
} from 'maplibre-gl';
import { STADIUM_CLEARANCE_M, STADIUM_HALF_SPAN_M, highestGround, placeLocalFrame, requestAnimationRepaint } from './mapUtils';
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
import { resolveLocalUrl } from './data';
import {
  BALL_RADIUS_M,
  FRAME_INTERVAL_MS,
  MATCHES_DRAW_CALLS,
  MATCHES_LAYER_ID,
  MATCHES_MAX_DIST_M,
  MATCHES_MIN_ZOOM,
  MAX_ACTIVE_PITCHES,
  MAX_PLAYERS_PER_MATCH,
  REFEREE_SHIRT_RGB,
  REFEREE_SHORTS_RGB,
  SKIN_TONES_RGB,
  TEAM_SHIRT_RGB,
  TEAM_SHORTS_RGB,
  MatchSimulation,
  lngLatToLocalMetersInto,
  parsePartidosData,
  selectNearestIndicesInto,
  writePartMatrix,
  type PitchSpec,
} from './matchMath';

export {
  MATCHES_LAYER_ID,
  MATCHES_MIN_ZOOM,
  MATCHES_MAX_DIST_M,
  MAX_ACTIVE_PITCHES,
  MATCHES_DRAW_CALLS,
  MAX_TRIANGLES_PER_PLAYER,
  PLAYER_HEIGHT_M,
  shouldRenderMatches,
  shouldAnimateMatches,
  selectNearestPitches,
  teamSizeForSport,
  soccerTeamSize,
} from './matchMath';

type ThreeNS = typeof import('three');

const MAX_PLAYER_INSTANCES = MAX_ACTIVE_PITCHES * MAX_PLAYERS_PER_MATCH;
const LEG_INSTANCE_CAPACITY = MAX_PLAYER_INSTANCES * 2;

let cachedPartidosPromise: Promise<unknown> | null = null;

function baseHrefSafe(): string {
  return typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/';
}

function getPartidosJson(): Promise<unknown> {
  if (!cachedPartidosPromise) {
    cachedPartidosPromise = fetch(resolveLocalUrl('data/partidos.json', baseHrefSafe()))
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} al leer data/partidos.json`);
        return res.json() as Promise<unknown>;
      })
      .catch((err) => {
        cachedPartidosPromise = null;
        throw err;
      });
  }
  return cachedPartidosPromise;
}

export class Matches3DLayer implements CustomLayerInterface {
  readonly id = MATCHES_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MaplibreMap;
  private mcClass: typeof MercatorCoordinate;
  private readonly origin: [number, number] = [-98.7525, 20.1175];

  private three: ThreeNS | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private renderer: WebGLRenderer | null = null;
  private glContext: WebGLRenderingContext | null = null;
  private rotX: Matrix4 | null = null;
  private projMat: Matrix4 | null = null;
  private localMat: Matrix4 | null = null;
  private scaleVec: Vector3 | null = null;

  private shirtMesh: InstancedMesh | null = null;
  private shortsMesh: InstancedMesh | null = null;
  private headMesh: InstancedMesh | null = null;
  private legsMesh: InstancedMesh | null = null;
  private ballMesh: InstancedMesh | null = null;
  private geometries: BufferGeometry[] = [];
  private materials: Material[] = [];

  private pitches: PitchSpec[] = [];
  private pitchEast: Float64Array = new Float64Array(0);
  private pitchNorth: Float64Array = new Float64Array(0);
  private pitchUx: Float64Array = new Float64Array(0);
  private pitchUy: Float64Array = new Float64Array(0);
  private pitchVx: Float64Array = new Float64Array(0);
  private pitchVy: Float64Array = new Float64Array(0);
  private pitchElevAbs: Float64Array = new Float64Array(0);

  private simByPitch: Array<MatchSimulation | null> = [];
  private readonly activeSims: Array<MatchSimulation | null> = [null, null, null];
  private readonly selIndices = new Int32Array(MAX_ACTIVE_PITCHES);
  private readonly selDists = new Float64Array(MAX_ACTIVE_PITCHES);
  private readonly prevSelected = new Int32Array(MAX_ACTIVE_PITCHES).fill(-1);
  private selectedCount = 0;
  private inRange = false;
  private activePlayerCount = 0;

  private loadPromise: Promise<void> | null = null;
  private failed = false;
  private ready = false;
  private active = false;
  private playing = true;
  private mode3d = true;
  private disposed = false;
  private simDirty = true;
  private lastFrameMs = 0;

  private originElev = 0;
  private mcX = 0;
  private mcY = 0;
  private mcOriginElev = Number.NaN;
  private readonly scratchLocal = { east: 0, north: 0 };
  private readonly scratchLL = { lng: 0, lat: 0 };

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

  isPlaying(): boolean {
    return this.playing;
  }

  setPlaying(playing: boolean): void {
    this.playing = Boolean(playing);
    this.lastFrameMs = 0;
    if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
  }

  setMode3D(is3d: boolean): void {
    this.mode3d = Boolean(is3d);
    this.lastFrameMs = 0;
    this.updateSelection();
    this.updateActive();
    if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
  }

  setDetailEnabled(_enabled: boolean): void {
    // Visibility is governed by 3D mode, zoom >= 17 and 600 m pitch proximity.
  }

  getRenderState(): {
    ready: boolean;
    active: boolean;
    playing: boolean;
    pitches: number;
    players: number;
    drawCalls: number;
  } {
    return {
      ready: this.ready,
      active: this.active,
      playing: this.playing,
      pitches: this.selectedCount,
      players: this.activePlayerCount,
      drawCalls: MATCHES_DRAW_CALLS,
    };
  }

  handleCameraChange(): void {
    const changed = this.updateSelection();
    this.updateActive();
    if (changed) {
      this.refreshElevations();
      this.simDirty = true;
      if (this.ready) this.writeInstances();
    }
    if (!this.disposed && this.computeCanAnimate()) this.map.triggerRepaint();
  }

  handleIdle(): void {
    if (!this.ready || this.disposed) return;
    // El relieve puede cargar después de elegir la cancha: sin esto los jugadores quedan bajo el césped.
    this.refreshElevations();
    this.simDirty = true;
    this.handleCameraChange();
  }

  handleTerrainChange(): void {
    if (!this.ready || this.disposed) return;
    this.refreshElevations();
    this.simDirty = true;
    if (this.ready) this.writeInstances();
    if (this.computeCanAnimate()) this.map.triggerRepaint();
  }

  retryIfFailed(): void {
    if (this.disposed || !this.failed || this.ready) return;
    this.failed = false;
    void this.ensureLoaded();
  }

  /**
   * Simulation & render tick shared by render() and tests.
   * Capped at 30 simulation steps/s. Only calls map.triggerRepaint() while animation is
   * allowed (3D, zoom >= 17, pitch within 600 m, playing, tab visible, no reduced motion).
   */
  tick(nowMs: number): boolean {
    if (this.disposed) return false;
    const changed = this.updateSelection();
    this.updateActive();
    if (changed) {
      this.refreshElevations();
      this.simDirty = true;
    }

    if (!this.computeCanAnimate()) {
      this.lastFrameMs = 0;
      if (this.ready && this.simDirty) this.writeInstances();
      return false;
    }

    if (!this.ready) return false;

    if (this.lastFrameMs === 0) this.lastFrameMs = nowMs;
    const elapsed = nowMs - this.lastFrameMs;
    if (elapsed >= FRAME_INTERVAL_MS - 1) {
      const dt = Math.min(0.1, Math.max(0, elapsed / 1000));
      for (let s = 0; s < MAX_ACTIVE_PITCHES; s++) {
        const sim = this.activeSims[s];
        if (sim) sim.step(dt);
      }
      this.lastFrameMs = nowMs;
      this.simDirty = true;
    }

    if (this.simDirty) this.writeInstances();
    requestAnimationRepaint(this.map);
    return true;
  }

  private computeCanAnimate(): boolean {
    // Inline equivalent of shouldAnimateMatches(visible: this.active, ...) with zero allocations.
    const tabHidden = typeof document !== 'undefined' && Boolean(document.hidden);
    return Boolean(!this.disposed && this.ready && this.active && this.playing && !tabHidden && !this.reducedMotion);
  }

  private updateActive(): void {
    const zoom = this.map.getZoom();
    const next = Boolean(
      !this.disposed &&
        this.ready &&
        this.mode3d &&
        this.inRange &&
        Number.isFinite(zoom) &&
        zoom >= MATCHES_MIN_ZOOM,
    );
    this.active = next;
  }

  /** Recompute the up to 3 nearest pitches within 600 m using preallocated typed arrays. */
  private updateSelection(): boolean {
    const prev0 = this.prevSelected[0];
    const prev1 = this.prevSelected[1];
    const prev2 = this.prevSelected[2];

    this.selectedCount = 0;
    for (let s = 0; s < MAX_ACTIVE_PITCHES; s++) this.activeSims[s] = null;

    if (this.pitches.length > 0 && typeof this.map.getCenter === 'function') {
      const c = this.map.getCenter();
      if (c && Number.isFinite(c.lng) && Number.isFinite(c.lat)) {
        const n = selectNearestIndicesInto(
          this.pitches,
          c.lng,
          c.lat,
          this.selIndices,
          this.selDists,
          MATCHES_MAX_DIST_M,
          MAX_ACTIVE_PITCHES,
        );
        this.selectedCount = n;
        for (let s = 0; s < n; s++) {
          const pi = this.selIndices[s];
          let sim = this.simByPitch[pi];
          if (!sim) {
            sim = new MatchSimulation(this.pitches[pi]);
            this.simByPitch[pi] = sim;
          }
          this.activeSims[s] = sim;
        }
      }
    }

    this.inRange = this.selectedCount > 0;
    this.prevSelected[0] = this.selectedCount > 0 ? this.selIndices[0] : -1;
    this.prevSelected[1] = this.selectedCount > 1 ? this.selIndices[1] : -1;
    this.prevSelected[2] = this.selectedCount > 2 ? this.selIndices[2] : -1;

    return prev0 !== this.prevSelected[0] || prev1 !== this.prevSelected[1] || prev2 !== this.prevSelected[2];
  }

  private refreshElevations(): void {
    const terrainOn = Boolean(
      this.map.getTerrain && this.map.getTerrain() && typeof this.map.queryTerrainElevation === 'function',
    );
    if (!terrainOn) {
      this.originElev = 0;
      this.pitchElevAbs.fill(Number.NaN);
      this.updateMercatorOriginCache();
      return;
    }
    this.scratchLL.lng = this.origin[0];
    this.scratchLL.lat = this.origin[1];
    try {
      const q0 = this.map.queryTerrainElevation(this.scratchLL);
      if (q0 !== null && Number.isFinite(q0)) this.originElev = q0;
    } catch {
      // Keep previous origin elevation when tile not ready.
    }
    for (let s = 0; s < this.selectedCount; s++) {
      const pi = this.prevSelected[s];
      if (pi < 0 || pi >= this.pitches.length) continue;
      const p = this.pitches[pi];
      this.scratchLL.lng = p.lng;
      this.scratchLL.lat = p.lat;
      try {
        const top = p.stadium ? highestGround(this.map, p.lng, p.lat, STADIUM_HALF_SPAN_M) : null;
        const q = p.stadium ? (top === null ? null : top + STADIUM_CLEARANCE_M) : this.map.queryTerrainElevation(this.scratchLL);
        if (q !== null && Number.isFinite(q)) this.pitchElevAbs[pi] = q;
      } catch {
        // Keep previous cached pitch elevation.
      }
    }
    this.updateMercatorOriginCache();
  }

  private updateMercatorOriginCache(): void {
    if (!this.mcClass || this.mcOriginElev === this.originElev) return;
    this.scratchLL.lng = this.origin[0];
    this.scratchLL.lat = this.origin[1];
    const coord = this.mcClass.fromLngLat(this.scratchLL, this.originElev);
    this.mcX = coord.x;
    this.mcY = coord.y;
    this.mcOriginElev = this.originElev;
  }

  /** Write all active players, legs and balls into preallocated InstancedMesh buffers (zero allocations). */
  private writeInstances(): void {
    if (
      !this.shirtMesh ||
      !this.shortsMesh ||
      !this.headMesh ||
      !this.legsMesh ||
      !this.ballMesh ||
      !this.three
    ) {
      return;
    }
    const shirtArr = this.shirtMesh.instanceMatrix.array as Float32Array;
    const shortsArr = this.shortsMesh.instanceMatrix.array as Float32Array;
    const headArr = this.headMesh.instanceMatrix.array as Float32Array;
    const legArr = this.legsMesh.instanceMatrix.array as Float32Array;
    const ballArr = this.ballMesh.instanceMatrix.array as Float32Array;

    const shirtCol = this.shirtMesh.instanceColor ? (this.shirtMesh.instanceColor.array as Float32Array) : null;
    const shortsCol = this.shortsMesh.instanceColor ? (this.shortsMesh.instanceColor.array as Float32Array) : null;
    const headCol = this.headMesh.instanceColor ? (this.headMesh.instanceColor.array as Float32Array) : null;
    const legCol = this.legsMesh.instanceColor ? (this.legsMesh.instanceColor.array as Float32Array) : null;

    const terrainOn = Boolean(this.map.getTerrain && this.map.getTerrain());
    let pCount = 0;
    let legCount = 0;
    let bCount = 0;

    for (let s = 0; s < MAX_ACTIVE_PITCHES; s++) {
      const sim = this.activeSims[s];
      const pi = this.prevSelected[s];
      if (!sim || pi < 0 || pi >= this.pitches.length) continue;

      const ce = this.pitchEast[pi];
      const cn = this.pitchNorth[pi];
      const ux = this.pitchUx[pi];
      const uy = this.pitchUy[pi];
      const vx = this.pitchVx[pi];
      const vy = this.pitchVy[pi];

      let groundOffset = 0.06;
      if (terrainOn) {
        const pe = this.pitchElevAbs[pi];
        if (Number.isFinite(pe)) groundOffset = pe - this.originElev + 0.06;
      }

      const players = sim.players;
      for (let i = 0; i < players.length && pCount < MAX_PLAYER_INSTANCES; i++) {
        const p = players[i];
        const east = ce + p.x * ux + p.y * vx;
        const north = cn + p.x * uy + p.y * vy;
        const dirE = p.fx * ux + p.fy * vx;
        const dirN = p.fx * uy + p.fy * vy;
        const rotY = Math.atan2(dirE, -dirN);

        const runFactor = Math.min(1, p.speed / 3);
        const bob = Math.abs(Math.sin(p.phase)) * 0.04 * runFactor;
        const bodyUp = groundOffset + bob;

        writePartMatrix(shirtArr, pCount * 16, east, bodyUp, north, rotY, 0, 1, 1, 1);
        writePartMatrix(shortsArr, pCount * 16, east, bodyUp, north, rotY, 0, 1, 1, 1);
        writePartMatrix(headArr, pCount * 16, east, bodyUp, north, rotY, 0, 1, 1, 1);

        const shirtRGB = p.isReferee ? REFEREE_SHIRT_RGB : TEAM_SHIRT_RGB[p.team === 1 ? 1 : 0];
        const shortsRGB = p.isReferee ? REFEREE_SHORTS_RGB : TEAM_SHORTS_RGB[p.team === 1 ? 1 : 0];
        const skinRGB = SKIN_TONES_RGB[p.skin % SKIN_TONES_RGB.length];

        if (shirtCol) {
          shirtCol[pCount * 3] = shirtRGB[0];
          shirtCol[pCount * 3 + 1] = shirtRGB[1];
          shirtCol[pCount * 3 + 2] = shirtRGB[2];
        }
        if (shortsCol) {
          shortsCol[pCount * 3] = shortsRGB[0];
          shortsCol[pCount * 3 + 1] = shortsRGB[1];
          shortsCol[pCount * 3 + 2] = shortsRGB[2];
        }
        if (headCol) {
          headCol[pCount * 3] = skinRGB[0];
          headCol[pCount * 3 + 1] = skinRGB[1];
          headCol[pCount * 3 + 2] = skinRGB[2];
        }

        // Two running legs per player in one InstancedMesh (2 instances per player).
        const rE = dirN;
        const rN = -dirE;
        const hipUp = groundOffset + 0.8 + bob;
        const swing = Math.sin(p.phase) * 0.68 * runFactor;
        for (let leg = 0; leg < 2 && legCount < LEG_INSTANCE_CAPACITY; leg++) {
          const sideSign = leg === 0 ? -1 : 1;
          const legSwing = leg === 0 ? swing : -swing;
          const hipE = east + rE * 0.11 * sideSign;
          const hipN = north + rN * 0.11 * sideSign;
          writePartMatrix(legArr, legCount * 16, hipE, hipUp, hipN, rotY, -legSwing, 1, 1, 1);
          if (legCol) {
            legCol[legCount * 3] = skinRGB[0];
            legCol[legCount * 3 + 1] = skinRGB[1];
            legCol[legCount * 3 + 2] = skinRGB[2];
          }
          legCount++;
        }

        pCount++;
      }

      // Visible ball (centre height z above ground in sim; radius floor safety).
      if (bCount < MAX_ACTIVE_PITCHES) {
        const b = sim.ball;
        const eastB = ce + b.x * ux + b.y * vx;
        const northB = cn + b.x * uy + b.y * vy;
        const upB = groundOffset + Math.max(BALL_RADIUS_M, b.z);
        const roll = sim.time * 4;
        writePartMatrix(ballArr, bCount * 16, eastB, upB, northB, roll, roll * 0.7, 1, 1, 1);
        bCount++;
      }
    }

    this.activePlayerCount = pCount;
    this.shirtMesh.count = pCount;
    this.shortsMesh.count = pCount;
    this.headMesh.count = pCount;
    this.legsMesh.count = legCount;
    this.ballMesh.count = bCount;

    this.shirtMesh.instanceMatrix.needsUpdate = true;
    this.shortsMesh.instanceMatrix.needsUpdate = true;
    this.headMesh.instanceMatrix.needsUpdate = true;
    this.legsMesh.instanceMatrix.needsUpdate = true;
    this.ballMesh.instanceMatrix.needsUpdate = true;
    if (shirtCol) this.shirtMesh.instanceColor!.needsUpdate = true;
    if (shortsCol) this.shortsMesh.instanceColor!.needsUpdate = true;
    if (headCol) this.headMesh.instanceColor!.needsUpdate = true;
    if (legCol) this.legsMesh.instanceColor!.needsUpdate = true;
    this.simDirty = false;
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

  ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const [threeMod, partidosRaw] = await Promise.all([import('three'), getPartidosJson()]);
      if (this.disposed) return;

      const pitches = parsePartidosData(partidosRaw);
      this.pitches = pitches;
      const n = pitches.length;
      this.pitchEast = new Float64Array(n);
      this.pitchNorth = new Float64Array(n);
      this.pitchUx = new Float64Array(n);
      this.pitchUy = new Float64Array(n);
      this.pitchVx = new Float64Array(n);
      this.pitchVy = new Float64Array(n);
      this.pitchElevAbs = new Float64Array(n).fill(Number.NaN);
      this.simByPitch = new Array<MatchSimulation | null>(n).fill(null);

      for (let i = 0; i < n; i++) {
        lngLatToLocalMetersInto(pitches[i].lng, pitches[i].lat, this.origin, this.scratchLocal);
        this.pitchEast[i] = this.scratchLocal.east;
        this.pitchNorth[i] = this.scratchLocal.north;
        const th = (pitches[i].heading * Math.PI) / 180;
        this.pitchUx[i] = Math.sin(th);
        this.pitchUy[i] = Math.cos(th);
        this.pitchVx[i] = Math.cos(th);
        this.pitchVy[i] = -Math.sin(th);
      }

      this.three = threeMod;
      const scene = new threeMod.Scene();
      const hemi = new threeMod.HemisphereLight(0xfdf7ec, 0x6b7660, 1.35);
      const sun = new threeMod.DirectionalLight(0xffe9cf, 1.75);
      sun.position.set(-60, 90, 40);
      scene.add(hemi, sun);

      const shirtGeo = new threeMod.BoxGeometry(0.46, 0.42, 0.28);
      shirtGeo.translate(0, 1.22, 0);
      const shortsGeo = new threeMod.BoxGeometry(0.44, 0.24, 0.27);
      shortsGeo.translate(0, 0.9, 0);
      const headGeo = new threeMod.OctahedronGeometry(0.16, 0);
      headGeo.scale(0.85, 1, 0.85);
      headGeo.translate(0, 1.59, 0); // top at 1.59 + 0.16 = 1.75 m
      const legGeo = new threeMod.BoxGeometry(0.16, 0.8, 0.17);
      legGeo.translate(0, -0.4, 0); // hip pivot at local origin
      const ballGeo = new threeMod.IcosahedronGeometry(0.23, 0);
      this.geometries.push(shirtGeo, shortsGeo, headGeo, legGeo, ballGeo);

      const partMat = new threeMod.MeshLambertMaterial({ color: 0xffffff });
      const ballMat = new threeMod.MeshLambertMaterial({
        color: 0xffffff,
        emissive: 0x333333,
      });
      this.materials.push(partMat, ballMat);

      const white = new threeMod.Color(1, 1, 1);
      const makePartMesh = (geo: BufferGeometry, cap: number): InstancedMesh => {
        const mesh = new threeMod.InstancedMesh(geo, partMat, cap);
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
        for (let i = 0; i < cap; i++) mesh.setColorAt(i, white);
        if (mesh.instanceColor) mesh.instanceColor.setUsage(threeMod.DynamicDrawUsage);
        mesh.count = 0;
        scene.add(mesh);
        return mesh;
      };

      this.shirtMesh = makePartMesh(shirtGeo, MAX_PLAYER_INSTANCES);
      this.shortsMesh = makePartMesh(shortsGeo, MAX_PLAYER_INSTANCES);
      this.headMesh = makePartMesh(headGeo, MAX_PLAYER_INSTANCES);
      this.legsMesh = makePartMesh(legGeo, LEG_INSTANCE_CAPACITY);

      const ballMesh = new threeMod.InstancedMesh(ballGeo, ballMat, MAX_ACTIVE_PITCHES);
      ballMesh.frustumCulled = false;
      ballMesh.instanceMatrix.setUsage(threeMod.DynamicDrawUsage);
      ballMesh.count = 0;
      scene.add(ballMesh);
      this.ballMesh = ballMesh;

      this.scene = scene;
      this.rotX = new threeMod.Matrix4().makeRotationX(Math.PI / 2);
      this.projMat = new threeMod.Matrix4();
      this.localMat = new threeMod.Matrix4();
      this.scaleVec = new threeMod.Vector3();

      this.ready = true;
      this.failed = false;
      this.updateSelection();
      this.refreshElevations();
      this.updateActive();
      this.simDirty = true;
      this.writeInstances();
      if (this.glContext) this.ensureRenderer(this.glContext);
      if (this.computeCanAnimate()) this.map.triggerRepaint();
    })().catch((err) => {
      this.loadPromise = null;
      if (!this.disposed) {
        this.failed = true;
        console.warn('Matches3DLayer load failed', err);
      }
    });
    return this.loadPromise;
  }

  private attachMapListeners(): void {
    if (this.listenersAttached) return;
    this.map.on('move', this.handleMoveEvent);
    this.map.on('idle', this.handleIdleEvent);
    this.map.on('terrain', this.handleTerrainEvent);
    this.listenersAttached = true;
  }

  private detachMapListeners(): void {
    if (!this.listenersAttached) return;
    this.map.off('move', this.handleMoveEvent);
    this.map.off('idle', this.handleIdleEvent);
    this.map.off('terrain', this.handleTerrainEvent);
    this.listenersAttached = false;
  }

  private handleMoveEvent = (): void => this.handleCameraChange();
  private handleIdleEvent = (): void => this.handleIdle();
  private handleTerrainEvent = (): void => this.handleTerrainChange();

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

  render(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput,
  ): void {
    if (this.disposed || !this.ready || !this.scene) return;
    this.tick(typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!this.active || !this.rotX || !this.projMat || !this.localMat || !this.scaleVec) return;

    const defaultProj = options as unknown as {
      defaultProjectionData?: { mainMatrix?: ArrayLike<number> };
      modelViewProjectionMatrix?: ArrayLike<number>;
    };
    const mv = defaultProj.defaultProjectionData?.mainMatrix ?? defaultProj.modelViewProjectionMatrix;
    if (!mv) return;

    if (!this.renderer || !this.camera) {
      const glCtx = this.glContext ?? gl;
      this.glContext = glCtx as WebGLRenderingContext;
      this.ensureRenderer(glCtx);
    }
    if (!this.renderer || !this.camera) return;

    this.updateMercatorOriginCache();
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
    this.shirtMesh?.dispose();
    this.shortsMesh?.dispose();
    this.headMesh?.dispose();
    this.legsMesh?.dispose();
    this.ballMesh?.dispose();
    this.shirtMesh = null;
    this.shortsMesh = null;
    this.headMesh = null;
    this.legsMesh = null;
    this.ballMesh = null;
    for (let i = 0; i < this.geometries.length; i++) this.geometries[i].dispose();
    this.geometries = [];
    for (let i = 0; i < this.materials.length; i++) this.materials[i].dispose();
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
    this.simByPitch = [];
    this.activeSims[0] = null;
    this.activeSims[1] = null;
    this.activeSims[2] = null;
    this.pitches = [];
    this.ready = false;
    this.active = false;
  }
}
