import { describe, expect, it } from 'vitest';
import {
  HEIGHT_LABELS,
  toHeightSource,
  PILOT_BBOX,
  PILOT_CENTER,
  formatHeight,
  isHttpsUrl,
  isValidBBox,
  parseCityInfo,
  parseDemTileUrl,
  parseLandmarks,
  pickFocusCenter,
  resolveLocalUrl,
  roadGroup,
  tileIntersectsBbox,
  tileRangeForBbox,
} from '../src/data';
import { chooseLod, shouldDrawModel } from '../src/models3d';

const validInfo = {
  bbox: [-98.795, 20.05, -98.71, 20.155],
  counts: { buildings: 12450, roads: 3180, parks: 86 },
  sources: [
    { name: 'Overture Maps', url: 'https://overturemaps.org/' },
    { name: 'OpenStreetMap', url: 'https://www.openstreetmap.org/copyright' },
  ],
  dem: { minzoom: 11, maxzoom: 14 },
  attribution: '© OpenStreetMap contributors · Overture Maps Foundation',
};

describe('parseCityInfo', () => {
  it('acepta el contrato completo con relieve Terrarium', () => {
    const r = parseCityInfo(validInfo);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.dem).toEqual({ minzoom: 11, maxzoom: 14 });
      expect(r.value.counts.buildings).toBe(12450);
      expect(r.value.sources).toHaveLength(2);
      expect(r.value.bbox).toEqual(PILOT_BBOX);
    }
  });

  it('acepta dem null (relieve opcional)', () => {
    const r = parseCityInfo({ ...validInfo, dem: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.dem).toBeNull();
  });

  it('rechaza dem malformado, bbox invertido y counts incompletos con razón útil', () => {
    const badDem = parseCityInfo({ ...validInfo, dem: { minzoom: 15, maxzoom: 12 } });
    expect(badDem.ok).toBe(false);
    if (!badDem.ok) expect(badDem.reason).toMatch(/zoom/i);

    expect(parseCityInfo({ ...validInfo, bbox: [-98.71, 20.155, -98.795, 20.05] }).ok).toBe(false);
    expect(parseCityInfo({ ...validInfo, counts: { buildings: 10 } }).ok).toBe(false);
    expect(parseCityInfo({ ...validInfo, sources: 'no-array' }).ok).toBe(false);
    expect(parseCityInfo(null).ok).toBe(false);
    expect(parseCityInfo([1, 2, 3]).ok).toBe(false);
  });

  it('descarta enlaces de fuentes incompletos pero conserva info válida', () => {
    const r = parseCityInfo({ ...validInfo, sources: [null, { name: 'Sin url' }, { name: 'OSM', url: 'https://osm.org' }] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.sources).toEqual([{ name: 'OSM', url: 'https://osm.org' }]);
  });
});

describe('parseLandmarks', () => {
  const good = [
    {
      id: 'reloj-monumental',
      name: 'Reloj Monumental',
      center: [-98.7589, 20.0914],
      description: 'Reloj monumental en el centro de Pachuca.',
      source: 'https://es.wikipedia.org/wiki/Reloj_Monumental',
      model: true,
      height_m: 40,
    },
    {
      id: 'plaza-independencia',
      name: 'Plaza Independencia',
      center: [-98.758, 20.091],
      description: '',
      source: 'https://www.hidalgo.gob.mx/',
      model: false,
      height_m: null,
    },
  ];

  it('conserva elementos válidos y normaliza campos opcionales', () => {
    const r = parseLandmarks(good);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.items).toHaveLength(2);
      expect(r.value.dropped).toBe(0);
      expect(r.value.items[0].model).toBe(true);
      expect(r.value.items[1].height_m).toBeNull();
    }
  });

  it('omite duplicados, coordenadas fuera de rango, ids inválidos y enlaces no https', () => {
    const messy = [
      ...good,
      good[0],
      { id: 'malo', name: 'Coordenada mala', center: [-300, 20], model: false },
      { id: '', name: 'Sin id', center: [-98.75, 20.1], model: false },
      'no-es-objeto',
      { id: 'sin-https', name: 'Fuente no https', center: [-98.75, 20.1], description: 7, source: 'http://inseguro.example', model: 'si', height_m: -4 },
    ];
    const r = parseLandmarks(messy);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.items.map((i) => i.id)).toEqual(['reloj-monumental', 'plaza-independencia']);
      expect(r.value.dropped).toBe(5);
    }
    const insecure = parseLandmarks([{ ...good[0], source: 'http://example.com' }]);
    expect(insecure.ok && insecure.value.items[0].source).toBe('');
  });

  it('rechaza raíz que no es arreglo', () => {
    expect(parseLandmarks({ items: [] }).ok).toBe(false);
    expect(parseLandmarks(null).ok).toBe(false);
  });
});

