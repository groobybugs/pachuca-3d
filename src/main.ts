import './styles.css';
import { HEIGHT_COLORS, formatCount, formatHeight, isHttpsUrl, resolveLocalUrl, sharedJson } from './data';
import { AtlasController, isSafeExternalUrl } from './map';
import {
  BUILDING_FACADE_FAR_COLOR,
  BUILDING_HEIGHT_COLOR,
  FACADE_SWATCH_COLORS,
  PARKS_FLAT_COLOR,
  STREET_COLORS,
} from './style';
import { loadDistrictParts } from './district';
import { createAtlasDetailEvent, installPlazaEnvironment, setTreeSymbolsVisible } from './plaza';
import { createAtlasLifeEvent, defaultLifeEnabled, installCrosswalks } from './streets';
import { PLACE_CATEGORY_LABELS, type PlaceCategory } from './places';
import type { AtlasStatus, Landmark } from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Elemento #${id} no encontrado`);
  return el as T;
};

const mapEl = $('map');
const coordsEl = $('coords-readout');
const compassRose = $('compass-rose');
const legendCard = $('legend-card');
const legendToggle = $('legend-toggle');
const legendBody = $('legend-body');
const legendLifeCaption = $('legend-life-caption');
const btnFachadas = $('btn-fachadas') as HTMLButtonElement;
const btnAlturas = $('btn-alturas') as HTMLButtonElement;
const detailCaption = $('detail-caption');
const facadesLegend = $('facades-legend');
const heightsLegend = $('heights-legend');
const countsBox = $('counts-box');
const countBuildings = $('count-buildings');
const countRoads = $('count-roads');
const countParks = $('count-parks');
const banner = $('data-banner');
const bannerText = $('data-banner-text');
const retryBtn = $('data-retry') as HTMLButtonElement;

const btnCompass = $('btn-compass') as HTMLButtonElement;
const btnZoomIn = $('btn-zoom-in');
const btnZoomOut = $('btn-zoom-out');
const btn3d = $('btn-3d') as HTMLButtonElement;
const btnVida = $('btn-vida') as HTMLButtonElement;
const btnRelief = $('btn-relief') as HTMLButtonElement;
const btnHome = $('btn-home');

const bottomDock = document.querySelector('.bottom-dock') as HTMLElement;
const placesToggle = $('places-toggle') as HTMLButtonElement;
const placesBody = $('places-body');
const placesCount = $('places-count');
const placesSubtitle = $('places-subtitle');
const placeSearch = $('place-search') as HTMLInputElement;
const placesEmpty = $('places-empty');
const placesList = $('places-list');

const detailCard = $('place-detail');
const detailClose = $('detail-close');
const detailKicker = $('detail-kicker');
const detailName = $('detail-name');
const detailDesc = $('detail-desc');
const detailHeight = $('detail-height');
const detailModel = $('detail-model');
const detailFocus = $('detail-focus') as HTMLButtonElement;
const detailSource = $('detail-source') as HTMLAnchorElement;

const sourcesToggle = $('sources-toggle') as HTMLButtonElement;
const sourcesPop = $('sources-pop');
const attributionText = $('attribution-text');
const sourcesAttribution = $('sources-attribution');
const sourcesList = $('sources-list');
const toastEl = $('toast');

let atlas: AtlasController | null = null;
let currentItems: Landmark[] = [];
let selectedId: string | null = null;
let lastLods: Record<string, 0 | 1> = {};
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3600);
}

function setLegendOpen(open: boolean): void {
  legendToggle.setAttribute('aria-expanded', String(open));
  legendBody.hidden = !open;
  legendCard.classList.toggle('is-collapsed', !open);
  if (open && isNarrow()) setPlacesOpen(false);
}

/** En pantallas angostas la leyenda y los lugares no caben abiertos a la vez. */
function isNarrow(): boolean {
  return window.innerWidth < 860;
}

setLegendOpen(false);

legendToggle.addEventListener('click', () => {
  setLegendOpen(legendToggle.getAttribute('aria-expanded') !== 'true');
});

