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

// Lo que está abierto, de abajo hacia arriba. Cada cosa tiene un paso en el historial.
const shown: Array<() => void> = [];
// Cuántos pasos había al agregar el último. Si hay más, alguien tocó un enlace de la página, no Atrás.
let length = 0;
let leaving = 0;

/**
 * Hace que Atrás cierre una ficha o un panel. Regresa una función: llámala con true cada vez que se muestre y con
 * false cada vez que se esconda. Repetirla no hace nada.
 */
export function closeWithBack(close: () => void): (open: boolean) => void {
  return (open) => {
    const place = shown.indexOf(close);
    if (open && place < 0) {
      shown.push(close);
      history.pushState({ ...history.state, shown: shown.length }, '');
      length = history.length;
    }
    // Si se cerró con Atrás, su paso ya no está.
    if (open || place < 0) return;
    shown.splice(place, 1);
    // A veces se cierran varias cosas a la vez. Sus pasos se dan juntos.
    if (!leaving++) queueMicrotask(() => history.go(-leaving));
  };
}

if (typeof window !== 'undefined') {
  // Al volver a cargar la página ya no hay nada abierto, pero el historial lo recuerda.
  if (history.state?.shown) history.replaceState({ ...history.state, shown: 0 }, '');
  window.addEventListener('popstate', ({ state }: PopStateEvent) => {
    if (leaving) {
      leaving = 0;
      return;
    }
    if (!shown.length || history.length > length) return;
    const steps: number = state?.shown ?? 0;
    while (shown.length > steps) shown.pop()!();
  });
}
