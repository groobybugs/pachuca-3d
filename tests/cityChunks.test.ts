import { describe, expect, it, vi, afterEach } from 'vitest';
import { PMTiles, TileType, type Source } from 'pmtiles';
// @ts-expect-error Vitest corre en Node; el repo no instala @types/node.
import { readFileSync } from 'node:fs';
import {
  CITY_CHUNK_ZOOM,
  CITY_MAX_CHUNKS,
  CITY_MIN_CHUNKS,
  CHUNK_CLOCK_ID,
  DEFAULT_CHUNK_ORIGIN,
  ChunkStreamPlanner,
  buildTileFragments,
  clipRingToTileSquare,
  computeOwnedBuildings,
  decodeMvtBuildings,
  distanceToTileMeters,
  lodForDistance,
  lngLatToTile,
  makeChunkKey,
  parseChunkKey,
  selectCameraTiles,
  selectLruEvictions,
  tileBoundsLngLat,
  tilePxToLocalMeters,
  type CameraTileCandidate,
  type DecodedBuildingTile,
  type FlatRing,
  type LocalFragment,
  type MvtBuildingFeature,
  type NeighborhoodFragments,
  type PlannerRecord,
  type TileCoord,
} from '../src/chunkMath';
import {
  buildGeometryData,
  ringArea,
  type Ring,
} from '../src/districtGeometry';
import { CityChunksLayer, extractBuildingIds } from '../src/cityChunks';

const ORIGIN = DEFAULT_CHUNK_ORIGIN;
const Z = CITY_CHUNK_ZOOM;

function openLocalArchive(): { archive: PMTiles; close: () => void } {
  const bytes: Uint8Array = readFileSync(new URL('../public/data/city.pmtiles', import.meta.url));
  const source: Source = {
    getKey: () => 'local-test-city.pmtiles',
    getBytes: async (offset: number, length: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new DOMException('AbortError', 'AbortError');
      const copy = new Uint8Array(bytes.subarray(offset, offset + length));
      return { data: copy.buffer };
    },
  };
  return { archive: new PMTiles(source), close: () => undefined };
}

function rectFlat(x0: number, y0: number, x1: number, y1: number): FlatRing {
  return [x0, y0, x1, y0, x1, y1, x0, y1];
}

function syntheticFeature(id: number, x0: number, y0: number, x1: number, y1: number, h = 9, source = 'measured'): MvtBuildingFeature {
  return { id, h, source, polygons: [[rectFlat(x0, y0, x1, y1)]] };
}

function decodedTile(feats: MvtBuildingFeature[], extent = 4096): DecodedBuildingTile {
  return { extent, features: feats };
}

function shoelaceArea(r: Ring): number {
  return Math.abs(ringArea(r));
}

function makeCandidates(center: [number, number], count = CITY_MAX_CHUNKS): CameraTileCandidate[] {
  const base = lngLatToTile(center[0], center[1], Z);
  const out: CameraTileCandidate[] = [];
  for (let dy = -2; dy <= 2 && out.length < count; dy++) {
    for (let dx = -2; dx <= 2 && out.length < count; dx++) {
      const x = base.x + dx;
      const y = base.y + dy;
      out.push({
        key: makeChunkKey(x, y, Z),
        z: Z,
        x,
        y,
        distM: distanceToTileMeters(center[0], center[1], x, y, Z),
        centerDistM: Math.hypot(dx, dy),
      });
    }
  }
  return out.sort((a, b) => a.distM - b.distM || a.x - b.x || a.y - b.y);
}

/* --------------------- Codificador MVT mínimo de prueba ------------------- */

