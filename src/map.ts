import maplibregl from 'maplibre-gl';
import type { GeoJSONSource, LayerSpecification } from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import { openArchive } from './archive';
import {
  INITIAL_PITCH,
  INITIAL_ZOOM,
  PILOT_BBOX,
  parseCityInfo,
  parseLandmarks,
  pickFocusCenter,
  resolveLocalUrl,
  toHeightSource,
} from './data';
import { formatLocaleHeight, onLocaleChange, t } from './i18n';
import { Landmarks3DLayer } from './models3d';
import { DISTRICT_LAYER_ID, District3DLayer, collectHiddenBuildingIds } from './district';
import type { CityChunksLayer } from './cityChunks';
import {
  CITY_SOURCE,
  DEM_SOURCE,
  LANDMARKS_SOURCE,
  buildBaseStyle,
  cityLayerDefinitions,
  landmarksGeoJSON,
} from './style';
import { setFarFacadesMode } from './farFacades';
import { installGreen } from './green';
import { closeWithBack, keepGraphics } from './visit';
import { cacheTerrainCoords, cacheTerrainZoom, calmRepaints, keepLineWidthsInMeters, throttleIdle } from './mapUtils';
import { Vegetation3DLayer } from './vegetation';
import { buildDemSource, probeDem, registerAtlasProtocols } from './terrain';
import type { AtlasStatus, CityInfo, HeightSource, Landmark } from './types';

/** Edificios que reemplaza cada modelo 3D (hide_ids de su meta.json). */
const MODEL_BUILDING_IDS: Readonly<Record<string, readonly number[]>> = {
  'estadio-hidalgo': [15847, 15850, 15851, 15852, 15853, 15854, 15855, 15856, 15857, 15862, 15863, 15864, 15866],
  'plaza-toros-vicente-segura': [106659, 106665, 106666, 106667],
};

export interface AtlasCallbacks {
  onStatus: (status: AtlasStatus) => void;
  onLandmarks: (items: Landmark[], dropped: number) => void;
  onSelect: (landmark: Landmark | null) => void;
  onCamera: (info: { bearing: number; pitch: number; zoom: number; center: [number, number] }) => void;
  onToast: (message: string) => void;
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadInfoOnce(): Promise<{ ok: true; value: CityInfo } | { ok: false; reason: string }> {
  try {
    const raw = await fetchJson(resolveLocalUrl('data/info.json'));
    const parsed = parseCityInfo(raw);
    return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, reason: parsed.reason };
  } catch (err) {
    return { ok: false, reason: `No se pudo leer data/info.json (${err instanceof Error ? err.message : 'error de red'})` };
  }
}

async function loadLandmarksOnce(): Promise<
  { ok: true; items: Landmark[]; dropped: number } | { ok: false; reason: string }
> {
  try {
    const raw = await fetchJson(resolveLocalUrl('landmarks/index.json'));
    const parsed = parseLandmarks(raw);
    return parsed.ok
      ? { ok: true, items: parsed.value.items, dropped: parsed.value.dropped }
      : { ok: false, reason: parsed.reason };
  } catch (err) {
    return { ok: false, reason: `No se pudo leer landmarks/index.json (${err instanceof Error ? err.message : 'error de red'})` };
  }
}

export function isSafeExternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface PopupAvoidRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const POPUP_AVOID_SELECTORS = [
  '.map-controls',
  '.lang-switcher',
  '.brand-plate',
  '.legend-card',
  '.places-panel',
  '.place-detail',
  '.attribution-bar',
  '.data-banner',
  '.sources-pop',
];

/** Hueco libre para la ficha de edificio: dentro de pantalla y sin solapar controles ni tarjetas fijas. */
export function findFreePopupPosition(
  anchorX: number,
  anchorY: number,
  width: number,
  height: number,
  viewWidth: number,
  viewHeight: number,
  avoid: readonly PopupAvoidRect[],
  gap = 6,
): { x: number; y: number } {
  const margin = 8;
  const maxX = Math.max(margin, viewWidth - width - margin);
  const maxY = Math.max(margin, viewHeight - height - margin);
  const preferredX = anchorX - width / 2;
  const preferredY = anchorY - height - 12;
  const fits = (x: number, y: number): boolean => {
    for (const r of avoid) {
      if (x + width > r.left - gap && x < r.right + gap && y + height > r.top - gap && y < r.bottom + gap) return false;
    }
    return true;
  };
  let best: { x: number; y: number } | null = null;
  let bestDist = Infinity;
  const consider = (rawX: number, rawY: number): void => {
    const x = Math.min(maxX, Math.max(margin, Math.round(rawX)));
    const y = Math.min(maxY, Math.max(margin, Math.round(rawY)));
    if (!fits(x, y)) return;
    const d = (x - preferredX) ** 2 + (y - preferredY) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = { x, y };
    }
  };
  consider(preferredX, preferredY);
  consider(anchorX - width - 16, anchorY - height / 2);
  consider(anchorX + 16, anchorY - height / 2);
  consider(anchorX - width / 2, anchorY + 14);
  if (best) return best;
  const step = 12;
  for (let y = margin; y <= maxY; y += step) {
    for (let x = margin; x <= maxX; x += step) consider(x, y);
  }
  if (best) return best;
  return { x: Math.min(maxX, Math.max(margin, Math.round(preferredX))), y: Math.min(maxY, Math.max(margin, Math.round(preferredY))) };
}

