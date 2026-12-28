import { describe, expect, it } from 'vitest';
import es from '../src/i18n/es.json';
import nhe from '../src/i18n/nhe.json';
import en from '../src/i18n/en.json';
import pt from '../src/i18n/pt.json';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  getLocale,
  normalizeLocale,
  setLocale,
  t,
  type Locale,
} from '../src/i18n';

const DICTIONARIES: Record<Locale, Record<string, string>> = { es, nhe, en, pt };

function extractPlaceholders(s: string): string[] {
  return [...s.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((m) => m[0]).sort();
}

describe('i18n · catálogos ES · NAH (nhe) · EN · PT', () => {
  it('todos los catálogos comparten exactamente las mismas claves y ningún valor vacío', () => {
    const baseKeys = Object.keys(es).sort();
    expect(baseKeys.length).toBeGreaterThan(80);
    for (const meta of SUPPORTED_LOCALES) {
      const dict = DICTIONARIES[meta.code];
      expect(Object.keys(dict).sort(), `claves de ${meta.code}`).toEqual(baseKeys);
      for (const key of baseKeys) {
        expect(typeof dict[key], `${meta.code}.${key}`).toBe('string');
        expect(dict[key].trim().length, `${meta.code}.${key} vacío`).toBeGreaterThan(0);
      }
    }
  });

  it('conserva todos los placeholders {token} idénticos en cada idioma', () => {
    for (const [key, esVal] of Object.entries(es)) {
      const expected = extractPlaceholders(esVal);
      for (const meta of SUPPORTED_LOCALES) {
        if (meta.code === 'es') continue;
        const actual = extractPlaceholders(DICTIONARIES[meta.code][key]);
        expect(actual, `placeholders en ${meta.code}.${key}`).toEqual(expected);
      }
    }
  });

  it('normaliza códigos y alias (nah -> nhe, pt-BR -> pt) y mantiene es por defecto', () => {
    expect(DEFAULT_LOCALE).toBe('es');
    expect(normalizeLocale('es')).toBe('es');
    expect(normalizeLocale('es-MX')).toBe('es');
    expect(normalizeLocale('nhe')).toBe('nhe');
    expect(normalizeLocale('NAH')).toBe('nhe');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('pt-BR')).toBe('pt');
    expect(normalizeLocale('fr')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
  });

  it('cambia idioma bajo demanda y resuelve interpolaciones', async () => {
    const prev = getLocale();
    try {
      await setLocale('es', { syncUrl: false, persist: false });
      expect(getLocale()).toBe('es');
      expect(t('legend.toggle')).toBe('Leyenda');

      await setLocale('nhe', { syncUrl: false, persist: false });
      expect(getLocale()).toBe('nhe');
      expect(t('legend.heightsShare', { share: 12 })).toContain('12');

      await setLocale('en', { syncUrl: false, persist: false });
      expect(t('places.title')).toBe('Places');
      expect(t('detail.height', { height: '40 m' })).toBe('Height: 40 m');

      await setLocale('pt', { syncUrl: false, persist: false });
      expect(t('legend.toggle')).toBe('Legenda');
    } finally {
      await setLocale(prev, { syncUrl: false, persist: false });
    }
  });
});