function encVarint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  if (n > 0xffffffff) {
    let big = BigInt(n);
    while (big > 127n) {
      out.push(Number(big & 127n) | 128);
      big >>= 7n;
    }
    out.push(Number(big));
    return out;
  }
  while (v >= 128) {
    out.push((v & 127) | 128);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encZigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function encTag(field: number, wire: number): number[] {
  return encVarint(field * 8 + wire);
}

function encBytesField(field: number, payload: number[]): number[] {
  return [...encTag(field, 2), ...encVarint(payload.length), ...payload];
}

function encodeGeometryRings(rings: Array<Array<[number, number]>>): number[] {
  let x = 0, y = 0;
  const out: number[] = [];
  for (const ring of rings) {
    const pts = [...ring, ring[0]];
    out.push(...encVarint(9)); // MoveTo count 1
    out.push(...encVarint(encZigzag(pts[0][0] - x)), ...encVarint(encZigzag(pts[0][1] - y)));
    x = pts[0][0]; y = pts[0][1];
    out.push(...encVarint(((pts.length - 1) << 3) | 2)); // LineTo N-1
    for (let i = 1; i < pts.length; i++) {
      out.push(...encVarint(encZigzag(pts[i][0] - x)), ...encVarint(encZigzag(pts[i][1] - y)));
      x = pts[i][0]; y = pts[i][1];
    }
    out.push(...encVarint(15)); // ClosePath
  }
  return out;
}

function buildSyntheticMvt(): Uint8Array {
  // Value 0: double h=7.25 (tag 25, wire 1), Value 1: string source (tag 10, wire 2)
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, 7.25, true);
  const valDouble = [...encTag(3, 1), ...Array.from(new Uint8Array(dv.buffer))];
  const valStr = encBytesField(1, [...new TextEncoder().encode('measured')]);

  // Feature 1: id 9001, Polygon outer + hole (CCW/CW opuesto en pantalla y-down)
  const outer: Array<[number, number]> = [[100, 100], [500, 100], [500, 400], [100, 400]];
  const hole: Array<[number, number]> = [[180, 180], [180, 300], [300, 300], [300, 180]]; // winding inverso
  const g1 = encodeGeometryRings([outer, hole]);
  const tags1 = [...encVarint(0), ...encVarint(0), ...encVarint(1), ...encVarint(1)];
  const feat1 = [
    ...encTag(1, 0), ...encVarint(9001),
    ...encBytesField(2, tags1),
    ...encTag(3, 0), ...encVarint(3),
    ...encBytesField(4, g1),
  ];

  // Feature 2: id 9002, MultiPolygon (dos exteriores), h float32=12.5, tags unpacked
  const p2a: Array<[number, number]> = [[1000, 1000], [1300, 1000], [1300, 1300], [1000, 1300]];
  const p2b: Array<[number, number]> = [[1600, 1000], [1900, 1000], [1900, 1300], [1600, 1300]];
  const g2 = encodeGeometryRings([p2a, p2b]);
  const vf = new DataView(new ArrayBuffer(4));
  vf.setFloat32(0, 12.5, true);
  const valFloat = [...encTag(2, 5), ...Array.from(new Uint8Array(vf.buffer))];
  void valFloat;
  // feature 2 usa h float32 (value index 2) y source (index 1), tags no empaquetados (wire 0)
  const feat2 = [
    ...encTag(1, 0), ...encVarint(9002),
    ...encTag(2, 0), ...encVarint(0),
    ...encTag(2, 0), ...encVarint(2),
    ...encTag(2, 0), ...encVarint(1),
    ...encTag(2, 0), ...encVarint(1),
    ...encTag(3, 0), ...encVarint(3),
    ...encBytesField(4, g2),
  ];

  const layerPayload = [
    ...encTag(15, 0), ...encVarint(2),
    ...encBytesField(1, [...new TextEncoder().encode('buildings')]),
    ...encBytesField(2, feat1),
    ...encBytesField(2, feat2),
    // keys/values en orden: field 3 keys, field 4 values
    ...encBytesField(3, [...new TextEncoder().encode('h')]),
    ...encBytesField(3, [...new TextEncoder().encode('source')]),
    ...encBytesField(4, valDouble),
    ...encBytesField(4, valStr),
    ...encBytesField(4, valFloat),
    ...encTag(5, 0), ...encVarint(4096),
  ];
  return new Uint8Array(encBytesField(3, layerPayload));
}