type ButtonGoal = { center: [number, number]; zoom: number; pitch: number; bearing: number };

const LANDMARK_INTERACTIVE_LAYERS = ['landmarks-halo', 'landmarks-dot', 'landmarks-label'];
const EMPTY_DISTRICT_IDS: readonly number[] = [];

type PopupSourceKey =
  | 'popup.source.measured'
  | 'popup.source.floors'
  | 'popup.source.inegi'
  | 'popup.source.google'
  | 'popup.source.estimated'
  | 'popup.source.unknown';

const POPUP_SOURCE_KEYS: Record<HeightSource | 'unknown', PopupSourceKey> = {
  measured: 'popup.source.measured',
  floors: 'popup.source.floors',
  inegi: 'popup.source.inegi',
  google: 'popup.source.google',
  estimated: 'popup.source.estimated',
  unknown: 'popup.source.unknown',
};

export class AtlasController {
  readonly map: maplibregl.Map;
  private cb: AtlasCallbacks;
  private info: CityInfo | null = null;
  private items: Landmark[] = [];
  private focusCenter: [number, number];
  private userInteracted = false;
  private buttonGoal: ButtonGoal | null = null;
  private citySourceAdded = false;
  private hillshadeAdded = false;
  private demSourceAdded = false;
  private modelsLayer: Landmarks3DLayer | null = null;
  private districtLayer: District3DLayer | null = null;
  private cityChunksLayer: CityChunksLayer | null = null;
  private cityChunksRequested = false;
  private extras: typeof import('./extras') | null = null;
  private vegetationLayer: Vegetation3DLayer | null = null;
  private detailEnabled = true;
  private covered: { ids: readonly number[]; chunkIds: readonly number[]; hideClock: boolean; all: ReadonlySet<number> } = {
    ids: EMPTY_DISTRICT_IDS, chunkIds: EMPTY_DISTRICT_IDS, hideClock: false, all: new Set(),
  };
  private selectedId: string | null = null;
  private selectedFeatureIdx: number | null = null;
  private clockBuildingHidden = false;
  private modelBuildingIds: readonly number[] = [];
  private mergedIds: { base: readonly number[]; ids: readonly number[] } | null = null;
  private is3d = true;
  private reliefEnabled = false;
  private demElevation = 0;
  private popup: maplibregl.Popup | null = null;
  private popupBack = closeWithBack(() => void this.popup?.remove());
  private styleLoaded = false;
  private status: AtlasStatus;