describe('centro inicial desde índice real', () => {
  it('prioriza el Reloj Monumental del índice real (acentos o id)', () => {
    const items = parseLandmarks([
      { id: 'otro', name: 'Otro lugar', center: [-98.74, 20.12], model: false },
      { id: 'reloj-monumental-de-pachuca', name: 'Reloj Monumental', center: [-98.7589, 20.0914], model: true },
    ]);
    expect(items.ok).toBe(true);
    if (items.ok) {
      expect(pickFocusCenter(items.value.items)).toEqual([-98.7589, 20.0914]);
    }
  });

  it('usa primer modelo, luego primer lugar, y solo usa centro piloto si índice vacío', () => {
    const base = [
      { id: 'a', name: 'A', center: [-98.76, 20.1], model: false },
      { id: 'b', name: 'B', center: [-98.74, 20.12], model: true },
    ];
    const r = parseLandmarks(base);
    expect(r.ok && pickFocusCenter(r.value.items)).toEqual([-98.74, 20.12]);
    const none = parseLandmarks([]);
    expect(none.ok && pickFocusCenter(none.value.items)).toEqual(PILOT_CENTER);
  });
});

describe('geometría, tiles y clasificación', () => {
  it('calcula rangos de teselas dentro del bbox y descarta teselas lejanas', () => {
    const r = tileRangeForBbox(PILOT_BBOX, 12);
    expect(r.maxX).toBeGreaterThanOrEqual(r.minX);
    expect(r.maxY).toBeGreaterThanOrEqual(r.minY);
    expect(r.minX).toBeGreaterThan(0);
    for (let x = r.minX; x <= r.maxX; x++) {
      for (let y = r.minY; y <= r.maxY; y++) {
        expect(tileIntersectsBbox(12, x, y, PILOT_BBOX)).toBe(true);
      }
    }
    expect(tileIntersectsBbox(12, r.minX - 5, r.minY - 5, PILOT_BBOX)).toBe(false);
    expect(tileIntersectsBbox(12, r.maxX + 5, r.maxY + 5, PILOT_BBOX)).toBe(false);
  });

  it('interpreta URLs de protocolo DEM y rechaza coordenadas inválidas', () => {
    expect(parseDemTileUrl('pachuca-dem://12/1234/2345.png')).toEqual({ z: 12, x: 1234, y: 2345 });
    expect(parseDemTileUrl('pachuca-dem://12/1234/2345')).toEqual({ z: 12, x: 1234, y: 2345 });
    expect(parseDemTileUrl('pachuca-dem://12/99999/1.png')).toBeNull();
    expect(parseDemTileUrl('https://example.com/12/1/2.png')).toBeNull();
  });

  it('jerarquiza clases de calle reales', () => {
    expect(roadGroup('primary')).toBe('major');
    expect(roadGroup('motorway_link')).toBe('major');
    expect(roadGroup('tertiary')).toBe('secondary');
    expect(roadGroup('residential')).toBe('local');
    expect(roadGroup('footway')).toBe('path');
    expect(roadGroup(undefined)).toBe('local');
  });

  it('resuelve URLs relativas al directorio base (base relativa Vite)', () => {
    expect(resolveLocalUrl('/data/city.pmtiles', 'https://example.test/pachuca/index.html')).toBe(
      'https://example.test/pachuca/data/city.pmtiles',
    );
    expect(resolveLocalUrl('landmarks/reloj/lod0.glb', 'https://example.test/')).toBe(
      'https://example.test/landmarks/reloj/lod0.glb',
    );
  });

  it('valida https y bbox', () => {
    expect(isHttpsUrl('https://example.com')).toBe(true);
    expect(isHttpsUrl('http://example.com')).toBe(false);
    expect(isHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isValidBBox([-98.8, 20.08, -98.71, 20.15])).toBe(true);
    expect(isValidBBox([-98.7, 20.08, -98.71, 20.15])).toBe(false);
  });

  it('formatea alturas y elige LOD bajo demanda', () => {
    expect(formatHeight(null)).toBe('Sin dato de altura');
    expect(formatHeight(40.25)).toMatch(/m$/);
    expect(chooseLod(16, false)).toBe(0);
    expect(chooseLod(18, false)).toBe(1);
    expect(chooseLod(16.8, true)).toBe(1);
    expect(shouldDrawModel(100, 100, 400, 800)).toBe(true);
    expect(shouldDrawModel(5000, 100, 400, 800)).toBe(false);
    expect(HEIGHT_LABELS.measured).toBe('Altura medida');
    expect(toHeightSource('inegi')).toBe('inegi');
    expect(toHeightSource('otra')).toBe('unknown');
    expect(toHeightSource(undefined)).toBe('unknown');
  });
});