/* --------------------------------- Tests --------------------------------- */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('decodificador MVT propio y PMTiles real', () => {
  it('decodifica Polygon con hueco y MultiPolygon, tipos Value y tags empaquetados/no empaquetados', () => {
    const mvt = buildSyntheticMvt();
    const dec = decodeMvtBuildings(mvt);
    expect(dec.extent).toBe(4096);
    expect(dec.features.length).toBe(2);

    const f1 = dec.features.find((f) => f.id === 9001)!;
    expect(f1).toBeDefined();
    expect(f1.h).toBeCloseTo(7.25, 6);
    expect(f1.source).toBe('measured');
    expect(f1.polygons.length).toBe(1);
    expect(f1.polygons[0].length).toBe(2); // exterior + hueco
    expect(f1.polygons[0][0].slice(0, 4)).toEqual([100, 100, 500, 100]);

    const f2 = dec.features.find((f) => f.id === 9002)!;
    expect(f2).toBeDefined();
    expect(f2.h).toBeCloseTo(12.5, 6);
    expect(f2.source).toBe('measured');
    expect(f2.polygons.length).toBe(2); // MultiPolygon -> dos exteriores
    expect(f2.polygons[0].length).toBe(1);
    expect(f2.polygons[1][0].slice(0, 2)).toEqual([1600, 1000]);

    // Bytes corruptos / vacíos no rompen al worker
    expect(decodeMvtBuildings(new Uint8Array(0)).features).toEqual([]);
    expect(decodeMvtBuildings(new Uint8Array([26, 5, 8, 99])).features.length).toBeGreaterThanOrEqual(0);
  });

  it('decodifica city.pmtiles real con pmtiles, conserva ids, h/source y orientación Mercator', async () => {
    const { archive, close } = openLocalArchive();
    try {
      const header = await archive.getHeader();
      expect(header.tileType).toBe(TileType.Mvt);
      expect(header.minZoom).toBe(12);
      expect(header.maxZoom).toBe(16);

      const res1 = await archive.getZxy(16, 14793, 29025);
      const res2 = await archive.getZxy(16, 14794, 29025);
      expect(res1?.data).toBeDefined();
      expect(res2?.data).toBeDefined();

      const t1 = decodeMvtBuildings(res1!.data);
      const t2 = decodeMvtBuildings(res2!.data);
      expect(t1.extent).toBe(4096);
      expect(t1.features.length).toBe(611);
      expect(t2.features.length).toBe(953);

      const ids1 = new Set(t1.features.map((f) => f.id));
      expect(ids1.size).toBe(t1.features.length); // ids únicos dentro de tesela
      for (const f of t1.features.slice(0, 50)) {
        expect(Number.isInteger(f.id)).toBe(true);
        expect(Number.isFinite(f.h)).toBe(true);
        expect(f.h).toBeGreaterThan(0);
        expect(['measured', 'floors', 'inegi', 'google', 'estimated']).toContain(f.source);
        expect(f.polygons.length).toBeGreaterThan(0);
      }

      // Reloj 81099 existe en tesela del origen real
      const clockTile = lngLatToTile(ORIGIN[0], ORIGIN[1], Z);
      const resClock = await archive.getZxy(clockTile.z, clockTile.x, clockTile.y);
      const tClock = decodeMvtBuildings(resClock!.data);
      expect(tClock.features.some((f) => f.id === CHUNK_CLOCK_ID)).toBe(true);

      // Coordenadas y área coinciden con centro.json en un edificio interior real
      const centroRaw = JSON.parse(String(readFileSync(new URL('../public/data/centro.json', import.meta.url))));
      const fragMap = buildTileFragments(clockTile, tClock, ORIGIN);
      let compared = 0;
      for (const cb of centroRaw.buildings as Array<{ id: number; h: number; rings: number[][][] }>) {
        const frag = fragMap.get(cb.id);
        if (!frag || frag.polygons.length !== 1 || frag.polygons[0].length !== cb.rings.length) continue;
        const localOuter = cb.rings[0].map(([x, y]) => [x, y] as [number, number]);
        const expectedArea = shoelaceArea(localOuter);
        if (expectedArea < 80 || frag.area < expectedArea * 0.9 || frag.area > expectedArea * 1.1) continue;
        // Comparar bounding box relativo: posiciones deben solaparse casi por completo (< 2 m de desfase)
        const aBox = bboxOf(frag.polygons[0][0]);
        const bBox = bboxOf(localOuter);
        if (Math.abs(aBox[0] - bBox[0]) < 2.5 && Math.abs(aBox[1] - bBox[1]) < 2.5) compared++;
        if (compared >= 5) break;
      }
      expect(compared).toBeGreaterThanOrEqual(5);

      // Solape real de IDs entre teselas vecinas (justifica fusión/dueño)
      const ids2 = new Set(t2.features.map((f) => f.id));
      const overlap = [...ids1].filter((id) => ids2.has(id));
      expect(overlap.length).toBeGreaterThan(10);
    } finally {
      close();
    }
  });

  it('extrae centroIds únicos ordenados para exclusión prioritaria', () => {
    const ids = extractBuildingIds({ buildings: [{ id: 9 }, { id: 3 }, { id: 9 }, { id: 'x' }, { id: 81099 }] });
    expect(ids).toEqual([3, 9, 81099]);
    expect(extractBuildingIds(null)).toEqual([]);
  });
});

function bboxOf(r: Ring): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of r) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return [minX, minY, maxX, maxY];
}