  private constructor(
    container: HTMLElement,
    cb: AtlasCallbacks,
    initialCenter: [number, number],
    infoResult: Awaited<ReturnType<typeof loadInfoOnce>>,
    landmarksResult: Awaited<ReturnType<typeof loadLandmarksOnce>>,
  ) {
    this.cb = cb;
    this.focusCenter = [...initialCenter];
    this.info = infoResult.ok ? infoResult.value : null;
    this.items = landmarksResult.ok ? landmarksResult.items : [];
    const bbox = this.info ? this.info.bbox : PILOT_BBOX;

    registerAtlasProtocols();
    this.status = {
      info: infoResult.ok ? { state: 'ready' } : { state: 'error', reason: infoResult.reason },
      tiles: { state: 'loading' },
      landmarks: landmarksResult.ok
        ? { state: 'ready', count: landmarksResult.items.length, dropped: landmarksResult.dropped }
        : { state: 'error', reason: landmarksResult.reason, count: 0, dropped: 0 },
      dem: { available: false, enabled: false, reason: this.info?.dem ? 'Comprobando relieve local…' : 'Relieve no declarado en info.json' },
      models3d: { loaded: 0, failed: 0, lods: {} },
      is3d: true,
      pitch: INITIAL_PITCH,
    };

    this.map = new maplibregl.Map({
      container,
      style: buildBaseStyle(bbox, this.items),
      center: initialCenter,
      zoom: INITIAL_ZOOM,
      pitch: INITIAL_PITCH,
      bearing: -14,
      minZoom: 11,
      maxZoom: 20.5,
      renderWorldCopies: false,
      attributionControl: false,
      touchPitch: true,
      fadeDuration: 200,
    });
    const isSmall = Math.min(window.innerWidth, window.innerHeight) < 768;
    this.map.setPixelRatio(Math.min(window.devicePixelRatio || 1, isSmall ? 1.5 : 2));
    this.setupProtocolsOnce();

    const canvas = this.map.getCanvas();
    const markInteracted = () => {
      this.userInteracted = true;
      this.buttonGoal = null;
    };
    canvas.addEventListener('pointerdown', markInteracted, { passive: true });
    canvas.addEventListener('wheel', markInteracted, { passive: true });

    this.map.on('load', () => {
      this.styleLoaded = true;
      this.attachModelsLayer();
      this.attachDistrictLayer();
      void this.loadCityTiles();
      void this.refreshDem();
      if (landmarksResult.ok) this.cb.onLandmarks(this.items, landmarksResult.dropped);
      this.emitStatus();
    });

    this.map.on('move', () => {
      const c = this.map.getCenter();
      this.status.pitch = this.map.getPitch();
      this.cb.onCamera({
        bearing: this.map.getBearing(),
        pitch: this.map.getPitch(),
        zoom: this.map.getZoom(),
        center: [c.lng, c.lat],
      });
      this.districtLayer?.handleCameraChange();
    });

    keepGraphics(this.map);
    calmRepaints(this.map);
    throttleIdle(this.map);
    cacheTerrainZoom(this.map, (value) => maplibregl.LngLat.convert(value));
    cacheTerrainCoords(this.map);
    keepLineWidthsInMeters(this.map);
    this.bindTerrainElevationGuard();
    this.map.on('idle', () => {
      // El DEM de destino puede terminar de cargar después del vuelo.
      const ground = this.map.getTerrain() && this.map.queryTerrainElevation(this.map.getCenter());
      if (ground != null && ground > 0 && Math.abs(this.map.getCenterElevation() - ground) > 1) this.map.setCenterElevation(ground);
      this.modelsLayer?.handleMapMove();
    });

    // Mientras carga el relieve fino MapLibre contesta con el burdo. Al llegar, se avisa a todas las capas
    // para que edificios, árboles y coches vuelvan a asentarse; si no, quedaban corridos en las laderas.
    let finerRelief = false;
    let seated = false;
    this.map.on('sourcedata', (ev) => {
      if (ev.sourceId !== DEM_SOURCE || !ev.tile) return;
      finerRelief = true;
      // La primera tesela sube el suelo unos 2 400 m: se avisa ya, sin esperar el reposo, o la ciudad queda enterrada.
      if (seated || !this.map.getTerrain() || !this.map.queryTerrainElevation(this.map.getCenter())) return;
      seated = true;
      this.map.fire('terrain');
    });
    this.map.on('idle', () => {
      if (!finerRelief || !this.reliefEnabled) return;
      finerRelief = false;
      this.map.fire('terrain');
    });
    this.map.on('terrain', () => {
      this.modelsLayer?.onTerrainChange(this.demElevation);
    });

    this.map.on('click', (e) => this.handleMapClick(e));

    for (const layerId of LANDMARK_INTERACTIVE_LAYERS) {
      this.map.on('mouseenter', layerId, () => {
        canvas.style.cursor = 'pointer';
      });
      this.map.on('mouseleave', layerId, () => {
        canvas.style.cursor = '';
      });
    }

    window.addEventListener('atlas-detail', this.onAtlasDetail);
    this.map.on('remove', () => {
      window.removeEventListener('atlas-detail', this.onAtlasDetail);
    });

    this.cb.onLandmarks(this.items, landmarksResult.ok ? landmarksResult.dropped : 0);
    this.emitStatus();
    this.scheduleAutoRetry();
  }

  private onAtlasDetail = (ev: Event): void => {
    const raw = (ev as CustomEvent<unknown>).detail;
    const enabled = typeof raw === 'boolean' ? raw : Boolean(raw);
    this.detailEnabled = enabled;
    this.districtLayer?.setDetailEnabled(enabled);
    this.cityChunksLayer?.setDetailEnabled(enabled);
    if (this.map.getLayer('buildings-roofs')) setFarFacadesMode(this.map, enabled ? 'facades' : 'heights');
    this.syncCoveredBuildings();
  };

  private autoRetryAttempts = 0;
  private scheduleAutoRetry(): void {
    if (this.autoRetryAttempts >= 15) return;
    setTimeout(async () => {
      if (this.status.tiles.state === 'ready' && this.status.landmarks.state === 'ready') return;
      if (!document.hidden) {
        this.autoRetryAttempts++;
        await this.retryAll();
      }
      this.scheduleAutoRetry();
    }, 20000);
  }

