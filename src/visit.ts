// Lo que se nota al visitar la ciudad con un celular: cambiar de app y regresar, y tocar Atrás con algo abierto.
// Es la versión de esta ciudad de un archivo que propuse para México 3D: https://github.com/CoyStan/mexico-3d/pull/50
import type { Map as MaplibreMap } from 'maplibre-gl';
import { t } from './i18n';

// Si el celular quita los gráficos otra vez antes de cinco minutos, no le alcanza la memoria. Abrir la ciudad sin
// preguntar sería no acabar nunca.
const AGAIN_MS = 5 * 60_000;
const KEY = 'visita';

interface View {
  center: [number, number];
  zoom: number;
  pitch: number;
  bearing: number;
}

interface Saved {
  at?: number;
  view?: View;
}

/** Lo que quedó guardado en esta pestaña. Algunos navegadores no dejan guardar nada. */
function read(): Saved {
  try {
    return (JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Saved | null) ?? {};
  } catch {
    return {};
  }
}

function write(value: Saved): boolean {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(value));
    return read().at === value.at;
  } catch {
    return false;
  }
}

/**
 * Abre la ciudad de nuevo, en la misma vista, si el celular le quitó los gráficos. Lo hace con poca memoria, casi
 * siempre al cambiar de app. MapLibre rehace sus capas después de eso, pero no las de Three.js.
 */
export function keepGraphics(map: MaplibreMap): void {
  let lost = false;
  const open = (): void => {
    // Mientras nadie la ve no hay prisa, y el celular podría quitárselos otra vez.
    if (!lost || document.hidden) return;
    lost = false;
    const again = Date.now() - (read().at ?? 0) < AGAIN_MS;
    const view: View = {
      center: map.getCenter().toArray(),
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
    };
    const saved = write({ at: Date.now(), view });
    // Sin dónde anotar cuándo fue la última vez, mejor pregunta.
    if (again || !saved) ask();
    else location.reload();
  };
  map.getCanvas().addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    lost = true;
    open();
  });
  document.addEventListener('visibilitychange', open);

  const { at, view } = read();
  if (!view) return;
  write({ at });
  map.jumpTo(view);
}

/** Un aviso con un botón, por si abrir la ciudad sin preguntar ya no sirvió. */
function ask(): void {
  const notice = document.createElement('div');
  notice.className = 'paused';
  notice.setAttribute('role', 'alertdialog');
  notice.setAttribute('aria-labelledby', 'paused-text');
  const text = document.createElement('p');
  text.id = 'paused-text';
  text.textContent = t('paused.text');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-primary';
  button.textContent = t('paused.open');
  button.addEventListener('click', () => location.reload());
  notice.append(text, button);
  document.body.append(notice);
  button.focus();
}

// Lo que está abierto, de abajo hacia arriba, y cuántos pasos lleva agregados al historial.
const shown: Array<() => void> = [];
let steps = 0;
// A cuántos pasos vamos a quedar si estamos quitando alguno, y si falta acomodarlos.
let going: number | null = null;
let waiting = false;

/** Agrega o quita los pasos que hagan falta. Lo que cambia en un mismo instante se cuenta junto. */
function settle(): void {
  waiting = false;
  if (going !== null) return;
  for (; steps < shown.length; steps++) {
    // Cada paso lleva anotado cuántas cosas quedan abiertas al volver a él.
    history.replaceState({ ...history.state, shown: steps }, '');
    history.pushState(null, '');
  }
  if (steps === shown.length) return;
  going = shown.length;
  history.go(going - steps);
}

/**
 * Hace que Atrás cierre una ficha o un panel. Regresa una función: llámala con true cada vez que se muestre y con
 * false cada vez que se esconda. Repetirla no hace nada, y cambiar una cosa por otra no agrega pasos.
 */
export function closeWithBack(close: () => void): (open: boolean) => void {
  return (open) => {
    const place = shown.indexOf(close);
    if (open === place >= 0) return;
    if (open) shown.push(close);
    else shown.splice(place, 1);
    if (!waiting) queueMicrotask(settle);
    waiting = true;
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', ({ state }: PopStateEvent) => {
    if (going !== null) {
      steps = going;
      going = null;
      // Mientras tanto se pudo abrir otra cosa.
      settle();
      return;
    }
    // Un paso sin nota no es de aquí: es un enlace de la página.
    const left: number = state?.shown ?? shown.length;
    if (shown.length <= left) return;
    steps = left;
    for (const close of shown.splice(left).reverse()) close();
  });
}
