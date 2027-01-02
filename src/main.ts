import './styles.css';
import { HEIGHT_COLORS, isHttpsUrl, resolveLocalUrl, sharedJson } from './data';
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
import {
  formatLocaleCount,
  formatLocaleHeight,
  getLocale,
  getLocaleMeta,
  initLocale,
  normalizeLocale,
  onLocaleChange,
  renderTemplateNodes,
  setLocale,
  t,
  type Locale,
  type MessageKey,
} from './i18n';
import { closeWithBack } from './visit';
import type { AtlasStatus, Landmark } from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Elemento #${id} no encontrado`);
  return el as T;
};

initLocale();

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
const facadesNote = $('facades-note');
const heightsNote = $('heights-note');
const countsBox = $('counts-box');
const countBuildings = $('count-buildings');
const countRoads = $('count-roads');
const countParks = $('count-parks');
const banner = $('data-banner');
const bannerText = $('data-banner-text');
const retryBtn = $('data-retry') as HTMLButtonElement;

const langSwitcher = $('lang-switcher');
const langToggle = $('lang-toggle') as HTMLButtonElement;
const langCurrent = $('lang-current');
const langMenu = $('lang-menu');
const langOptions = Array.from(langMenu.querySelectorAll<HTMLButtonElement>('[data-lang]'));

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
const sourcesLegalDerived = $('sources-legal-derived');
const sourcesLegalLibs = $('sources-legal-libs');
const toastEl = $('toast');
const metaDescEl = document.querySelector<HTMLMetaElement>('meta[name="description"]');

const ODBL_URL = 'https://opendatacommons.org/licenses/odbl/1-0/';
const CC_BY_URL = 'https://creativecommons.org/licenses/by/4.0/';

const PLACE_CATEGORY_KEYS: Record<PlaceCategory, MessageKey> = {
  mall: 'places.cat.mall',
  supermarket: 'places.cat.supermarket',
  market: 'places.cat.market',
  hospital: 'places.cat.hospital',
  school: 'places.cat.school',
  university: 'places.cat.university',
  theatre: 'places.cat.theatre',
  museum: 'places.cat.museum',
  church: 'places.cat.church',
  stadium: 'places.cat.stadium',
  square: 'places.cat.square',
  government: 'places.cat.government',
  station: 'places.cat.station',
  fuel: 'places.cat.fuel',
  monument: 'places.cat.monument',
  hotel: 'places.cat.hotel',
  library: 'places.cat.library',
};

let atlas: AtlasController | null = null;
let currentItems: Landmark[] = [];
let droppedCount = 0;
let selectedId: string | null = null;
let lastLods: Record<string, 0 | 1> = {};
let lastStatus: AtlasStatus | null = null;
let lastCamera: { bearing: number; center: [number, number]; zoom: number } | null = null;
let initErrorMessage: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function createExternalLink(href: string, label: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = label;
  return a;
}

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3600);
}

const langBack = closeWithBack(() => setLangMenuOpen(false));
const legendBack = closeWithBack(() => setLegendOpen(false));
const placesBack = closeWithBack(() => setPlacesOpen(false));
const sourcesBack = closeWithBack(() => setSourcesOpen(false));
const detailBack = closeWithBack(() => void atlas?.selectLandmark(null, false));

function setLangMenuOpen(open: boolean): void {
  langBack(open);
  langToggle.setAttribute('aria-expanded', String(open));
  langMenu.hidden = !open;
}

langToggle.addEventListener('click', () => {
  setLangMenuOpen(langToggle.getAttribute('aria-expanded') !== 'true');
});

for (const opt of langOptions) {
  opt.addEventListener('click', () => {
    const code = normalizeLocale(opt.dataset.lang);
    if (code) setLocale(code);
    setLangMenuOpen(false);
    langToggle.focus();
  });
}

function syncLangSwitcher(locale: Locale): void {
  const meta = getLocaleMeta(locale);
  langCurrent.textContent = meta.short;
  for (const opt of langOptions) {
    const active = opt.dataset.lang === locale;
    opt.classList.toggle('is-active', active);
    opt.setAttribute('aria-checked', String(active));
  }
}