  static async create(container: HTMLElement, cb: AtlasCallbacks): Promise<AtlasController> {
    const [infoResult, landmarksResult] = await Promise.all([loadInfoOnce(), loadLandmarksOnce()]);
    const prelimItems = landmarksResult.ok ? landmarksResult.items : [];
    const bbox = infoResult.ok ? infoResult.value.bbox : PILOT_BBOX;
    const center = pickFocusCenter(prelimItems, bbox);
    return new AtlasController(container, cb, center, infoResult, landmarksResult);
  }

  private pmtilesRegistered = false;
  private readonly cityArchive = openArchive(resolveLocalUrl('data/city.pmtiles'));

  private setupProtocolsOnce(): void {
    if (this.pmtilesRegistered) return;
    const protocol = new Protocol();
    protocol.add(this.cityArchive);
    protocol.add(openArchive(resolveLocalUrl('data/superficies.pmtiles')));
    maplibregl.addProtocol('pmtiles', protocol.tile);
    this.pmtilesRegistered = true;
  }

  private emitStatus(): void {
    this.status.is3d = this.is3d;
    this.status.pitch = this.map.getPitch();
    this.cb.onStatus({
      ...this.status,
      info: { ...this.status.info },
      tiles: { ...this.status.tiles },
      landmarks: { ...this.status.landmarks },
      dem: { ...this.status.dem },
      models3d: { ...this.status.models3d, lods: { ...this.status.models3d.lods } },
    });
  }

  getInfo(): CityInfo | null {
    return this.info;
  }

  getFocusCenter(): [number, number] {
    return [...this.focusCenter];
  }

  getFocusName(): string {
    const match = this.items.find(
      (l) => Math.abs(l.center[0] - this.focusCenter[0]) < 1e-6 && Math.abs(l.center[1] - this.focusCenter[1]) < 1e-6,
    );
    return match?.name ?? 'Centro de Pachuca';
  }

  private attachModelsLayer(): void {
    if (this.modelsLayer || this.map.getLayer('landmarks-3d')) return;
    this.modelsLayer = new Landmarks3DLayer(
      this.map,
      this.items,
      maplibregl.MercatorCoordinate,
      (models3d) => {
        this.status.models3d = { loaded: models3d.loaded, failed: models3d.failed, lods: models3d.lods };
        // Evitar reloj duplicado (extrusión + GLB): ocultar solo la huella PMTiles id 81099
        // cuando lod0.glb del Reloj cargó con éxito; restaurar huella si no hay modelo.
        const clockModelLoaded = this.items.some(
          (l) => l.model && /reloj/i.test(`${l.id} ${l.name}`) && models3d.loadedIds.includes(l.id),
        );
        this.clockBuildingHidden = clockModelLoaded;
        const replaced = models3d.loadedIds.flatMap((id) => MODEL_BUILDING_IDS[id] ?? []);
        if (replaced.length !== this.modelBuildingIds.length) {
          this.modelBuildingIds = replaced;
          this.mergedIds = null;
        }
        this.syncCoveredBuildings();
        this.emitStatus();
      },
    );
    this.map.addLayer(this.modelsLayer);
  }

  private attachDistrictLayer(): void {
    if (!this.districtLayer && !this.map.getLayer(DISTRICT_LAYER_ID)) {
      const layer = new District3DLayer(this.map, maplibregl.MercatorCoordinate, {
        onStateChange: () => this.syncCoveredBuildings(),
      });
      layer.setMode3D(this.is3d);
      layer.setDetailEnabled(this.detailEnabled);
      this.districtLayer = layer;
      this.map.addLayer(layer);
    }
    void this.attachCityChunks();
    if (!this.vegetationLayer && !this.map.getLayer('vegetation-3d')) {
      this.vegetationLayer = new Vegetation3DLayer(this.map, maplibregl.MercatorCoordinate);
      this.vegetationLayer.setMode3D(this.is3d);
      this.map.addLayer(this.vegetationLayer);
    }
    this.syncCoveredBuildings();
  }

  // Carga diferida: Three.js y la geometría de ciudad no deben retrasar el primer mapa visible.
  private async attachCityChunks(): Promise<void> {
    if (this.cityChunksRequested) return;
    this.cityChunksRequested = true;
    try {
      const { CityChunksLayer } = await import('./cityChunks');
      const chunks = new CityChunksLayer(
        this.map,
        maplibregl.MercatorCoordinate,
        { onHiddenIdsChange: () => this.syncCoveredBuildings() },
        { pmtilesUrl: resolveLocalUrl('data/city.pmtiles'), excludedIds: Object.values(MODEL_BUILDING_IDS).flat() },
      );
      chunks.setMode3D(this.is3d);
      chunks.setDetailEnabled(this.detailEnabled);
      this.map.addLayer(chunks, this.map.getLayer('vegetation-3d') ? 'vegetation-3d' : undefined);
      this.cityChunksLayer = chunks;
      this.syncCoveredBuildings();
    } catch (err) {
      this.cityChunksRequested = false;
      console.warn('Fachadas de ciudad no disponibles', err);
    }
  }

