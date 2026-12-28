import type es from './es.json';

export type Locale = 'es' | 'nhe' | 'en' | 'pt';
export type MessageKey = keyof typeof es;
type MessageDict = Record<MessageKey, string>;

export interface LocaleMeta {
  code: Locale;
  short: string;
  label: string;
  intl: string;
}

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  { code: 'es', short: 'ES', label: 'Español', intl: 'es-MX' },
  { code: 'nhe', short: 'NAH', label: 'Nahuatl (Huasteca)', intl: 'es-MX' },
  { code: 'en', short: 'EN', label: 'English', intl: 'en-US' },
  { code: 'pt', short: 'PT', label: 'Português', intl: 'pt-BR' },
] as const;

export const DEFAULT_LOCALE: Locale = 'es';
export const STORAGE_KEY = 'pachuca3d-lang';

const MESSAGES: Partial<Record<Locale, MessageDict>> = {};

const LOCALE_LOADERS: Record<Locale, () => Promise<{ default: MessageDict }>> = {
  es: () => import('./es.json') as Promise<{ default: MessageDict }>,
  nhe: () => import('./nhe.json') as Promise<{ default: MessageDict }>,
  en: () => import('./en.json') as Promise<{ default: MessageDict }>,
  pt: () => import('./pt.json') as Promise<{ default: MessageDict }>,
};

const pendingLoads = new Map<Locale, Promise<MessageDict>>();

export function isLocaleLoaded(locale: Locale = currentLocale): boolean {
  return Boolean(MESSAGES[locale]);
}

export function loadLocaleCatalog(locale: Locale): Promise<MessageDict> {
  const cached = MESSAGES[locale];
  if (cached) return Promise.resolve(cached);
  const inflight = pendingLoads.get(locale);
  if (inflight) return inflight;
  const loader = LOCALE_LOADERS[locale];
  const promise = loader()
    .then((mod) => {
      const dict = mod.default;
      MESSAGES[locale] = dict;
      pendingLoads.delete(locale);
      return dict;
    })
    .catch((err) => {
      pendingLoads.delete(locale);
      throw err;
    });
  pendingLoads.set(locale, promise);
  return promise;
}

const LOCALE_META_MAP: Record<Locale, LocaleMeta> = {
  es: SUPPORTED_LOCALES[0],
  nhe: SUPPORTED_LOCALES[1],
  en: SUPPORTED_LOCALES[2],
  pt: SUPPORTED_LOCALES[3],
};

export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'es' || v.startsWith('es-')) return 'es';
  if (v === 'nhe' || v === 'nah' || v.startsWith('nhe-') || v.startsWith('nah-')) return 'nhe';
  if (v === 'en' || v.startsWith('en-')) return 'en';
  if (v === 'pt' || v.startsWith('pt-')) return 'pt';
  return null;
}

function readUrlLocale(): Locale | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    return normalizeLocale(params.get('lang'));
  } catch {
    return null;
  }
}

function readStoredLocale(): Locale | null {
  if (typeof window === 'undefined') return null;
  try {
    return normalizeLocale(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

let currentLocale: Locale = readUrlLocale() ?? readStoredLocale() ?? DEFAULT_LOCALE;
let requestSeq = 0;
const listeners = new Set<(locale: Locale) => void>();

export function getLocale(): Locale {
  return currentLocale;
}

export function getLocaleMeta(locale: Locale = currentLocale): LocaleMeta {
  return LOCALE_META_MAP[locale];
}

function applyLocaleState(
  next: Locale,
  options?: { syncUrl?: boolean; persist?: boolean; forceNotify?: boolean },
): void {
  const syncUrl = options?.syncUrl ?? true;
  const persist = options?.persist ?? true;
  const changed = next !== currentLocale || Boolean(options?.forceNotify);
  currentLocale = next;

  if (typeof document !== 'undefined') {
    document.documentElement.lang = next;
  }

  if (persist && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignorar si almacenamiento local no está disponible (modo privado / sandbox).
    }
  }

  if (syncUrl && typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('lang', next);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch {
      // Ignorar si la URL no permite replaceState.
    }
  }

  if (changed) {
    for (const fn of listeners) fn(next);
  }
}

export async function setLocale(
  next: Locale,
  options?: { syncUrl?: boolean; persist?: boolean },
): Promise<void> {
  const seq = ++requestSeq;
  if (!MESSAGES[next]) {
    try {
      await loadLocaleCatalog(next);
    } catch {
      return;
    }
    if (seq !== requestSeq) return;
  }
  applyLocaleState(next, options);
}

export function initLocale(): Locale {
  const fromUrl = readUrlLocale();
  const fromStorage = readStoredLocale();
  const resolved = fromUrl ?? fromStorage ?? DEFAULT_LOCALE;
  const seq = ++requestSeq;
  currentLocale = resolved;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = resolved;
  }
  if (fromUrl && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, resolved);
    } catch {
      // Ignorar si almacenamiento local no está disponible.
    }
  }
  if (!MESSAGES[resolved]) {
    void loadLocaleCatalog(resolved)
      .then(() => {
        if (seq !== requestSeq) return;
        for (const fn of listeners) fn(resolved);
      })
      .catch(() => undefined);
  }
  return resolved;
}

export function onLocaleChange(fn: (locale: Locale) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const dict = MESSAGES[currentLocale] ?? MESSAGES.es;
  let text = dict?.[key] ?? MESSAGES.es?.[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function formatLocaleCount(n: number): string {
  return new Intl.NumberFormat(getLocaleMeta().intl).format(n);
}

export function formatLocaleHeight(h: number | null | undefined): string {
  if (h === null || h === undefined || !Number.isFinite(h)) return t('detail.noHeight');
  return `${new Intl.NumberFormat(getLocaleMeta().intl, { maximumFractionDigits: 1 }).format(h)} m`;
}

/** Construye hijos DOM seguros a partir de una plantilla con `{token}`, sin innerHTML. */
export function renderTemplateNodes(
  template: string,
  slots: Record<string, () => Node>,
): Node[] {
  const parts = template.split(/(\{[a-zA-Z0-9_]+\})/g);
  const nodes: Node[] = [];
  for (const part of parts) {
    if (!part) continue;
    const match = part.match(/^\{([a-zA-Z0-9_]+)\}$/);
    if (match && match[1] in slots) {
      nodes.push(slots[match[1]]());
    } else {
      nodes.push(document.createTextNode(part));
    }
  }
  return nodes;
}