function setLegendOpen(open: boolean): void {
  legendBack(open);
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
  placesBack(open);
  placesToggle.setAttribute('aria-expanded', String(open));
  placesBody.hidden = !open;
  if (!open) return;
  if (isNarrow()) setLegendOpen(false);
  renderPlaceList();
  if (cityPlaces.length === 0) void loadCityPlaces();
}

interface CityPlace {
  name: string;
  cat: PlaceCategory;
  rank: number;
  center: [number, number];
}

const MAX_CITY_RESULTS = 40;
let cityPlaces: CityPlace[] = [];

function placeCategoryLabel(cat: PlaceCategory): string {
  return t(PLACE_CATEGORY_KEYS[cat]);
}

function placeMatchesQuery(place: CityPlace, q: string): boolean {
  const localized = placeCategoryLabel(place.cat);
  const spanish = PLACE_CATEGORY_LABELS[place.cat];
  return fold(`${place.name} ${localized} ${spanish}`).includes(q);
}

/** Lugares de OSM ya dibujados en el mapa, para el buscador. */
async function loadCityPlaces(): Promise<void> {
  try {
    const raw = (await sharedJson('data/lugares.json')) as {
      features: Array<{ properties: { name: string; cat: PlaceCategory; rank: number }; geometry: { coordinates: [number, number] } }>;
    };
    cityPlaces = raw.features
      .map(({ properties: p, geometry }) => ({
        name: p.name,
        cat: p.cat,
        rank: p.rank,
        center: geometry.coordinates,
      }))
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

function setSourcesOpen(open: boolean): void {
  sourcesBack(open);
  sourcesToggle.setAttribute('aria-expanded', String(open));
  sourcesPop.hidden = !open;
}

sourcesToggle.addEventListener('click', () => {
  setSourcesOpen(sourcesToggle.getAttribute('aria-expanded') !== 'true');
});

function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function syncPlacesSubtitle(): void {
  if (droppedCount > 0) {
    placesSubtitle.textContent = t('places.subtitleDropped', { count: droppedCount });
    return;
  }
  const focusName = atlas?.getFocusName();
  if (focusName && focusName !== 'Centro de Pachuca') {
    placesSubtitle.textContent = focusName;
    return;
  }
  placesSubtitle.textContent = t('places.subtitleDefault');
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
    ? cityPlaces.filter((p) => placeMatchesQuery(p, q) && !listed.has(fold(p.name))).slice(0, MAX_CITY_RESULTS)
    : [];

  if (currentItems.length === 0) {
    placesEmpty.hidden = false;
    placesEmpty.textContent = t('places.emptyNoIndex');
    return;
  }
  if (filtered.length + cityMatches.length === 0) {
    placesEmpty.hidden = false;
    placesEmpty.textContent = t('places.emptyNoMatches');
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
      h.textContent = formatLocaleHeight(lm.height_m);
      meta.append(h);
    } else if (lm.model) {
      const s = document.createElement('span');
      s.textContent = t('places.georefModel');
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
    meta.textContent = placeCategoryLabel(place.cat);
    left.append(name, meta);
    btn.append(left);
    li.append(btn);
    placesList.append(li);
  }
}

function renderDetail(landmark: Landmark | null): void {
  detailBack(landmark !== null);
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
  detailKicker.textContent = landmark.model ? t('detail.kickerModel') : t('detail.kickerPoi');
  detailName.textContent = landmark.name;
  detailDesc.textContent = landmark.description;
  detailDesc.hidden = landmark.description.trim().length === 0;
  detailHeight.hidden = landmark.height_m === null;
  if (landmark.height_m !== null) {
    detailHeight.textContent = t('detail.height', { height: formatLocaleHeight(landmark.height_m) });
  }
  detailModel.hidden = !landmark.model;
  if (landmark.model) {
    const lod = lastLods[landmark.id];
    detailModel.textContent = lod === 1 ? t('detail.model3dClose') : t('detail.model3d');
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

function syncReliefTitle(): void {
  if (!lastStatus) {
    btnRelief.title = t('controls.reliefTitleDefault');
    return;
  }
  const { available, enabled } = lastStatus.dem;
  btnRelief.title = available
    ? enabled
      ? t('controls.reliefHide')
      : t('controls.reliefShow')
    : t('controls.reliefUnavailable');
}

function updateBanner(s: AtlasStatus): void {
  if (initErrorMessage !== null) {
    bannerText.textContent = t('banner.initError', { message: initErrorMessage });
    banner.hidden = false;
    retryBtn.hidden = true;
    return;
  }
  let msg = '';
  if (s.tiles.state === 'unavailable') {
    msg = t('banner.tilesUnavailable');
  } else if (s.info.state === 'error') {
    msg = t('banner.infoError');
  } else if (s.landmarks.state === 'error') {
    msg = t('banner.landmarksError');
  }
  if (msg) {
    bannerText.textContent = msg;
    banner.hidden = false;
    retryBtn.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function renderLegendNotes(): void {
  const info = atlas?.getInfo();
  const shareText =
    info && info.estimatedHeights !== null
      ? t('legend.heightsShare', {
          share: Math.round((100 * info.estimatedHeights) / info.counts.buildings),
        })
      : '';

  const facadesShareSpan = document.createElement('span');
  facadesShareSpan.className = 'heights-share';
  facadesShareSpan.textContent = shareText || t('legend.facadesNoteDefaultShare');
  facadesNote.replaceChildren(
    ...renderTemplateNodes(t('legend.facadesNote'), {
      share: () => facadesShareSpan,
    }),
  );

  const heightsShareSpan = document.createElement('span');
  heightsShareSpan.className = 'heights-share';
  heightsShareSpan.textContent = shareText;
  heightsNote.replaceChildren(
    ...renderTemplateNodes(t('legend.heightsNote'), {
      share: () => heightsShareSpan,
    }),
  );
}

function renderLegalNotes(): void {
  sourcesLegalDerived.replaceChildren(
    ...renderTemplateNodes(t('sources.legalDerived'), {
      odbl: () => createExternalLink(ODBL_URL, 'ODbL 1.0 ↗'),
      ccby: () => createExternalLink(CC_BY_URL, 'CC BY 4.0 ↗'),
      license: () => {
        const code = document.createElement('code');
        code.textContent = 'LICENSE';
        return code;
      },
    }),
  );
  sourcesLegalLibs.replaceChildren(
    ...renderTemplateNodes(t('sources.legalLibs'), {
      licencias: () => createExternalLink('LICENCIAS.txt', t('sources.legalLibsLink')),
    }),
  );
}

function renderSources(): void {
  renderLegendNotes();
  renderLegalNotes();

  const info = atlas?.getInfo();
  if (!info) {
    countsBox.hidden = true;
    attributionText.textContent = '© OpenStreetMap contributors, Overture Maps Foundation';
    sourcesAttribution.textContent = t('sources.infoUnavailable');
    sourcesList.replaceChildren();
    return;
  }
  countsBox.hidden = false;
  countBuildings.textContent = formatLocaleCount(info.counts.buildings);
  countRoads.textContent = formatLocaleCount(info.counts.roads);
  countParks.textContent = formatLocaleCount(info.counts.parks);
  attributionText.textContent = '© OpenStreetMap contributors, Overture Maps Foundation';
  sourcesAttribution.textContent = info.attribution.trim() || t('sources.noAttribution');

  sourcesList.replaceChildren();
  for (const s of info.sources) {
    if (!isSafeExternalUrl(s.url)) continue;
    const li = document.createElement('li');
    li.append(createExternalLink(s.url, `${s.name} ↗`));
    sourcesList.append(li);
  }
  const osmLi = document.createElement('li');
  osmLi.append(createExternalLink('https://www.openstreetmap.org/copyright', t('sources.osmTreesLink')));
  sourcesList.append(osmLi);
}

function syncCameraReadout(bearing: number, center: [number, number], zoom: number): void {
  lastCamera = { bearing, center: [center[0], center[1]], zoom };
  compassRose.style.transform = `rotate(${(-bearing).toFixed(1)}deg)`;
  const latDir = center[1] >= 0 ? t('coords.north') : t('coords.south');
  const lonDir = center[0] < 0 ? t('coords.west') : t('coords.east');
  coordsEl.textContent = `${Math.abs(center[1]).toFixed(4)}° ${latDir}, ${Math.abs(center[0]).toFixed(4)}° ${lonDir} · z${zoom.toFixed(1)}`;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!langMenu.hidden) {
      setLangMenuOpen(false);
      langToggle.focus();
      return;
    }
    if (!sourcesPop.hidden) {
      setSourcesOpen(false);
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
  const target = e.target as Node;
  if (!langMenu.hidden && !langSwitcher.contains(target)) {
    setLangMenuOpen(false);
  }
  if (!sourcesPop.hidden && !sourcesPop.contains(target) && !sourcesToggle.contains(target)) setSourcesOpen(false);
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
  detailCaption.textContent = detail ? t('legend.captionFacades') : t('legend.captionHeights');
  facadesLegend.hidden = !detail;
  heightsLegend.hidden = detail;
  document.documentElement.dataset.atlasDetail = detail ? 'fachadas' : 'alturas';
  syncBuildingMode();
  if (emitEvent) window.dispatchEvent(createAtlasDetailEvent(detail));
}

btnFachadas.addEventListener('click', () => applyDetailMode(true));
btnAlturas.addEventListener('click', () => applyDetailMode(false));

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
  legendLifeCaption.setAttribute('title', vidaEnabled ? t('legend.lifeActiveTitle') : t('legend.lifePausedTitle'));
  if (emitEvent) window.dispatchEvent(createAtlasLifeEvent(vidaEnabled));
}

btnVida.addEventListener('click', () => applyVidaState(!vidaEnabled));

function applyTranslations(): void {
  const locale = getLocale();
  document.documentElement.lang = locale;
  document.title = t('meta.title');
  if (metaDescEl) metaDescEl.content = t('meta.description');

  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n as MessageKey | undefined;
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-aria]').forEach((el) => {
    const key = el.dataset.i18nAria as MessageKey | undefined;
    if (key) el.setAttribute('aria-label', t(key));
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle as MessageKey | undefined;
    if (key) el.setAttribute('title', t(key));
  });
  document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder as MessageKey | undefined;
    if (key) el.placeholder = t(key);
  });

  syncLangSwitcher(locale);
  applyDetailMode(detailFacades, false);
  applyVidaState(vidaEnabled, false);
  syncReliefTitle();
  syncPlacesSubtitle();
  renderSources();
  renderPlaceList();

  if (selectedId) {
    const selected = currentItems.find((l) => l.id === selectedId) ?? null;
    if (selected) renderDetail(selected);
  } else {
    detailKicker.textContent = t('detail.kickerDefault');
  }

  if (lastCamera) {
    syncCameraReadout(lastCamera.bearing, lastCamera.center, lastCamera.zoom);
  }
  if (lastStatus) {
    updateBanner(lastStatus);
  } else if (initErrorMessage !== null) {
    bannerText.textContent = t('banner.initError', { message: initErrorMessage });
  }
}