  // Solo cuentan los edificios con malla realmente visible. Referencias estables: sin cambios, no hay trabajo.
  private coveredSlices(): { ids: readonly number[]; chunkIds: readonly number[]; hideClock: boolean } {
    const st = this.districtLayer?.getRenderState();
    const useDistrict = Boolean(st?.drawn && st.active && this.detailEnabled && this.is3d);
    let ids: readonly number[] = useDistrict && st ? st.coveredIds : EMPTY_DISTRICT_IDS;
    if (this.modelBuildingIds.length > 0) {
      // Referencia estable por base: solo se vuelve a comparar si cambia de verdad.
      if (this.mergedIds?.base !== ids) this.mergedIds = { base: ids, ids: [...ids, ...this.modelBuildingIds] };
      ids = this.mergedIds!.ids;
    }
    const rawChunkIds = this.cityChunksLayer ? this.cityChunksLayer.getHiddenIds() : EMPTY_DISTRICT_IDS;
    const chunkIds: readonly number[] = this.detailEnabled && this.is3d ? rawChunkIds : EMPTY_DISTRICT_IDS;
    return { ids, chunkIds, hideClock: this.clockBuildingHidden };
  }

  /** Marca los edificios planos cubiertos por una malla; el cambio se ve en el mismo cuadro. */
  private syncCoveredBuildings(): void {
    if (!this.map.getLayer('buildings-3d')) return;
    const { ids, chunkIds, hideClock } = this.coveredSlices();
    const last = this.covered;
    if (last.ids === ids && last.chunkIds === chunkIds && last.hideClock === hideClock) return;
    const all = new Set(collectHiddenBuildingIds(ids, hideClock, chunkIds));
    const building = (id: number) => ({ source: CITY_SOURCE, sourceLayer: 'buildings', id });
    for (const id of last.all) if (!all.has(id)) this.map.removeFeatureState(building(id));
    for (const id of all) if (!last.all.has(id)) this.map.setFeatureState(building(id), { covered: true });
    this.covered = { ids, chunkIds, hideClock, all };
  }

  async loadCityTiles(): Promise<void> {
    const pmtilesUrl = resolveLocalUrl('data/city.pmtiles');
    this.status.tiles = { state: 'loading' };
    this.emitStatus();
    if (this.citySourceAdded) {
      this.status.tiles = { state: 'ready' };
      this.emitStatus();
      return;
    }
    try {
      await this.cityArchive.getHeader();
    } catch (err) {
      this.status.tiles = { state: 'unavailable', reason: err instanceof Error ? err.message : 'No se pudo leer city.pmtiles' };
      this.emitStatus();
      return;
    }
    if (!this.map.getSource(CITY_SOURCE)) {
      this.map.addSource(CITY_SOURCE, {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        ...(this.info?.attribution ? { attribution: this.info.attribution } : {}),
      });
    }
    if (!this.map.getLayer('parks-fill')) {
      const layers: LayerSpecification[] = cityLayerDefinitions();
      for (const layer of layers) {
        this.map.addLayer(layer, 'landmarks-halo');
      }
      // Todo el suelo (fondo, rellenos y líneas) debe quedar contiguo: MapLibre lo pinta una vez por mosaico
      // y lo reutiliza. Un símbolo intercalado crea un segundo grupo, desborda su reserva de 30 texturas y
      // obliga a repintar calles y parques en cada cuadro.
      if (this.map.getLayer('graticule-labels')) this.map.moveLayer('graticule-labels', 'landmarks-halo');
    }
    this.citySourceAdded = true;
    this.status.tiles = { state: 'ready' };
    this.emitStatus();
    this.modelsLayer?.handleMapMove();
    this.syncCoveredBuildings();
    void installGreen(this.map)
      .catch((err) => console.warn('Áreas verdes no disponibles', err))
      .then(() => import('./extras'))
      .then((extras) => {
        this.extras = extras;
        return extras.installExtras(this.map, () => this.is3d);
      })
      .then(() => {
        if (!this.map.getLayer('buildings-3d')) return;
        setFarFacadesMode(this.map, this.detailEnabled ? 'facades' : 'heights');
      });
  }

  private ensureHillshade(): void {
    if (this.hillshadeAdded || !this.demSourceAdded) return;
    this.map.addLayer(
      {
        id: 'relief-hillshade',
        type: 'hillshade',
        source: 'hillshade-dem',
        layout: { visibility: this.reliefEnabled ? 'visible' : 'none' },
        paint: {
          'hillshade-exaggeration': 0.24,
          'hillshade-shadow-color': '#8b765b',
          'hillshade-highlight-color': '#fffaf0',
          'hillshade-accent-color': '#b5a489',
          'hillshade-illumination-anchor': 'map',
        },
      },
      this.map.getLayer('parks-fill') ? 'parks-fill' : 'landmarks-halo',
    );
    this.hillshadeAdded = true;
  }