describe('dueño único entre costuras, fusión sin duplicados ni mitades', () => {
  it('edificio partido por borde exacto de tesela: una sola dueña, área completa y sin solape', () => {
    const A: TileCoord = { z: Z, x: 14794, y: 29025 };
    const B: TileCoord = { z: Z, x: 14795, y: 29025 };
    // Rectángulo global px en coordenadas de tesela A: de 3990 a 4230 (cruza 4096 -> 134 px en A y 134 en B? 4096-3990=106 en A, 134 en B)
    const fA = syntheticFeature(70001, 3990, 2000, 4096 + 40, 2240, 12);
    const fB = syntheticFeature(70001, -100, 2000, 134, 2240, 12);
    const fAOnly = syntheticFeature(70002, 3000, 3000, 3150, 3120, 8);
    const fBOnly = syntheticFeature(70003, 200, 2500, 380, 2660, 8);

    const byA = buildTileFragments(A, decodedTile([fA, fAOnly]), ORIGIN);
    const byB = buildTileFragments(B, decodedTile([fB, fBOnly]), ORIGIN);
    const nb = ([t, m]: [TileCoord, Map<number, LocalFragment>]): NeighborhoodFragments => ({ tile: t, byId: m });
    const allNb = [nb([A, byA]), nb([B, byB])];

    const ownedA = computeOwnedBuildings(A, byA, allNb);
    const ownedB = computeOwnedBuildings(B, byB, allNb);
    const idsA = ownedA.map((b) => b.id);
    const idsB = ownedB.map((b) => b.id);

    // Sin duplicados entre vecinos
    expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);
    expect(idsA.includes(70002)).toBe(true);
    expect(idsB.includes(70003)).toBe(true);

    // Edificio 70001 tiene exactamente un dueño (A: 106 px vs B: 134 px -> gana B por área mayor)
    const ownersOf70001 = [...idsA, ...idsB].filter((id) => id === 70001);
    expect(ownersOf70001).toEqual([70001]);
    const ownerBuilding = (ownedB.find((b) => b.id === 70001) ?? ownedA.find((b) => b.id === 70001))!;
    expect(ownerBuilding.polygons.length).toBe(2); // dos fragmentos fusionados

    // Área total fusionada == área del rectángulo completo de 234 px x 240 px (sin mitades ni solapes)
    const p0 = tilePxToLocalMeters(3990, 2000, 4096, A.x, A.y, Z, ORIGIN);
    const p1 = tilePxToLocalMeters(4096 + 134, 2240, 4096, A.x, A.y, Z, ORIGIN);
    const expectedArea = Math.abs((p1[0] - p0[0]) * (p1[1] - p0[1]));
    expect(ownerBuilding.area).toBeCloseTo(expectedArea, 1);
    const sumPolyAreas = ownerBuilding.polygons.reduce((acc, pol) => acc + shoelaceArea(pol[0]), 0);
    expect(sumPolyAreas).toBeCloseTo(ownerBuilding.area, 4);

    // Idempotencia respecto al orden de vecinos de entrada
    const ownedBRev = computeOwnedBuildings(B, byB, [...allNb].reverse());
    expect(ownedBRev.map((b) => b.id)).toEqual(idsB);
    expect(ownedBRev.find((b) => b.id === 70001)!.area).toBeCloseTo(ownerBuilding.area, 4);
  });

  it('clipRingToTileSquare recorta buffers MVT negativos y >extent con snap exacto', () => {
    const clipped = clipRingToTileSquare(rectFlat(-50, -20, 4150, 4220), 4096);
    expect(clipped.length).toBe(4);
    const xs = clipped.map((p) => p[0]);
    const ys = clipped.map((p) => p[1]);
    expect(Math.min(...xs)).toBe(0);
    expect(Math.max(...xs)).toBe(4096);
    expect(Math.min(...ys)).toBe(0);
    expect(Math.max(...ys)).toBe(4096);
  });

  it('malla sobre edificio fusionado multipolígono conserva área de losa y typed arrays transferibles', () => {
    const polys: number[][][][] = [
      [[[0, 0], [20, 0], [20, 20], [0, 20]]],
      [[[30, 0], [50, 0], [50, 20], [30, 20]]],
    ];
    const near = buildGeometryData(
      { origin: ORIGIN, buildings: [{ id: 555, h: 10, source: 'measured', rings: polys[0], polygons: polys }] },
      2, 2, { detail: true, includeShadow: false },
    );
    const far = buildGeometryData(
      { origin: ORIGIN, buildings: [{ id: 555, h: 10, source: 'measured', rings: polys[0], polygons: polys }] },
      2, 2, { detail: false, includeShadow: false },
    );
    expect(near.coveredIds).toEqual([555]);
    expect(near.props).not.toBeNull(); // LOD cercano: props
    expect(far.props).toBeNull(); // LOD lejano: sin props
    expect(far.shadow).toBeNull();
    expect(far.triangleCount).toBeLessThan(near.triangleCount); // sin pretiles -> menos triángulos

    // Área de losas horizontales en far = 2 * 400 m2 = 800 m2
    let roofArea = 0;
    for (const rb of far.roofs) {
      const pos = rb.data.positions;
      const idx = rb.data.indices;
      expect(rb.data.positions).toBeInstanceOf(Float32Array);
      expect(rb.data.indices).toBeInstanceOf(Uint32Array);
      for (let i = 0; i < idx.length; i += 3) {
        const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
        expect(pos[a + 1]).toBeCloseTo(pos[b + 1], 4);
        expect(pos[a + 1]).toBeCloseTo(pos[c + 1], 4);
        roofArea += Math.abs((pos[b] - pos[a]) * (pos[c + 2] - pos[a + 2]) - (pos[c] - pos[a]) * (pos[b + 2] - pos[a + 2])) * 0.5;
      }
    }
    expect(roofArea).toBeCloseTo(800, 1);
  });

  it('contra city.pmtiles real (7x7): cero IDs duplicados, cero huecos en 3x3 interior y área de costuras conservada', async () => {
    const { archive, close } = openLocalArchive();
    try {
      const center = lngLatToTile(ORIGIN[0], ORIGIN[1], Z);
      const byKey = new Map<string, Map<number, LocalFragment>>();
      const coords = new Map<string, TileCoord>();
      const fetches: Promise<void>[] = [];
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const x = center.x + dx;
          const y = center.y + dy;
          const key = makeChunkKey(x, y, Z);
          const tc: TileCoord = { z: Z, x, y };
          coords.set(key, tc);
          fetches.push((async () => {
            const res = await archive.getZxy(Z, x, y);
            const dec = res ? decodeMvtBuildings(res.data) : { extent: 4096, features: [] };
            byKey.set(key, buildTileFragments(tc, dec, ORIGIN));
          })());
        }
      }
      await Promise.all(fetches);

      const owners: Array<{ tile: TileCoord; ids: number[]; buildings: ReturnType<typeof computeOwnedBuildings> }> = [];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const tc: TileCoord = { z: Z, x: center.x + dx, y: center.y + dy };
          const centerById = byKey.get(makeChunkKey(tc.x, tc.y, Z))!;
          const nb: NeighborhoodFragments[] = [];
          for (let ny = -2; ny <= 2; ny++) {
            for (let nx = -2; nx <= 2; nx++) {
              const nk = makeChunkKey(tc.x + nx, tc.y + ny, Z);
              const map = byKey.get(nk);
              if (map) nb.push({ tile: coords.get(nk)!, byId: map });
            }
          }
          const owned = computeOwnedBuildings(tc, centerById, nb);
          owners.push({ tile: tc, ids: owned.map((b) => b.id), buildings: owned });
        }
      }

      // 1) Cero duplicados entre los 25 chunks vecinos
      const seenGlobal = new Map<number, string>();
      for (const o of owners) {
        for (const id of o.ids) {
          expect(seenGlobal.has(id)).toBe(false);
          seenGlobal.set(id, makeChunkKey(o.tile.x, o.tile.y, Z));
        }
      }

      // 2) Todo ID presente en 3x3 interior está cubierto exactamente una vez por uno de los 25 chunks
      let innerIdsCount = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const k = makeChunkKey(center.x + dx, center.y + dy, Z);
          for (const id of byKey.get(k)!.keys()) {
            innerIdsCount++;
            expect(seenGlobal.has(id)).toBe(true);
          }
        }
      }
      expect(innerIdsCount).toBeGreaterThan(500);

      // 3) Fusión real de costuras: edificios en >1 tesela con fragmentos sustanciales conservan suma de áreas sin solape
      const fragCounts = new Map<number, Array<{ tileX: number; tileY: number; area: number }>>();
      for (const [key, map] of byKey) {
        const tc = coords.get(key)!;
        for (const [id, f] of map) {
          let arr = fragCounts.get(id);
          if (!arr) { arr = []; fragCounts.set(id, arr); }
          arr.push({ tileX: tc.x, tileY: tc.y, area: f.area });
        }
      }
      const seamIds = [...fragCounts.entries()].filter(([, arr]) => arr.length >= 2).map(([id]) => id);
      expect(seamIds.length).toBeGreaterThan(30);

      let checkedSeams = 0;
      for (const o of owners) {
        for (const b of o.buildings) {
          if (!fragCounts.get(b.id) || fragCounts.get(b.id)!.length < 2) continue;
          // El área del dueño nunca es menor que su fragmento local más grande ni que cualquier fragmento individual
          const maxSingle = Math.max(...fragCounts.get(b.id)!.map((f) => f.area));
          expect(b.area).toBeGreaterThanOrEqual(maxSingle - 0.01);
          if (b.polygons.length >= 2) {
            const sumAreas = b.polygons.reduce((acc, pol) => {
              let a = shoelaceArea(pol[0]);
              for (let i = 1; i < pol.length; i++) a -= shoelaceArea(pol[i]);
              return acc + a;
            }, 0);
            expect(b.area).toBeCloseTo(sumAreas, 3);
            checkedSeams++;
          }
        }
      }
      expect(checkedSeams).toBeGreaterThan(20);
    } finally {
      close();
    }
  });
});