function setPlacesOpen(open: boolean): void {
  placesToggle.setAttribute('aria-expanded', String(open));
  placesBody.hidden = !open;
  if (!open) return;
  if (isNarrow()) setLegendOpen(false);
  renderPlaceList();
  if (cityPlaces.length === 0) void loadCityPlaces();
}

interface CityPlace {
  name: string;
  label: string;
  rank: number;
  center: [number, number];
  folded: string;
}

const MAX_CITY_RESULTS = 40;
let cityPlaces: CityPlace[] = [];

/** Lugares de OSM ya dibujados en el mapa, para el buscador. */
async function loadCityPlaces(): Promise<void> {
  try {
    const raw = (await sharedJson('data/lugares.json')) as {
      features: Array<{ properties: { name: string; cat: PlaceCategory; rank: number }; geometry: { coordinates: [number, number] } }>;
    };
    cityPlaces = raw.features
      .map(({ properties: p, geometry }) => {
        const label = PLACE_CATEGORY_LABELS[p.cat];
        return { name: p.name, label, rank: p.rank, center: geometry.coordinates, folded: fold(`${p.name} ${label}`) };
      })
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, 'es'));
    renderPlaceList();
  } catch (err) {
    console.warn('No se pudo cargar el buscador de lugares:', err);
  }
}

placesToggle.addEventListener('click', () => {
  setPlacesOpen(placesToggle.getAttribute('aria-expanded') !== 'true');
});

placeSearch.addEventListener('input', () => renderPlaceList());

sourcesToggle.addEventListener('click', () => {
  const open = sourcesToggle.getAttribute('aria-expanded') !== 'true';
  sourcesToggle.setAttribute('aria-expanded', String(open));
  sourcesPop.hidden = !open;
});

function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function renderPlaceList(): void {
  const q = fold(placeSearch.value.trim());
  const filtered = q
    ? currentItems.filter((l) => fold(`${l.name} ${l.description}`).includes(q))
    : currentItems;

  placesList.replaceChildren();
  placesCount.textContent = String(currentItems.length + cityPlaces.length);
  const listed = new Set(filtered.map((l) => fold(l.name)));
  const cityMatches = q
    ? cityPlaces.filter((p) => p.folded.includes(q) && !listed.has(fold(p.name))).slice(0, MAX_CITY_RESULTS)
    : [];

  if (currentItems.length === 0) {
    placesEmpty.hidden = false;
    placesEmpty.textContent = 'Aún no hay lugares publicados en landmarks/index.json. El mapa se actualizará al cargar el archivo local.';
    return;
  }
  if (filtered.length + cityMatches.length === 0) {
    placesEmpty.hidden = false;
    placesEmpty.textContent = 'No hay lugares que coincidan con la búsqueda.';
    return;
  }
  placesEmpty.hidden = true;

  for (const lm of filtered) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `place-item-btn${lm.id === selectedId ? ' is-selected' : ''}`;
    btn.dataset.id = lm.id;
    btn.addEventListener('click', () => {
      atlas?.selectLandmark(lm.id, true);
    });

    const left = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'place-item-name';
    name.textContent = lm.name;
    const meta = document.createElement('span');
    meta.className = 'place-item-meta';
    if (lm.model) {
      const badge = document.createElement('span');
      badge.className = 'badge-3d';
      badge.textContent = '3D';
      meta.append(badge);
    }
    if (lm.height_m !== null) {
      const h = document.createElement('span');
      h.textContent = formatHeight(lm.height_m);
      meta.append(h);
    } else if (lm.model) {
      const s = document.createElement('span');
      s.textContent = 'Con modelo georeferenciado';
      meta.append(s);
    }
    left.append(name);
    if (meta.childNodes.length > 0) left.append(meta);

    const arrow = document.createElement('span');
    arrow.className = 'place-item-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '›';
    btn.append(left, arrow);
    li.append(btn);
    placesList.append(li);
  }

  for (const place of cityMatches) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'place-item-btn';
    btn.addEventListener('click', () => {
      atlas?.selectLandmark(null, false);
      atlas?.flyToPoint(place.center, 18);
      if (isNarrow()) setPlacesOpen(false);
    });
    const left = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'place-item-name';
    name.textContent = place.name;
    const meta = document.createElement('span');
    meta.className = 'place-item-meta';
    meta.textContent = place.label;
    left.append(name, meta);
    btn.append(left);
    li.append(btn);
    placesList.append(li);
  }
}