  async refreshDem(): Promise<void> {
    if (!this.info) {
      this.status.dem = { available: false, enabled: false, reason: 'Metadatos info.json no disponibles' };
      this.emitStatus();
      return;
    }
    const center = this.focusCenter;
    const result = await probeDem(this.info.dem, this.info.bbox, center);
    this.status.dem = {
      available: result.available,
      enabled: result.available ? true : false,
      reason: result.reason,
    };
    if (result.available && this.info.dem && this.styleLoaded) {
      this.demElevation = result.elevation;
      this.applyTerrain(true, result.elevation);
    }
    this.emitStatus();
  }

  private applyTerrain(enable: boolean, elevation?: number): void {
    if (!this.info?.dem || !this.styleLoaded) return;
    if (!this.demSourceAdded) {
      if (!this.map.getSource(DEM_SOURCE)) {
        this.map.addSource(DEM_SOURCE, buildDemSource(this.info.dem));
        this.map.addSource('hillshade-dem', buildDemSource(this.info.dem));
      }
      this.demSourceAdded = true;
    }
    this.reliefEnabled = enable;
    this.map._elevationFreeze = false;
    if (enable) {
      if (typeof elevation === 'number') this.demElevation = elevation;
      this.map.setTerrain({ source: DEM_SOURCE, exaggeration: 1 });
      // setTerrain recarga el DEM y deja transform.elevation en 0: sin esto la cámara queda bajo el terreno (~2 400 m).
      this.syncTransformElevation(this.demElevation);
    } else {
      this.map.setTerrain(null);
      this.syncTransformElevation(0);
    }
    this.ensureHillshade();
    if (this.map.getLayer('relief-hillshade')) {
      this.map.setLayoutProperty('relief-hillshade', 'visibility', enable ? 'visible' : 'none');
    }
    this.modelsLayer?.setReliefFallback(enable ? this.demElevation : 0);
    this.modelsLayer?.onTerrainChange(enable ? this.demElevation : undefined);
    this.status.dem = { ...this.status.dem, enabled: enable, available: true };
    this.emitStatus();
  }

  // MapLibre deja _elevationFreeze=true tras cada easeTo con relieve (solo lo limpia con freezeElevation=true).
  private bindTerrainElevationGuard(): void {
    this.map.on('moveend', () => {
      this.map._elevationFreeze = false;
      // Al interrumpir otro ease, su moveend sale dentro del easeTo nuevo y isMoving() ya volvió a true en el microtask.
      if (this.buttonGoal && !this.map.isMoving?.()) queueMicrotask(() => this.settleButtonGoal());
    });
    this.map.on('movestart', (e) => {
      if (e?.originalEvent) this.buttonGoal = null;
    });
  }

  /** Al terminar solo una meta de botón (no por gesto ni interrupción) la lleva exacta con la cota ya puesta. */
  private settleButtonGoal(): void {
    const goal = this.buttonGoal;
    if (!goal || this.map.isMoving?.()) return;
    this.buttonGoal = null;
    const c = this.map.getCenter();
    if (Math.abs(this.map.getZoom() - goal.zoom) > 1e-4 || Math.abs(this.map.getPitch() - goal.pitch) > 1e-3
      || Math.abs(this.map.getBearing() - goal.bearing) > 1e-3
      || Math.abs(c.lng - goal.center[0]) > 1e-7 || Math.abs(c.lat - goal.center[1]) > 1e-7) {
      this.map.jumpTo({ center: goal.center, zoom: goal.zoom, pitch: goal.pitch, bearing: goal.bearing });
    }
  }

  /** Meta completa de un botón: conserva de la meta anterior lo que este botón no cambia (sin zoom ni centro a medias). */
  private easeWithGoal(patch: Partial<ButtonGoal>, duration: number): void {
    const c = this.map.getCenter();
    const base: ButtonGoal = this.buttonGoal ?? { center: [c.lng, c.lat], zoom: this.map.getZoom(), pitch: this.map.getPitch(), bearing: this.map.getBearing() };
    const goal: ButtonGoal = { ...base, ...patch, center: patch.center ? [...patch.center] : [...base.center] };
    this.buttonGoal = goal;
    this.map.easeTo({ center: goal.center, zoom: goal.zoom, pitch: goal.pitch, bearing: goal.bearing, duration, essential: true, freezeElevation: true });
  }