describe('presupuesto LRU, cap de triángulos, LOD y prioridad', () => {
  it('prioriza chunks más cercanos al centro de cámara y usa LOD near/far por distancia', () => {
    const tiles = selectCameraTiles(ORIGIN, [-98.745, 20.12, -98.72, 20.135], CITY_MAX_CHUNKS, Z);
    expect(tiles.length).toBe(CITY_MAX_CHUNKS);
    for (let i = 1; i < tiles.length; i++) expect(tiles[i].distM).toBeGreaterThanOrEqual(tiles[i - 1].distM);
    expect(tiles[0].distM).toBe(0); // tesela que contiene al centro

    const p = new ChunkStreamPlanner({ targetCount: 12, maxConcurrentLoads: 4, nearRadiusM: 500 });
    const starts = p.setViewport(tiles, true, 1);
    expect(starts.length).toBe(4); // limitado por concurrencia máxima de loads
    expect(starts[0].key).toBe(tiles[0].key);
    expect(lodForDistance(100, 500)).toBe('near');
    expect(lodForDistance(900, 500)).toBe('far');

    const key = makeChunkKey(16_000 % 65536, 100, Z);
    void key;
    expect(parseChunkKey(makeChunkKey(123, 456, Z))).toEqual({ z: Z, x: 123, y: 456 });
    expect(parseChunkKey('bad')).toBeNull();
  });

  it('cubre el edificio plano solo tras dibujar su malla y lo devuelve al salir de la vista, sin tirar la malla', () => {
    const tiles = makeCandidates(ORIGIN, 16);
    const p = new ChunkStreamPlanner({ targetCount: 12, maxAlive: 16, maxTriangles: 1_500_000, neverHideIds: new Set([81099, 5000]) });
    p.setViewport(tiles, true, 1);

    // Cargar y subir primer chunk con ID de centro 5000 y reloj 81099 mezclados (defensa neverHide)
    p.noteLoadStarted(tiles[0].key, tiles[0].x, tiles[0].y, 11, 'near', 0, 1);
    expect(p.noteLoadResult(tiles[0].key, 11, 40_000, [5000, 81099, 101, 102])).toBe(true);
    expect(p.getHiddenIds()).toEqual([]); // aún ni siquiera subido a GPU

    const adm = p.tryAdmit(tiles[0].key);
    expect(adm.ok).toBe(true);
    p.noteUploaded(tiles[0].key, 40_000, 2);
    p.noteRevealed(tiles[0].key);
    expect(p.getHiddenIds()).toEqual([]); // en escena pero todavía no renderizado: el plano sigue

    expect(p.nextToShow()).toBe(tiles[0].key);
    p.setVisible(tiles[0].key, true);
    expect(p.nextToShow()).toBeNull();
    const hidden = p.getHiddenIds();
    expect(hidden).toEqual([101, 102]); // 5000 (centro) y 81099 (reloj) jamás ocultados por CityChunks

    // Mover la cámara sin cambiar de bloques no cambia la referencia: map.ts no repite trabajo.
    p.setViewport(tiles, true, 3);
    expect(p.getHiddenIds()).toBe(hidden);

    // Zoom lejano: el plano vuelve y la malla se guarda. Antes esta lista era nueva en cada consulta y repintaba sin fin.
    p.setViewport([], false, 4);
    expect(p.nextToHide()).toBe(tiles[0].key);
    p.setVisible(tiles[0].key, false);
    expect(p.nextToHide()).toBeNull();
    expect(p.getHiddenIds()).toEqual([]);
    expect(p.getHiddenIds()).toBe(p.getHiddenIds());
    expect(p.totalTriangles).toBe(40_000);

    // Al volver está lista de inmediato, sin pedir otra carga.
    const starts = p.setViewport(tiles, true, 5);
    expect(starts.map((x) => x.key)).not.toContain(tiles[0].key);
    expect(p.nextToShow()).toBe(tiles[0].key);
    p.setVisible(tiles[0].key, true);
    expect(p.getHiddenIds()).toEqual([101, 102]);

    expect(p.evict(tiles[0].key)).toBeNull(); // no hay carga que cancelar
    expect(p.getHiddenIds()).toEqual([]);
    expect(p.totalTriangles).toBe(0);
    expect(p.aliveCount).toBe(0);
  });

  it('los bloques guardados solo se sueltan cuando los de la vista necesitan su lugar, el más viejo primero', () => {
    const tiles = makeCandidates(ORIGIN, 16);
    const p = new ChunkStreamPlanner({ targetCount: 9, maxAlive: 9, maxTriangles: 1_500_000 });
    const near = tiles.slice(0, 9);
    p.setViewport(near, true, 1);
    near.slice(0, 8).forEach((t, i) => {
      p.noteLoadStarted(t.key, t.x, t.y, i, 'far', t.distM, 10 + i);
      p.noteLoadResult(t.key, i, 1000, [i]);
      p.noteUploaded(t.key, 1000, 10 + i);
      p.noteRevealed(t.key);
    });
    // Vista nueva: 7 de los de antes y 2 nuevos. Queda un hueco libre y hace falta uno más.
    p.setViewport([...near.slice(1, 8), tiles[9], tiles[10]], true, 30);
    expect(p.parkedToDrop()).toEqual([tiles[0].key]);
    p.evict(tiles[0].key);
    expect(p.parkedToDrop()).toEqual([]);
    // Con lugar de sobra no se suelta ninguno.
    p.setViewport(near.slice(1, 4), true, 40);
    expect(p.parkedToDrop()).toEqual([]);
    expect(p.aliveCount).toBe(7);
  });

  it('cap duro de triángulos y maxAlive: desalojo LRU nunca supera presupuesto GPU', () => {
    const maxTris = 300_000;
    const p = new ChunkStreamPlanner({ targetCount: 9, maxAlive: 16, maxTriangles: maxTris });
    const tiles = makeCandidates(ORIGIN, 16);
    p.setViewport(tiles, true, 1);

    // Subir 3 chunks de 100k triángulos (300k exactos)
    for (let i = 0; i < 3; i++) {
      const t = tiles[i];
      p.noteLoadStarted(t.key, t.x, t.y, 100 + i, 'far', t.distM, 10 + i);
      p.noteLoadResult(t.key, 100 + i, 100_000, [1000 + i]);
      expect(p.tryAdmit(t.key).ok).toBe(true);
      p.noteUploaded(t.key, 100_000, 20 + i);
      p.noteRevealed(t.key);
    }
    expect(p.totalTriangles).toBe(300_000);

    // Quarto de 100k ya no cabe; intenta expulsar candidatos LRU
    const t4 = tiles[3];
    p.noteLoadStarted(t4.key, t4.x, t4.y, 104, 'far', t4.distM, 30);
    p.noteLoadResult(t4.key, 104, 100_000, [1004]);
    const blocked = p.tryAdmit(t4.key);
    expect(blocked.ok).toBe(false);
    expect(blocked.evictKeys.length).toBeGreaterThan(0);
    expect(p.totalTriangles).toBe(300_000);

    for (const vk of blocked.evictKeys) p.evict(vk);
    expect(p.tryAdmit(t4.key).ok).toBe(true);
    p.noteUploaded(t4.key, 100_000);
    expect(p.totalTriangles).toBeLessThanOrEqual(maxTris);
    expect(p.aliveCount).toBeLessThanOrEqual(16);
  });

  it('selectLruEvictions elige primero no deseados por lastUsed más antiguo y respeta protegidos', () => {
    const rec = (key: string, lastUsed: number, phase: PlannerRecord['phase'] = 'active'): PlannerRecord => ({
      key, x: 0, y: 0, lod: 'far', phase, triangles: 10_000, resultTriangles: 10_000,
      coveredIds: [], lastUsed, visible: true, requestId: null, distanceM: 100,
    });
    const list = [rec('old-non-desired', 1), rec('new-non-desired', 50), rec('desired-old', 2), rec('protected', 0), rec('loading', -10, 'loading')];
    const chosen = selectLruEvictions(list, new Set(['desired-old']), new Set(['protected']), 2, 0);
    expect(chosen).toEqual(['old-non-desired', 'new-non-desired']);

    const chosen2 = selectLruEvictions(list, new Set(['desired-old']), new Set(['protected']), 3, 0);
    expect(chosen2).toEqual(['old-non-desired', 'new-non-desired', 'desired-old']);
  });

  it('carga obsoleta o cancelada no contamina estado; desactivar (2D/Alturas) guarda lo dibujado', () => {
    const tiles = makeCandidates(ORIGIN, 12);
    const p = new ChunkStreamPlanner({ targetCount: 12 });
    p.setViewport(tiles, true, 1);
    p.noteLoadStarted(tiles[0].key, tiles[0].x, tiles[0].y, 77, 'far', 0, 1);
    // Respuesta con requestId viejo -> rechazada
    expect(p.noteLoadResult(tiles[0].key, 76, 10_000, [42])).toBe(false);
    // Cancelación de carga elimina registro
    expect(p.evict(tiles[0].key)).toBe(77); // la carga que hay que cancelar
    expect(p.aliveCount).toBe(0);

    // 2D / Alturas: enabled=false -> lo dibujado sale de escena y vuelve el plano
    p.noteLoadStarted(tiles[1].key, tiles[1].x, tiles[1].y, 78, 'far', 0, 2);
    p.noteLoadResult(tiles[1].key, 78, 10_000, [43]);
    p.tryAdmit(tiles[1].key);
    p.noteUploaded(tiles[1].key, 10_000);
    p.noteRevealed(tiles[1].key);
    p.setVisible(tiles[1].key, true);
    expect(p.getHiddenIds()).toEqual([43]);
    p.setViewport(tiles, false, 3);
    expect(p.nextToHide()).toBe(tiles[1].key);
  });

  it('cantidad objetivo 9..16 chunks y teselas geográficas coherentes', () => {
    expect(CITY_MIN_CHUNKS).toBeGreaterThanOrEqual(9);
    expect(CITY_MAX_CHUNKS).toBeLessThanOrEqual(16);
    const p = new ChunkStreamPlanner({ targetCount: 99 }); // se clampa a max 16
    expect(p.targetCount).toBe(CITY_MAX_CHUNKS);
    const pMin = new ChunkStreamPlanner({ targetCount: 2 });
    expect(pMin.targetCount).toBe(CITY_MIN_CHUNKS);

    const [w, s, e, n] = tileBoundsLngLat(14794, 29025, Z);
    expect(w).toBeLessThan(ORIGIN[0]);
    expect(e).toBeGreaterThan(ORIGIN[0]);
    expect(s).toBeLessThan(n);
    expect(n).toBeGreaterThan(ORIGIN[1]);
  });
});