function renderDetail(landmark: Landmark | null): void {
  if (!landmark) {
    detailCard.hidden = true;
    bottomDock.classList.remove('is-detail');
    selectedId = null;
    renderPlaceList();
    return;
  }
  selectedId = landmark.id;
  detailCard.hidden = false;
  bottomDock.classList.add('is-detail');
  detailKicker.textContent = landmark.model ? 'Monumento con modelo 3D' : 'Lugar de interés';
  detailName.textContent = landmark.name;
  detailDesc.textContent = landmark.description;
  detailDesc.hidden = landmark.description.trim().length === 0;
  detailHeight.hidden = landmark.height_m === null;
  if (landmark.height_m !== null) detailHeight.textContent = `Altura: ${formatHeight(landmark.height_m)}`;
  detailModel.hidden = !landmark.model;
  if (landmark.model) {
    const lod = lastLods[landmark.id];
    detailModel.textContent = lod === 1 ? 'Modelo 3D · detalle cercano' : 'Modelo 3D';
  }
  if (landmark.source && isHttpsUrl(landmark.source)) {
    detailSource.href = landmark.source;
    detailSource.hidden = false;
  } else {
    detailSource.hidden = true;
    detailSource.removeAttribute('href');
  }
  renderPlaceList();
}

detailClose.addEventListener('click', () => atlas?.selectLandmark(null, false));
detailFocus.addEventListener('click', () => {
  if (!selectedId || !atlas) return;
  const lm = currentItems.find((l) => l.id === selectedId);
  if (lm) {
    atlas.selectLandmark(lm.id, false);
    atlas.flyToLandmark(lm, true);
  }
});

btnCompass.addEventListener('click', () => atlas?.resetNorthAndPitch());
btnZoomIn.addEventListener('click', () => atlas?.zoomBy(1));
btnZoomOut.addEventListener('click', () => atlas?.zoomBy(-1));
btnHome.addEventListener('click', () => atlas?.returnToCenter());

btn3d.addEventListener('click', () => {
  const on = atlas?.toggle3D();
  if (typeof on === 'boolean') sync3dButton(on);
});

btnRelief.addEventListener('click', () => {
  const on = atlas?.toggleRelief();
  if (typeof on === 'boolean') syncReliefButton(on, true);
});

retryBtn.addEventListener('click', () => {
  retryBtn.disabled = true;
  void atlas?.retryAll().finally(() => {
    retryBtn.disabled = false;
  });
});

// La app inicia en 3D (ver map.ts): los símbolos de árbol solo se muestran en 2D.
let is3dView = true;

function sync3dButton(on: boolean): void {
  btn3d.classList.toggle('is-active', on);
  btn3d.textContent = on ? '3D' : '2D';
  btn3d.setAttribute('aria-pressed', String(on));
  is3dView = on;
  if (atlas) setTreeSymbolsVisible(atlas.map, !on);
}

function syncReliefButton(available: boolean, enabled: boolean): void {
  btnRelief.classList.toggle('is-active', available && enabled);
  btnRelief.setAttribute('aria-pressed', String(available && enabled));
  btnRelief.setAttribute('aria-disabled', String(!available));
}