  /** Cota del centro sin jumpTo: no detiene un ease en curso ni cambia zoom; también corrige el ease activo. */
  private syncTransformElevation(ground: number): void {
    const elev = Number.isFinite(ground) && ground > 0 ? ground : 0;
    this.map.transform.setElevation(elev);
    this.map._requestedCameraState?.setElevation(elev);
  }

  toggleRelief(): boolean {
    if (!this.status.dem.available || !this.info?.dem) {
      this.cb.onToast(this.status.dem.reason || t('controls.reliefToastUnavailable'));
      return false;
    }
    this.applyTerrain(!this.reliefEnabled);
    return this.reliefEnabled;
  }

  toggle3D(): boolean {
    this.is3d = !this.is3d;
    this.districtLayer?.setMode3D(this.is3d);
    this.cityChunksLayer?.setMode3D(this.is3d);
    this.vegetationLayer?.setMode3D(this.is3d);
    this.extras?.setExtrasMode3D(this.is3d);
    this.easeWithGoal(this.is3d ? { pitch: INITIAL_PITCH } : { pitch: 0, bearing: 0 }, 650);
    this.status.is3d = this.is3d;
    this.syncCoveredBuildings();
    this.emitStatus();
    return this.is3d;
  }

  resetNorthAndPitch(): void {
    this.easeWithGoal({ bearing: 0, pitch: this.is3d ? INITIAL_PITCH : 0 }, 600);
  }

  zoomBy(delta: number): void {
    const z0 = this.buttonGoal ? this.buttonGoal.zoom : this.map.getZoom();
    this.easeWithGoal({ zoom: Math.min(20.5, Math.max(11, z0 + delta)) }, 320);
  }

  returnToCenter(): void {
    this.userInteracted = false;
    this.easeWithGoal({
      center: [...this.focusCenter],
      zoom: INITIAL_ZOOM,
      pitch: this.is3d ? INITIAL_PITCH : 0,
      bearing: this.is3d ? -14 : 0,
    }, 1000);
  }

  flyToLandmark(landmark: Landmark, close = false): void {
    const z0 = this.buttonGoal ? this.buttonGoal.zoom : this.map.getZoom();
    const targetZoom = close
      ? landmark.model
        ? 18.6
        : 18
      : Math.max(z0, 16.8);
    this.easeWithGoal({
      center: [...landmark.center],
      zoom: Math.min(20, targetZoom),
      pitch: this.is3d ? (landmark.id === 'cristo-rey' ? 35 : INITIAL_PITCH) : 0,
    }, 1050);
  }

  flyToPoint(center: [number, number], zoom: number): void {
    this.easeWithGoal({ center: [...center], zoom, pitch: this.is3d ? INITIAL_PITCH : 0 }, 1050);
  }

  selectLandmark(id: string | null, flyTo: boolean): Landmark | null {
    const landmark = id ? this.items.find((l) => l.id === id) ?? null : null;
    if (this.selectedId && this.selectedFeatureIdx !== null && this.map.getSource(LANDMARKS_SOURCE)) {
      this.map.setFeatureState({ source: LANDMARKS_SOURCE, id: this.selectedFeatureIdx }, { selected: false });
    }
    this.selectedId = landmark?.id ?? null;
    this.selectedFeatureIdx = landmark ? this.items.findIndex((l) => l.id === landmark.id) : null;
    if (landmark && this.selectedFeatureIdx !== null && this.map.getSource(LANDMARKS_SOURCE)) {
      this.map.setFeatureState({ source: LANDMARKS_SOURCE, id: this.selectedFeatureIdx }, { selected: true });
    }
    this.modelsLayer?.setSelected(this.selectedId);
    this.popup?.remove();
    if (landmark && flyTo) this.flyToLandmark(landmark, false);
    this.cb.onSelect(landmark);
    return landmark;
  }

  private handleMapClick(e: maplibregl.MapMouseEvent): void {
    const landmarkLayers = LANDMARK_INTERACTIVE_LAYERS.filter((id) => Boolean(this.map.getLayer(id)));
    const lmHits = landmarkLayers.length > 0 ? this.map.queryRenderedFeatures(e.point, { layers: landmarkLayers }) : [];
    if (lmHits.length > 0) {
      const id = lmHits[0].properties?.id;
      if (typeof id === 'string') {
        const lm = this.selectLandmark(id, true);
        if (lm) this.modelsLayer?.setSelected(lm.id);
      }
      return;
    }
    if (this.map.getLayer('buildings-3d')) {
      const hits = this.map.queryRenderedFeatures(e.point, { layers: ['buildings-3d'] });
      const hit = hits.find((h) => !h.state?.covered);
      if (hit) {
        const p = hit.properties ?? {};
        const h = typeof p.h === 'number' && Number.isFinite(p.h) ? p.h : null;
        const src = toHeightSource(p.source);
        this.openBuildingPopup(e.lngLat, h, src);
        return;
      }
    }
    const heroHit = this.districtLayer?.hitTest([e.lngLat.lng, e.lngLat.lat]);
    if (heroHit) {
      const src = toHeightSource(heroHit.source);
      this.openBuildingPopup(e.lngLat, heroHit.h, src);
      return;
    }
    const cityHit = this.cityChunksLayer?.hitTest([e.lngLat.lng, e.lngLat.lat]);
    if (cityHit) {
      const src = toHeightSource(cityHit.source);
      this.openBuildingPopup(e.lngLat, cityHit.h, src);
      return;
    }
    if (this.selectedId) this.selectLandmark(null, false);
  }