describe('chunkWorker.ts de extremo a extremo (PMTiles FetchSource + transferencias)', () => {
  it('procesa init/build/cancel en worker real contra city.pmtiles local vía fetch Range mockeado', async () => {
    const raw: Uint8Array = readFileSync(new URL('../public/data/city.pmtiles', import.meta.url));
    const localUrl = 'http://local.test/data/city.pmtiles';

    const mockFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: string }).url ?? input);
      // Cada pedazo lleva su rango en la dirección; ver src/archive.ts.
      if (!url.startsWith(`${localUrl}?r=`)) return new Response('not found', { status: 404 });
      const signal = init?.signal as AbortSignal | undefined;
      if (signal?.aborted) throw new DOMException('AbortError', 'AbortError');
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const range = headers.get('range') ?? '';
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(raw.length - 1, Number(m[2])) : raw.length - 1;
      if (start >= raw.length || start > end) return new Response(null, { status: 416 });
      if (start !== 0 || end - start < 4096) {
        // Simular latencia corta de red en teselas (no cabecera) para probar cancelación real
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, 6);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('AbortError', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      const body = new Uint8Array(raw.subarray(start, end + 1));
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${raw.length}`,
          'Content-Length': String(body.byteLength),
          ETag: '"local-city-test"',
        },
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    const inbox: unknown[] = [];
    let notify: (() => void) | null = null;
    const fakeWorkerScope: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (m: unknown) => void } = {
      onmessage: null,
      postMessage: (m: unknown) => {
        inbox.push(m);
        notify?.();
      },
    };
    vi.stubGlobal('self', fakeWorkerScope);

    await import('../src/chunkWorker');
    expect(typeof fakeWorkerScope.onmessage).toBe('function');

    const waitForMessage = (predicate: (m: { type?: string; requestId?: number }) => boolean): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 15_000;
        const check = () => {
          const idx = inbox.findIndex((m) => predicate(m as { type?: string; requestId?: number }));
          if (idx >= 0) {
            const [found] = inbox.splice(idx, 1);
            resolve(found as Record<string, unknown>);
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('timeout esperando mensaje de worker'));
            return;
          }
          notify = () => { notify = null; check(); };
          setTimeout(check, 25);
        };
        check();
      });

    const centroIds = extractBuildingIds(JSON.parse(String(readFileSync(new URL('../public/data/centro.json', import.meta.url)))));
    const excluded = new Set([...centroIds, CHUNK_CLOCK_ID]);
    fakeWorkerScope.onmessage!({
      data: {
        type: 'init',
        pmtilesUrl: localUrl,
        origin: ORIGIN,
        excludedIds: [...excluded],
        wallCount: 10,
        roofCount: 5,
        wallFinishes: [],
        roofFinishes: [],
      },
    });

    const target = lngLatToTile(ORIGIN[0], ORIGIN[1], Z);
    fakeWorkerScope.onmessage!({ data: { type: 'build', requestId: 101, z: Z, x: target.x, y: target.y, lod: 'far' } });
    const far = await waitForMessage((m) => m.requestId === 101) as unknown as {
      type: string; coveredIds: number[]; triangleCount: number; props: unknown; walls: Array<{ data: { indices: Uint32Array } }>;
      roofs: Array<{ data: { indices: Uint32Array } }>; buildings: Array<{ id: number }>;
    };
    expect(far.type).toBe('chunk');
    expect(far.coveredIds.length).toBeGreaterThan(200);
    expect(far.props).toBeNull(); // LOD lejano sin props
    expect(far.triangleCount).toBeGreaterThan(10_000);
    for (const id of far.coveredIds) expect(excluded.has(id)).toBe(false);

    fakeWorkerScope.onmessage!({ data: { type: 'build', requestId: 102, z: Z, x: target.x, y: target.y, lod: 'near' } });
    const near = await waitForMessage((m) => m.requestId === 102) as unknown as { type: string; coveredIds: number[]; triangleCount: number; props: unknown };
    expect(near.type).toBe('chunk');
    expect(near.props).not.toBeNull(); // LOD cercano con props
    expect(near.coveredIds).toEqual(far.coveredIds); // mismos IDs dueños en ambos LOD
    expect(near.triangleCount).toBeGreaterThan(far.triangleCount);

    // Cancelación en vuelo: red mockeada tarda 6 ms por tesela -> cancel llega durante fetch
    fakeWorkerScope.onmessage!({ data: { type: 'build', requestId: 103, z: Z, x: target.x + 3, y: target.y + 3, lod: 'far' } });
    fakeWorkerScope.onmessage!({ data: { type: 'cancel', requestId: 103 } });
    const cancelled = await waitForMessage((m) => m.requestId === 103) as unknown as { type: string };
    expect(cancelled.type).toBe('cancelled');

    fakeWorkerScope.onmessage!({ data: { type: 'dispose' } });
  }, 20_000);
});

describe('CityChunksLayer: cola de cargas', () => {
  it('con la cámara quieta pide todos los bloques deseados, cuatro a la vez, aunque alguno falle', () => {
    const [lng, lat] = DEFAULT_CHUNK_ORIGIN;
    const map = {
      getZoom: () => 17,
      getCenter: () => ({ lng, lat }),
      getBounds: () => null,
      getTerrain: () => null,
      triggerRepaint: () => undefined,
    };
    const layer = new CityChunksLayer(map as never, null as never);
    const builds: Array<{ requestId: number; x: number; y: number }> = [];
    const internals = layer as unknown as {
      worker: { postMessage: (m: { type: string; requestId: number; x: number; y: number }) => void };
      onWorkerMessage: (m: unknown) => void;
    };
    internals.worker = { postMessage: (m) => { if (m.type === 'build') builds.push(m); } };
    layer.handleCameraChange();
    expect(builds).toHaveLength(4);
    for (let i = 0; i < builds.length; i++) {
      const { requestId, x, y } = builds[i];
      const key = makeChunkKey(x, y);
      internals.onWorkerMessage(i === 1
        ? { type: 'error', requestId, key, message: 'red' }
        : { type: 'chunk', requestId, key, triangleCount: 10, coveredIds: [], walls: [], roofs: [], props: null, buildings: [] });
      expect(builds.length - (i + 1)).toBeLessThanOrEqual(4);
    }
    expect(new Set(builds.map((b) => `${b.x}/${b.y}`)).size).toBe(9);
    expect(builds).toHaveLength(9);
  });
});