function updateBanner(s: AtlasStatus): void {
  let msg = '';
  if (s.tiles.state === 'unavailable') {
    msg = 'Teselas vectoriales locales aún no disponibles (data/city.pmtiles)';
  } else if (s.info.state === 'error') {
    msg = 'Metadatos info.json no disponibles o mal formados';
  } else if (s.landmarks.state === 'error') {
    msg = 'Índice de lugares landmarks/index.json no disponible';
  }
  if (msg) {
    bannerText.textContent = msg;
    banner.hidden = false;
    retryBtn.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function renderSources(): void {
  const info = atlas?.getInfo();
  if (!info) {
    countsBox.hidden = true;
    attributionText.textContent = 'Cartografía local · sin metadatos';
    sourcesAttribution.textContent = 'info.json todavía no está disponible. Los datos geográficos y modelos se cargan solo desde archivos locales.';
    sourcesList.replaceChildren();
    return;
  }
  countsBox.hidden = false;
  countBuildings.textContent = formatCount(info.counts.buildings);
  countRoads.textContent = formatCount(info.counts.roads);
  countParks.textContent = formatCount(info.counts.parks);
  if (info.estimatedHeights !== null) {
    const share = Math.round((100 * info.estimatedHeights) / info.counts.buildings);
    const note = `${share} % de los edificios no tiene altura en ninguna fuente y se dibuja a 3 m.`;
    document.querySelectorAll('.heights-share').forEach((el) => { el.textContent = note; });
  }
  attributionText.textContent = info.attribution.trim() || 'Atlas local Pachuca de Soto';
  sourcesAttribution.textContent = info.attribution.trim() || 'Sin texto de atribución declarado en info.json.';

  sourcesList.replaceChildren();
  for (const s of info.sources) {
    if (!isSafeExternalUrl(s.url)) continue;
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = s.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `${s.name} ↗`;
    li.append(a);
    sourcesList.append(li);
  }
  const osmLi = document.createElement('li');
  const osmLink = document.createElement('a');
  osmLink.href = 'https://www.openstreetmap.org/copyright';
  osmLink.target = '_blank';
  osmLink.rel = 'noopener noreferrer';
  osmLink.textContent = 'OpenStreetMap contributors: 127 árboles y áreas peatonales vía Overpass (ODbL) ↗';
  osmLi.append(osmLink);
  sourcesList.append(osmLi);
}

function syncCameraReadout(bearing: number, center: [number, number], zoom: number): void {
  compassRose.style.transform = `rotate(${(-bearing).toFixed(1)}deg)`;
  const latDir = center[1] >= 0 ? 'N' : 'S';
  const lonDir = center[0] < 0 ? 'O' : 'E';
  coordsEl.textContent = `${Math.abs(center[1]).toFixed(4)}° ${latDir}, ${Math.abs(center[0]).toFixed(4)}° ${lonDir} · z${zoom.toFixed(1)}`;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!sourcesPop.hidden) {
      sourcesPop.hidden = true;
      sourcesToggle.setAttribute('aria-expanded', 'false');
      return;
    }
    if (!detailCard.hidden) {
      atlas?.selectLandmark(null, false);
      return;
    }
    if (!placesBody.hidden) setPlacesOpen(false);
  }
});

document.addEventListener('click', (e) => {
  if (sourcesPop.hidden) return;
  const target = e.target as Node;
  if (!sourcesPop.contains(target) && !sourcesToggle.contains(target)) {
    sourcesPop.hidden = true;
    sourcesToggle.setAttribute('aria-expanded', 'false');
  }
});

// Conmutador Fachadas / Alturas (por defecto Fachadas de día).
let detailFacades = true;
let syncingBuildings = false;

function syncBuildingMode(): void {
  if (!atlas || syncingBuildings) return;
  const map = atlas.map;
  if (!map.getLayer('buildings-3d')) return;
  syncingBuildings = true;
  try {
    // El filtro de edificios pertenece a map.ts: solo oculta huellas cuando el distrito 3D está activo.
    const desiredColor = detailFacades ? BUILDING_FACADE_FAR_COLOR : BUILDING_HEIGHT_COLOR;
    const curColor = map.getPaintProperty('buildings-3d', 'fill-extrusion-color');
    if (JSON.stringify(curColor) !== JSON.stringify(desiredColor)) {
      map.setPaintProperty('buildings-3d', 'fill-extrusion-color', desiredColor);
    }
  } finally {
    syncingBuildings = false;
  }
}