  private openBuildingPopup(lngLat: maplibregl.LngLat, h: number | null, src: HeightSource | 'unknown'): void {
    const el = document.createElement('div');
    el.className = 'map-popup-card';
    const title = document.createElement('strong');
    const heightLine = document.createElement('span');
    const sourceLine = document.createElement('small');
    const fillPopupText = (): void => {
      title.textContent = t('popup.building');
      heightLine.textContent =
        h !== null ? t('popup.height', { height: formatLocaleHeight(h) }) : t('popup.heightUnknown');
      sourceLine.textContent = t('popup.heightSource', { source: t(POPUP_SOURCE_KEYS[src]) });
    };
    fillPopupText();
    el.append(title, heightLine, sourceLine);
    this.popup?.remove();
    const map = this.map;
    const popup = new maplibregl.Popup({ closeButton: true, maxWidth: '240px', offset: 10, anchor: 'bottom' })
      .setLngLat(lngLat)
      .setDOMContent(el)
      .addTo(map);
    this.popup = popup;
    this.popupBack(true);
    const placePopup = (): void => {
      const container = (popup as unknown as { _container?: HTMLElement })._container;
      if (!popup.isOpen() || !container) return;
      const pos = map.project(lngLat);
      const { width, height } = map.transform;
      // El edificio salió de pantalla: su ficha no se queda pegada a la orilla.
      container.style.visibility = pos.x < 0 || pos.y < 0 || pos.x > width || pos.y > height ? 'hidden' : '';
      const avoid: PopupAvoidRect[] = [];
      for (const sel of POPUP_AVOID_SELECTORS) {
        const node = document.querySelector(sel);
        if (node && node.getClientRects().length > 0) avoid.push(node.getBoundingClientRect());
      }
      const p = findFreePopupPosition(pos.x, pos.y, container.offsetWidth, container.offsetHeight, width, height, avoid);
      container.style.transform = `translate(${p.x}px, ${p.y}px)`;
    };
    const unsubscribeLocale = onLocaleChange(() => {
      fillPopupText();
      placePopup();
    });
    placePopup();
    map.on('move', placePopup);
    map.on('terrain', placePopup);
    map.on('resize', placePopup);
    popup.on('close', () => {
      this.popupBack(false);
      unsubscribeLocale();
      map.off('move', placePopup);
      map.off('terrain', placePopup);
      map.off('resize', placePopup);
      if (this.popup === popup) this.popup = null;
    });
  }

  async retryAll(): Promise<void> {
    const [infoResult, landmarksResult] = await Promise.all([loadInfoOnce(), loadLandmarksOnce()]);
    this.status.info = infoResult.ok ? { state: 'ready' } : { state: 'error', reason: infoResult.reason };
    if (infoResult.ok) {
      this.info = infoResult.value;
    }
    if (landmarksResult.ok) {
      const hadItems = this.items.length > 0;
      this.items = landmarksResult.items;
      this.focusCenter = pickFocusCenter(this.items, this.info?.bbox ?? PILOT_BBOX);
      this.status.landmarks = { state: 'ready', count: this.items.length, dropped: landmarksResult.dropped };
      const src = this.map.getSource(LANDMARKS_SOURCE) as GeoJSONSource | undefined;
      src?.setData(landmarksGeoJSON(this.items));
      this.modelsLayer?.setLandmarks(this.items);
      this.cb.onLandmarks(this.items, landmarksResult.dropped);
      if (!this.userInteracted && (!hadItems || this.items.length > 0)) {
        this.map.easeTo({ center: this.focusCenter, zoom: INITIAL_ZOOM, pitch: this.is3d ? INITIAL_PITCH : 0, duration: 900, essential: true });
      }
    } else {
      this.status.landmarks = { state: 'error', reason: landmarksResult.reason, count: this.items.length, dropped: 0 };
    }
    this.emitStatus();
    this.districtLayer?.retryIfFailed();
    if (this.cityChunksLayer) this.cityChunksLayer.retryIfFailed();
    else void this.attachCityChunks();
    this.syncCoveredBuildings();
    await Promise.all([this.loadCityTiles(), this.refreshDem()]);
  }
}