onLocaleChange(() => applyTranslations());
applyTranslations();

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
    lastStatus = s;
    sync3dButton(s.is3d);
    syncReliefButton(s.dem.available, s.dem.enabled);
    syncReliefTitle();
    lastLods = s.models3d.lods;
    if (selectedId) {
      const lm = currentItems.find((l) => l.id === selectedId);
      if (lm && lm.model && !detailModel.hidden) {
        detailModel.textContent = s.models3d.lods[lm.id] === 1 ? t('detail.model3dClose') : t('detail.model3d');
      }
    }
    updateBanner(s);
  },
  onLandmarks: (items, dropped) => {
    currentItems = items;
    droppedCount = dropped;
    syncPlacesSubtitle();
    renderPlaceList();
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
  syncPlacesSubtitle();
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
  initErrorMessage = err instanceof Error ? err.message : t('banner.unknownError');
  banner.hidden = false;
  bannerText.textContent = t('banner.initError', { message: initErrorMessage });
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
syncSwatch('.sw-road-asphalt', STREET_COLORS.asphalt);
syncSwatch('.sw-road-sidewalk', STREET_COLORS.sidewalk);
syncSwatch('.sw-road-bus', STREET_COLORS.busLane);
syncSwatch('.sw-road-avenue', STREET_COLORS.avenueGold);
const miniSwatches = document.querySelectorAll('.legend-mini-swatches i');
[STREET_COLORS.asphalt, STREET_COLORS.sidewalk, STREET_COLORS.busLane].forEach((color, i) => {
  miniSwatches[i]?.setAttribute('style', `background:${color}`);
});