function applyDetailMode(detail: boolean, emitEvent = true): void {
  detailFacades = detail;
  btnFachadas.classList.toggle('is-active', detail);
  btnFachadas.setAttribute('aria-pressed', String(detail));
  btnAlturas.classList.toggle('is-active', !detail);
  btnAlturas.setAttribute('aria-pressed', String(!detail));
  detailCaption.textContent = detail ? 'Toda la ciudad · recreación' : 'Alturas · no levantadas en campo';
  facadesLegend.hidden = !detail;
  heightsLegend.hidden = detail;
  document.documentElement.dataset.atlasDetail = detail ? 'fachadas' : 'alturas';
  syncBuildingMode();
  if (emitEvent) window.dispatchEvent(createAtlasDetailEvent(detail));
}

btnFachadas.addEventListener('click', () => applyDetailMode(true));
btnAlturas.addEventListener('click', () => applyDetailMode(false));
applyDetailMode(true, false);

// Conmutador «Vida»: encendido por defecto, apagado con prefers-reduced-motion.
// Despacha window CustomEvent('atlas-life', { detail: boolean }) para consumidores de tráfico.
const reducedMotionQuery = typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;
let vidaEnabled = defaultLifeEnabled(Boolean(reducedMotionQuery?.matches));

function applyVidaState(enabled: boolean, emitEvent = true): void {
  vidaEnabled = Boolean(enabled);
  btnVida.classList.toggle('is-active', vidaEnabled);
  btnVida.setAttribute('aria-pressed', String(vidaEnabled));
  document.documentElement.dataset.atlasLife = vidaEnabled ? 'on' : 'off';
  legendLifeCaption.classList.toggle('is-on', vidaEnabled);
  legendLifeCaption.dataset.life = vidaEnabled ? 'on' : 'paused';
  legendLifeCaption.setAttribute('title', vidaEnabled ? 'Tráfico simulado activo' : 'Tráfico simulado en pausa');
  if (emitEvent) window.dispatchEvent(createAtlasLifeEvent(vidaEnabled));
}

btnVida.addEventListener('click', () => applyVidaState(!vidaEnabled));
applyVidaState(vidaEnabled, false);
window.dispatchEvent(createAtlasLifeEvent(vidaEnabled));
if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
  reducedMotionQuery.addEventListener('change', (ev) => {
    if (ev.matches) applyVidaState(false);
  });
}
// Aviso inicial para el distrito 3D (también se reemite en `load` por si monta después).
window.dispatchEvent(createAtlasDetailEvent(true));

void loadDistrictParts().catch(() => undefined);
AtlasController.create(mapEl, {
  onStatus: (s) => {
    sync3dButton(s.is3d);
    syncReliefButton(s.dem.available, s.dem.enabled);
    btnRelief.title = s.dem.available
      ? s.dem.enabled
        ? 'Ocultar relieve del terreno'
        : 'Mostrar relieve del terreno'
      : 'Relieve Terrarium local no disponible en este paquete';
    lastLods = s.models3d.lods;
    if (selectedId) {
      const lm = currentItems.find((l) => l.id === selectedId);
      if (lm && lm.model && !detailModel.hidden) {
        detailModel.textContent = s.models3d.lods[lm.id] === 1 ? 'Modelo 3D · detalle cercano' : 'Modelo 3D';
      }
    }
    updateBanner(s);
  },
  onLandmarks: (items, dropped) => {
    currentItems = items;
    if (dropped > 0) {
      placesSubtitle.textContent = `${dropped} entrada(s) inválida(s) omitida(s)`;
    }
    renderPlaceList();
    if (atlas) {
      const focusName = atlas.getFocusName();
      if (focusName !== 'Centro de Pachuca' && dropped === 0) placesSubtitle.textContent = focusName;
    }
  },
  onSelect: (lm) => {
    renderDetail(lm);
  },
  onCamera: ({ bearing, center, zoom }) => {
    syncCameraReadout(bearing, center, zoom);
  },
  onToast: showToast,
}).then((controller) => {
  atlas = controller;
  const initialCenter = controller.map.getCenter();
  syncCameraReadout(
    controller.map.getBearing(),
    [initialCenter.lng, initialCenter.lat],
    controller.map.getZoom(),
  );
  renderSources();
  if (controller.getFocusName() !== 'Centro de Pachuca') {
    placesSubtitle.textContent = controller.getFocusName();
  }
  (window as unknown as Record<string, unknown>).__atlas = controller;

  // Integración de plaza, pavimento cantera y árboles reales vía controller.map.
  const map = controller.map;
  installCrosswalks(map, { citySourceId: 'city' });
  const mountEnvironment = () => {
    void installPlazaEnvironment(map, {
      geojsonUrl: 'data/plaza.geojson',
      paverTextureUrl: resolveLocalUrl('textures/cantera_pavers.webp'),
      grassTextureUrl: resolveLocalUrl('textures/grass.webp'),
      treeTextureUrls: [0, 1, 2, 3].map((i) => resolveLocalUrl(`textures/tree_canopy_${i}.webp`)),
    }).then(() => {
      // Tras montar (o reutilizar) capas, sincronizar modo: ocultas en 3D, visibles en 2D.
      setTreeSymbolsVisible(map, !is3dView);
    }).catch((err) => {
      console.warn('No se pudo montar la capa de plaza/árboles locales:', err);
    });
    syncBuildingMode();
  };
  if (map.isStyleLoaded()) mountEnvironment();
  map.on('load', () => {
    mountEnvironment();
    installCrosswalks(map, { citySourceId: 'city' });
    window.dispatchEvent(createAtlasDetailEvent(detailFacades));
    window.dispatchEvent(createAtlasLifeEvent(vidaEnabled));
  });
  map.on('styledata', () => syncBuildingMode());
  applyDetailMode(detailFacades, false);

}).catch((err) => {
  banner.hidden = false;
  bannerText.textContent = `No se pudo iniciar el mapa: ${err instanceof Error ? err.message : 'error desconocido'}`;
  retryBtn.hidden = true;
  console.error(err);
});

// Mantener colores y textos de leyenda sincronizados con el estilo
const syncSwatch = (selector: string, color: string): void => {
  document.querySelectorAll(selector).forEach((el) => el.setAttribute('style', `background:${color}`));
};
syncSwatch('.sw-measured', HEIGHT_COLORS.measured);
syncSwatch('.sw-floors', HEIGHT_COLORS.floors);
syncSwatch('.sw-inegi', HEIGHT_COLORS.inegi);
syncSwatch('.sw-google', HEIGHT_COLORS.google);
syncSwatch('.sw-estimated', HEIGHT_COLORS.estimated);
syncSwatch('.sw-park', PARKS_FLAT_COLOR);
syncSwatch('.sw-facade-marfil', FACADE_SWATCH_COLORS.marfil);
syncSwatch('.sw-facade-ladrillo', FACADE_SWATCH_COLORS.ladrillo);
syncSwatch('.sw-facade-durazno', FACADE_SWATCH_COLORS.durazno);
syncSwatch('.sw-facade-gris', FACADE_SWATCH_COLORS.gris);
syncSwatch('.sw-road-asphalt', STREET_COLORS.asphaltMajor);
syncSwatch('.sw-road-sidewalk', STREET_COLORS.sidewalk);
syncSwatch('.sw-road-bus', STREET_COLORS.busLane);
syncSwatch('.sw-road-avenue', STREET_COLORS.avenueGold);
const miniSwatches = document.querySelectorAll('.legend-mini-swatches i');
[STREET_COLORS.asphaltMajor, STREET_COLORS.sidewalk, STREET_COLORS.busLane].forEach((color, i) => {
  miniSwatches[i]?.setAttribute('style', `background:${color}`);
});