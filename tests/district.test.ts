import { describe, expect, it, vi } from 'vitest';
import { MeshLambertMaterial } from 'three';
import {
  DISTRICT_MIN_ZOOM,
  DISTRICT_NEAR_PLAZA_METERS,
  District3DLayer,
  SharedFacadeRuntime,
  collectHiddenBuildingIds,
  composeBuildings3dFilter,
  shouldRenderDistrict,
} from '../src/district';
import {
  CLOCK_FEATURE_ID,
  buildDistrictGeometry,
  chooseRoofVariant,
  chooseWallVariant,
  classifyRoofCategory,
  cleanRing,
  isSoberWall,
  lngLatToLocalMeters,
  localMetersToLngLat,
  parseCentroData,
  pointInFootprint,
  pointInRing,
  ringArea,
  type CentroData,
  type FinishDescriptor,
  type Ring,
} from '../src/districtGeometry';
import type { BufferGeometry } from 'three';

const ORIGIN: [number, number] = [-98.7318009, 20.1275717];

function rect(e0: number, n0: number, w: number, d: number): Ring {
  return [[e0, n0], [e0 + w, n0], [e0 + w, n0 + d], [e0, n0 + d]];
}

function makeData(count = 24, withHoles = true): CentroData {
  const buildings = [];
  for (let i = 0; i < count; i++) {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const e0 = -120 + col * 34;
    const n0 = -80 + row * 36;
    const rings: number[][][] = [rect(e0, n0, 22, 24)];
    if (withHoles && i % 3 === 0) rings.push(rect(e0 + 7, n0 + 8, 8, 8));
    buildings.push({
      id: 1000 + i,
      h: 7 + (i % 5) * 2.4,
      source: i % 2 === 0 ? 'measured' : 'floors',
      rings,
    });
  }
  // Incluir intencionalmente 81099 para comprobar que siempre se excluye del distrito.
  buildings.push({ id: 81099, h: 40, source: 'measured', rings: [rect(-10, -10, 20, 20)] });
  return { origin: [...ORIGIN], buildings, plaza: rect(-30, -30, 60, 60), trees: [] };
}

function trianglesAreaY(geom: BufferGeometry, yValue: number): number {
  const pos = geom.getAttribute('position').array as Float32Array;
  const idx = geom.getIndex()!.array;
  let area = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const c = idx[i + 2] * 3;
    if (
      Math.abs(pos[a + 1] - yValue) < 1e-4 &&
      Math.abs(pos[b + 1] - yValue) < 1e-4 &&
      Math.abs(pos[c + 1] - yValue) < 1e-4
    ) {
      area += Math.abs((pos[b] - pos[a]) * (pos[c + 2] - pos[a + 2]) - (pos[c] - pos[a]) * (pos[b + 2] - pos[a + 2])) * 0.5;
    }
  }
  return area;
}

function evalFilter(expr: unknown, featureId: number): boolean {
  if (expr === null || expr === true) return true;
  const e = expr as unknown[];
  if (e[0] === 'match') {
    const labels = e[2] as number[];
    return labels.includes(featureId) ? (e[3] as boolean) : (e[4] as boolean);
  }
  throw new Error(`Operador inesperado en test: ${String(e[0])}`);
}

describe('distrito heroico · geometría y datos', () => {
  it('limpia anillos con punto final duplicado y rechaza degenerados', () => {
    const closed = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const cleaned = cleanRing(closed);
    expect(cleaned.length).toBe(4);
    expect(Math.abs(ringArea(cleaned))).toBeCloseTo(100, 6);
    expect(cleanRing([[0, 0], [1, 1]])).toEqual([]);
    expect(cleanRing([[0, 0], [0, 0], [0, 0], [0, 0]])).toEqual([]);
  });

  it('parsea centro.json y excluye siempre id 81099 (Reloj)', () => {
    const raw = {
      origin: ORIGIN,
      buildings: [
        { id: 81099, h: 42, source: 'measured', rings: [rect(0, 0, 10, 10)] },
        { id: 5, h: 11, source: 'floors', rings: [rect(0, 0, 12, 14), rect(3, 3, 4, 4)] },
        { id: 6, h: 9, source: 'estimated', rings: [] },
      ],
      plaza: rect(-20, -20, 40, 40),
      trees: [[1, 2]],
    };
    const parsed = parseCentroData(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.buildings.map((b) => b.id)).toEqual([5]);
    expect(parsed.value.buildings[0].rings.length).toBe(2);
    expect(parseCentroData({ origin: 'x' }).ok).toBe(false);
  });

  it('convierte metros locales [east,north] en Mercator a lngLat y viceversa', () => {
    const [e, n] = [145.5, -88.25];
    const lngLat = localMetersToLngLat(e, n, ORIGIN);
    expect(lngLat[0]).toBeGreaterThan(ORIGIN[0]);
    expect(lngLat[1]).toBeLessThan(ORIGIN[1]);
    const back = lngLatToLocalMeters(lngLat[0], lngLat[1], ORIGIN);
    expect(back[0]).toBeCloseTo(e, 6);
    expect(back[1]).toBeCloseTo(n, 6);
  });

  it('usa X este, Y arriba, Z sur (-north) y conserva huecos en azoteas', () => {
    const outer = rect(100, 200, 20, 20); // east 100..120, north 200..220
    const hole = rect(106, 206, 8, 8); // hueco 64 m2
    const data: CentroData = {
      origin: ORIGIN,
      buildings: [{ id: 77, h: 15, source: 'measured', rings: [outer, hole] }],
      plaza: [],
      trees: [],
    };
    const g = buildDistrictGeometry(data, 2, 2);
    expect(g.buildings.length).toBe(1);
    expect(g.coveredIds).toEqual([77]);

    const bMeta = g.buildings[0];
    // El máximo Y de azotea coincide exactamente con h = 15.
    for (const rb of g.roofs) {
      const pos = rb.geometry.getAttribute('position').array as Float32Array;
      for (let i = 0; i < pos.length; i += 3) {
        const east = pos[i];
        const y = pos[i + 1];
        const z = pos[i + 2];
        expect(y).toBeCloseTo(15, 4);
        expect(east).toBeGreaterThanOrEqual(100);
        expect(east).toBeLessThanOrEqual(120);
        // Z = -north => north 200..220 se mapea a Z -220..-200
        expect(z).toBeLessThanOrEqual(-200);
        expect(z).toBeGreaterThanOrEqual(-220);
      }
      // Los puntos interiores del hueco no forman parte de la losa: área exacta 400 - 64 = 336 m2
      expect(rb.geometry.getAttribute('normal').getY(0)).toBeCloseTo(1, 5);
    }
    const totalRoofArea = g.roofs.reduce((acc, rb) => acc + trianglesAreaY(rb.geometry, 15), 0);
    expect(totalRoofArea).toBeCloseTo(336, 2);
    expect(bMeta.centroidEast).toBeCloseTo(110, 5);
    expect(bMeta.centroidNorth).toBeCloseTo(210, 5);
  });

  it('fusiona por variante de material (<40 draw calls) y usa todas las variantes', () => {
    const base = makeData(48);
    // Mezcla de tamaños realista: parte de huellas <300 m2 para que también salga arcilla.
    base.buildings.forEach((b, i) => {
      if (b.id !== 81099 && i % 3 === 1) {
        const e0 = -110 + (i % 6) * 34;
        const n0 = -80 + Math.floor(i / 6) * 36;
        b.rings = [rect(e0, n0, 13, 15)]; // 195 m2 < 300 m2
      }
    });
    const g = buildDistrictGeometry(base, 10, 5, { wallFinishes: PEER_WALLS, roofFinishes: PEER_ROOFS });
    expect(g.walls.length).toBe(10);
    expect(g.roofs.length).toBe(5);
    const totalMeshes = g.walls.length + g.roofs.length + (g.props ? 1 : 0) + 1; // +1 props sin textura +1 sombras
    expect(totalMeshes).toBeLessThan(40); // 17 draw calls máximo con 10 muros + 5 techos
    expect(g.walls.length).toBeLessThan(g.buildings.length);
    expect(g.coveredIds).not.toContain(81099);
    expect(g.coveredIds.length).toBe(48);
  });

  it('genera UVs contractuales (muro 3.3m x 3.2m v=0 base; techo 6m), AO y copings/props', () => {
    const data = makeData(30, false);
    const g = buildDistrictGeometry(data, 3, 2);

    for (const wb of g.walls) {
      const geom = wb.geometry;
      const uv = geom.getAttribute('uv');
      const col = geom.getAttribute('color');
      const pos = geom.getAttribute('position');
      expect(uv.count).toBe(pos.count);
      let minV = Infinity;
      let maxV = -Infinity;
      let maxU = -Infinity;
      let minColor = 2;
      let whiteVerts = 0;
      for (let i = 0; i < uv.count; i++) {
        const u = uv.getX(i);
        const v = uv.getY(i);
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
        maxU = Math.max(maxU, u);
        const c = col.getX(i);
        minColor = Math.min(minColor, c);
        if (c > 0.98) whiteVerts++;
        expect(Number.isFinite(u) && Number.isFinite(v)).toBe(true);
      }
      // v base en 0 (zócalo por debajo usa v>=0.004) y varios pisos de altura repetidos
      expect(minV).toBeLessThan(0.03);
      expect(minV).toBeGreaterThanOrEqual(0);
      expect(maxV).toBeGreaterThan(2); // edificios de varios pisos con RepeatWrapping
      expect(maxU).toBeGreaterThan(1); // más de un vano de 3.3m en fachadas largas
      // AO oscuro cerca de base/faldón pero mayoría de colores casi blancos
      expect(minColor).toBeLessThan(0.6);
      expect(whiteVerts / uv.count).toBeGreaterThan(0.25);
      // Pretiles y props elevan geometría por encima de h; el máximo global supera techos bajos.
      expect(pos.getY(0)).toBeDefined();
    }

    // Comprobar UV de vano exacto en un muro sencillo conocido (sin props en el primer vértice).
    const single = buildDistrictGeometry({
      origin: ORIGIN,
      buildings: [{ id: 91001, h: 3.2, source: 'measured', rings: [rect(0, 0, 6.6, 10)] }],
      plaza: [],
      trees: [],
    }, 1, 1);
    const wUv = single.walls[0].geometry.getAttribute('uv');
    const wPos = single.walls[0].geometry.getAttribute('position');
    // Primer quad emitido corresponde al faldón de la primera arista (6.6m = 2 vanos exactos)
    expect(wUv.getX(0)).toBeCloseTo(0, 5);
    expect(wUv.getX(1)).toBeCloseTo(6.6 / 3.3, 5);
    void wPos;

    // Existen pretiles por encima de h y elementos de azotea (tinaco/claraboya/chimenea)
    let maxAboveRoof = 0;
    for (const b of single.buildings) {
      expect(b.h).toBeGreaterThan(3);
    }
    for (const wb of g.walls) {
      const p = wb.geometry.getAttribute('position');
      for (let i = 0; i < p.count; i++) {
        const y = p.getY(i);
        // Comparar contra techos locales: al menos algún elemento supera 14m (h máx 16.6)
        maxAboveRoof = Math.max(maxAboveRoof, y);
      }
    }
    expect(maxAboveRoof).toBeGreaterThan(14);

    // UV de techo: 1 repetición por 6m (rango U coherente con spanEste/6)
    const rUv = g.roofs[0].geometry.getAttribute('uv');
    const rPos = g.roofs[0].geometry.getAttribute('position');
    for (let i = 0; i < rPos.count; i++) {
      expect(rUv.getX(i)).toBeCloseTo(rPos.getX(i) / 6, 4);
    }
  });

  it('incluye sombra de contacto con alfa por vértice y mantiene todos los vértices cubiertos por spans', () => {
    const g = buildDistrictGeometry(makeData(12), 3, 2);
    const shCol = g.shadow.getAttribute('color');
    expect(shCol.itemSize).toBe(4); // RGBA para desvanecido sin shader extra
    let maxAlpha = 0;
    let minAlpha = 1;
    for (let i = 0; i < shCol.count; i++) {
      maxAlpha = Math.max(maxAlpha, shCol.getW(i));
      minAlpha = Math.min(minAlpha, shCol.getW(i));
    }
    expect(maxAlpha).toBeGreaterThan(0.2);
    expect(minAlpha).toBe(0);
    expect((g.shadow.getIndex()?.count ?? 0) / 3).toBeGreaterThan(0);

    // Partición exacta: cada vértice de cada bucket pertenece a exactamente un edificio (permite desplazar Y por DEM).
    const counts = new Map<string, number[]>();
    const mark = (key: string, len: number) => {
      if (!counts.has(key)) counts.set(key, new Array<number>(len).fill(0));
    };
    for (const w of g.walls) mark(`wall:${w.bucket}`, w.geometry.getAttribute('position').count);
    for (const r of g.roofs) mark(`roof:${r.bucket}`, r.geometry.getAttribute('position').count);
    if (g.props) mark('props:0', g.props.getAttribute('position').count);
    mark('shadow:0', g.shadow.getAttribute('position').count);

    for (const b of g.buildings) {
      expect(b.spans.length).toBeGreaterThan(0);
      for (const s of b.spans) {
        const arr = counts.get(`${s.kind}:${s.bucket}`)!;
        for (let k = s.start; k < s.start + s.count; k++) arr[k]++;
      }
    }
    for (const arr of counts.values()) {
      for (const c of arr) expect(c).toBe(1);
    }
  });

  it('pointInFootprint respeta huecos (click preciso en patios)', () => {
    const outer = rect(0, 0, 20, 20);
    const hole = rect(5, 5, 10, 10);
    expect(pointInRing(2, 2, outer)).toBe(true);
    expect(pointInFootprint(2, 2, [outer, hole])).toBe(true);
    expect(pointInFootprint(10, 10, [outer, hole])).toBe(false);
    expect(pointInFootprint(25, 10, [outer, hole])).toBe(false);
  });

  it('sin geometría en edificios devuelve coveredIds vacío', () => {
    const empty = buildDistrictGeometry({ origin: ORIGIN, buildings: [{ id: CLOCK_FEATURE_ID, h: 40, source: 'm', rings: [rect(0, 0, 10, 10)] }], plaza: [], trees: [] }, 1, 1);
    expect(empty.coveredIds).toEqual([]);
    expect(empty.buildings.length).toBe(0);
  });
});

describe('distrito heroico · culling, filtros y restauración', () => {
  const base = {
    ready: true,
    detailEnabled: true,
    is3d: true,
    zoom: 17,
    centerDistanceM: 120,
    inView: true,
  };

  it('solo muestra en 3D, z>=16, cerca de plaza y en vista', () => {
    expect(shouldRenderDistrict(base)).toBe(true);
    expect(shouldRenderDistrict({ ...base, zoom: DISTRICT_MIN_ZOOM })).toBe(true);
    expect(shouldRenderDistrict({ ...base, ready: false })).toBe(false);
    expect(shouldRenderDistrict({ ...base, detailEnabled: false })).toBe(false);
    expect(shouldRenderDistrict({ ...base, is3d: false })).toBe(false);
    expect(shouldRenderDistrict({ ...base, zoom: DISTRICT_MIN_ZOOM - 0.01 })).toBe(false);
    expect(shouldRenderDistrict({ ...base, centerDistanceM: DISTRICT_NEAR_PLAZA_METERS + 1 })).toBe(false);
    expect(shouldRenderDistrict({ ...base, inView: false })).toBe(false);
  });

  it('compone filtro de buildings-3d con Reloj sin duplicados y restaura al salir', () => {
    // Sin ocultamientos: null (vista base sin filtro).
    expect(composeBuildings3dFilter([], false)).toBeNull();

    // Solo Reloj: match con tabla hash (O(1)), misma semántica que CLOCK_BUILDING_FILTER.
    const clockOnly = composeBuildings3dFilter([], true);
    expect(clockOnly).toEqual(['match', ['id'], [81099], false, true]);
    expect(evalFilter(clockOnly, 81099)).toBe(false);
    expect(evalFilter(clockOnly, 55)).toBe(true);

    // Ocultamiento de distrito + Reloj duplicado en lista -> id único ordenado.
    const combined = composeBuildings3dFilter([55, 81099, 12, 55], true);
    expect(combined).toEqual(['match', ['id'], [12, 55, 81099], false, true]);
    expect(evalFilter(combined, 81099)).toBe(false);
    expect(evalFilter(combined, 55)).toBe(false);
    expect(evalFilter(combined, 12)).toBe(false);
    expect(evalFilter(combined, 99)).toBe(true);

    // 645 IDs no generan 645 cláusulas != sino un solo match de longitud fija.
    const many = Array.from({ length: 645 }, (_, i) => 20000 + i);
    const big = composeBuildings3dFilter(many, true) as unknown[];
    expect(big.length).toBe(5);
    expect(big[0]).toBe('match');
    expect((big[2] as number[]).length).toBe(646);
    expect(evalFilter(big, 20644)).toBe(false);
    expect(evalFilter(big, 12345)).toBe(true);

    // Al alejarse (zoom < 16 / lejos de plaza) districtHidden pasa a []: se restauran edificios.
    const restored = composeBuildings3dFilter([], true);
    expect(evalFilter(restored, 55)).toBe(true);
    expect(evalFilter(restored, 12)).toBe(true);
    expect(evalFilter(restored, 81099)).toBe(false);
    expect(composeBuildings3dFilter([], false)).toBeNull();
  });
});

const PEER_ROOFS: FinishDescriptor[] = [
  { finish: 'concrete', name: 'warm-weathered-concrete' },
  { finish: 'clay', name: 'red-clay-tiles' },
  { finish: 'zinc', name: 'corrugated-zinc' },
  { finish: 'membrane', name: 'waterproof-red' },
  { finish: 'gravel', name: 'washed-gravel-roof' },
];

const PEER_WALLS: FinishDescriptor[] = [
  { finish: 'cantera', name: 'cantera-ivory-arches' },
  { finish: 'ochre', name: 'ochre-wrought-balconies' },
  { finish: 'faded', name: 'faded-terracotta' },
  { finish: 'teal', name: 'muted-teal-trim' },
  { finish: 'cream', name: 'cream-arcade-shop' },
  { finish: 'blush', name: 'blush-residential' },
  { finish: 'blue', name: 'blue-stucco-store' },
  { finish: 'brick', name: 'brick-varied-bond' },
  { finish: 'stone', name: 'limestone-masonry' },
  { finish: 'sage', name: 'sage-cafe-awning' },
];

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

describe('mallas2 · pulido visual y filtros', () => {
  it('pretiles claros (casi blancos cálidos, AO>=0.88) muestreando zona lisa del tope de vano', () => {
    const data: CentroData = {
      origin: ORIGIN,
      buildings: [
        { id: 7001, h: 10, source: 'measured', rings: [rect(0, 0, 20, 14)] },
        { id: 7002, h: 13, source: 'floors', rings: [rect(30, 0, 16, 18)] },
      ],
      plaza: [],
      trees: [],
    };
    const g = buildDistrictGeometry(data, 2, 2);
    const spanGeoms = new Map<string, BufferGeometry>();
    for (const w of g.walls) spanGeoms.set(`wall:${w.bucket}`, w.geometry);

    let checked = 0;
    for (const b of g.buildings) {
      for (const s of b.spans) {
        if (s.kind !== 'wall') continue;
        const geom = spanGeoms.get(`wall:${s.bucket}`)!;
        const pos = geom.getAttribute('position');
        const uv = geom.getAttribute('uv');
        const col = geom.getAttribute('color');
        for (let k = s.start; k < s.start + s.count; k++) {
          if (pos.getY(k) <= b.h + 0.001) continue; // solo geometría de pretil por encima de h
          checked++;
          const r = col.getX(k);
          const gg = col.getY(k);
          const bl = col.getZ(k);
          expect(r).toBeGreaterThanOrEqual(0.88);
          expect(gg).toBeGreaterThanOrEqual(0.87);
          expect(bl).toBeGreaterThanOrEqual(0.84);
          expect(r).toBeGreaterThanOrEqual(bl); // ligeramente cálido, nunca verdoso/negro
          expect(uv.getX(k)).toBeGreaterThanOrEqual(0.094);
          expect(uv.getX(k)).toBeLessThanOrEqual(0.123);
          expect(uv.getY(k)).toBeGreaterThanOrEqual(0.839);
          expect(uv.getY(k)).toBeLessThanOrEqual(0.849);
        }
      }
    }
    expect(checked).toBeGreaterThan(80);
  });

  it('props en un solo lote sin textura, claros, estrictamente dentro de huella y fuera de huecos, junto a bordes', () => {
    const buildings = [];
    for (let i = 0; i < 40; i++) {
      const e0 = (i % 8) * 60;
      const n0 = Math.floor(i / 8) * 60;
      const rings: number[][][] = i % 2 === 0
        ? [rect(e0, n0, 24, 22), rect(e0 + 8, n0 + 7, 8, 8)] // área neta 464 m2
        : [rect(e0, n0, 40, 38)]; // área 1520 m2
      buildings.push({ id: 5000 + i * 13, h: 9 + (i % 3), source: 'measured', rings });
    }
    const g = buildDistrictGeometry({ origin: ORIGIN, buildings, plaza: [], trees: [] }, 4, 5);
    expect(g.props).not.toBeNull();
    const pPos = g.props!.getAttribute('position');
    const pCol = g.props!.getAttribute('color');
    const wallGeoms = new Map(g.walls.map((w) => [w.bucket, w.geometry]));

    let checkedPropsVerts = 0;
    let buildingsWithProps = 0;
    const edgeDistMeans: number[] = [];

    for (const b of g.buildings) {
      // En lotes de muro texturado ya no hay props: todo su vértice queda <= h + parapeto.
      for (const s of b.spans) {
        if (s.kind !== 'wall') continue;
        const wp = wallGeoms.get(s.bucket)!.getAttribute('position');
        for (let k = s.start; k < s.start + s.count; k++) {
          expect(wp.getY(k)).toBeLessThanOrEqual(b.h + 0.5);
        }
      }
      const propSpans = b.spans.filter((s) => s.kind === 'props');
      if (propSpans.length === 0) continue;
      buildingsWithProps++;
      let distSum = 0;
      let distN = 0;
      for (const s of propSpans) {
        for (let k = s.start; k < s.start + s.count; k++) {
          const east = pPos.getX(k);
          const north = -pPos.getZ(k); // Z = -north
          // Cada vértice (incluyendo volados y bases) está dentro del polígono y fuera de huecos.
          expect(pointInFootprint(east, north, b.rings)).toBe(true);
          checkedPropsVerts++;
          let minD = Infinity;
          for (let e = 0; e < b.rings[0].length; e++) {
            const a = b.rings[0][e];
            const c = b.rings[0][(e + 1) % b.rings[0].length];
            minD = Math.min(minD, distToSegment(east, north, a[0], a[1], c[0], c[1]));
          }
          distSum += minD;
          distN++;
        }
      }
      edgeDistMeans.push(distSum / Math.max(1, distN));
    }
    expect(checkedPropsVerts).toBeGreaterThan(5000);
    expect(buildingsWithProps).toBe(buildings.length); // en techos >250 m2 siempre cabe al menos un tinaco

    // Colores claros: brillo medio alto, casi sin vértices oscuros (nada de puntos negros).
    let lumSum = 0;
    let darkVerts = 0;
    for (let i = 0; i < pCol.count; i++) {
      const r = pCol.getX(i);
      const gg = pCol.getY(i);
      const bl = pCol.getZ(i);
      lumSum += (r + gg + bl) / 3;
      if (r < 0.28 && gg < 0.28 && bl < 0.28) darkVerts++;
    }
    expect(lumSum / pCol.count).toBeGreaterThan(0.45);
    expect(darkVerts / pCol.count).toBeLessThan(0.08);

    // Cercanos a esquinas/bordes (no aislados en el centro de grandes techos).
    const avgEdgeDist = edgeDistMeans.reduce((a, c) => a + c, 0) / edgeDistMeans.length;
    expect(avgEdgeDist).toBeLessThan(13);
  });

  it('techos en la misma familia que la capa lejana (id % 8): 3/4 claros, 1/8 rojos, 1/8 lámina', () => {
    const counts = { light: 0, membrane: 0, zinc: 0, clay: 0 };
    const N = 8000;
    for (let i = 0; i < N; i++) {
      const v = chooseRoofVariant({ area: 160, id: 100000 + i * 7, roofCount: 5, roofFinishes: PEER_ROOFS });
      counts[classifyRoofCategory(PEER_ROOFS[v], v)]++;
    }
    const pLight = counts.light / N;
    const pMembrane = counts.membrane / N;
    const pZinc = counts.zinc / N;
    const pClay = counts.clay / N;
    expect(pLight).toBeCloseTo(0.75, 2);
    expect(pZinc).toBeCloseTo(0.125, 2);
    expect(pMembrane + pClay).toBeCloseTo(0.125, 2);
    expect(pClay).toBeGreaterThan(0.03);

    // Arcilla nunca en huellas >= 300 m2.
    for (const area of [300, 450, 799]) {
      for (let i = 0; i < 1000; i++) {
        const v = chooseRoofVariant({ area, id: 300000 + i * 11, roofCount: 5, roofFinishes: PEER_ROOFS });
        expect(classifyRoofCategory(PEER_ROOFS[v], v)).not.toBe('clay');
      }
    }

    // Huellas > 800 m2: hormigón plano salvo las que de lejos ya se ven rojas o de lámina.
    for (let i = 0; i < 1500; i++) {
      const id = 700000 + i;
      const v = chooseRoofVariant({ area: 850 + i, id, roofCount: 5, roofFinishes: PEER_ROOFS });
      expect(PEER_ROOFS[v].finish).toBe(id % 8 === 1 ? 'membrane' : id % 8 === 5 ? 'zinc' : 'concrete');
    }

    // Funciona también con metadatos ausentes (ponderación determinista por defecto).
    const vBare = chooseRoofVariant({ area: 900, id: 42, roofCount: 5 });
    expect(vBare === 0 || vBare === 4).toBe(true);
  });

  it('muros de edificios de más de 5 pisos usan acabados sobrios/comerciales; bajos usan todas las variantes', () => {
    for (const h of [16.2, 20, 25, 32]) {
      for (let i = 0; i < 1000; i++) {
        const v = chooseWallVariant({ h, id: 90000 + i * 3, wallCount: 10, wallFinishes: PEER_WALLS });
        expect(isSoberWall(PEER_WALLS[v], v)).toBe(true);
        expect(['cream', 'blue', 'sage', 'stone', 'brick']).toContain(PEER_WALLS[v].finish);
      }
    }

    // Hasta 5 pisos y en general en bajos: se usan las 10 variantes de muro.
    const usedLow = new Set<number>();
    for (let i = 0; i < 500; i++) {
      usedLow.add(chooseWallVariant({ h: 9, id: 40000 + i, wallCount: 10, wallFinishes: PEER_WALLS }));
    }
    expect(usedLow.size).toBe(10);

    // Integrado en buildDistrictGeometry: metadatos de material no cambian conteo de lotes ni spans.
    const data: CentroData = {
      origin: ORIGIN,
      buildings: [
        { id: 88001, h: 24, source: 'measured', rings: [rect(0, 0, 20, 20)] },
        { id: 88002, h: 24, source: 'measured', rings: [rect(40, 0, 40, 30)] },
      ],
      plaza: [],
      trees: [],
    };
    const g = buildDistrictGeometry(data, 10, 5, { wallFinishes: PEER_WALLS, roofFinishes: PEER_ROOFS });
    for (const b of g.buildings) {
      expect(isSoberWall(PEER_WALLS[b.wallVariant], b.wallVariant)).toBe(true);
    }
    expect(g.buildings[1].area).toBeGreaterThan(800);
    expect(g.buildings[1].roofVariant).toBe(0);
  });
});

describe('streaming integración · filtro compartido, recursos compartidos e inView geográfico', () => {
  it('composeBuildings3dFilter acepta IDs de chunks y mantiene match hash único sin duplicados', () => {
    expect(collectHiddenBuildingIds([20, 10, 20], false, [30, 10, 81099])).toEqual([10, 20, 30]);
    const f = composeBuildings3dFilter([20, 10], true, [30, 10, 81099]) as unknown[];
    expect(f).toEqual(['match', ['id'], [10, 20, 30, 81099], false, true]);
    expect(f.length).toBe(5);
    // Al salir de chunks (array vacío) se restauran enseguida los IDs de chunks
    expect(composeBuildings3dFilter([], false, [])).toBeNull();
    const onlyDistrict = composeBuildings3dFilter([10], false, []) as unknown[];
    expect(onlyDistrict).toEqual(['match', ['id'], [10], false, true]);
  });

  it('SharedFacadeRuntime crea una sola vez createFinishes y un solo WebGLRenderer con ref-count', async () => {
    const fakeMap = { getCanvas: () => ({ width: 800, height: 600 }) };
    const rendererInstances: Array<{ disposed: boolean; dispose: () => void }> = [];
    class FakeWebGLRenderer {
      autoClear = true;
      autoClearColor = true;
      autoClearDepth = true;
      autoClearStencil = true;
      toneMapping = 0;
      toneMappingExposure = 1;
      outputColorSpace = '';
      disposed = false;
      constructor(_opts: unknown) {
        rendererInstances.push(this);
      }
      dispose = () => { this.disposed = true; };
    }
    const fakeThree = { WebGLRenderer: FakeWebGLRenderer, ACESFilmicToneMapping: 4, SRGBColorSpace: 'srgb' } as never;
    const createFinishes = vi.fn(() => {
      const w = new MeshLambertMaterial();
      const r = new MeshLambertMaterial();
      return {
        walls: [w],
        roofs: [r],
        dispose: vi.fn(() => { w.dispose(); r.dispose(); }),
      };
    });
    const disposeSpy = vi.fn();

    const a = SharedFacadeRuntime.acquire(fakeMap as never, fakeThree, createFinishes as never);
    const b = SharedFacadeRuntime.acquire(fakeMap as never, fakeThree, createFinishes as never);
    expect(a).toBe(b);

    const [fa, fb] = await Promise.all([a.getFinishes(), b.getFinishes()]);
    expect(fa).toBe(fb);
    expect(createFinishes).toHaveBeenCalledTimes(1);

    const gl = {} as WebGLRenderingContext;
    const r1 = a.ensureRenderer(gl);
    const r2 = b.ensureRenderer(gl);
    expect(r1).toBe(r2);
    expect(rendererInstances.length).toBe(1);

    // Envolver dispose del bundle para comprobar que solo se libera al final
    const origDispose = fa.dispose;
    fa.dispose = () => { disposeSpy(); origDispose(); };

    a.release();
    expect(rendererInstances[0].disposed).toBe(false);
    expect(disposeSpy).not.toHaveBeenCalled();

    b.release();
    expect(rendererInstances[0].disposed).toBe(true);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('District3DLayer mantiene inView geográfico (getBounds con pad), sin culling por punto proyectado', () => {
    const origin = ORIGIN;
    let boundsBox = {
      getWest: () => origin[0] - 0.01,
      getEast: () => origin[0] + 0.01,
      getSouth: () => origin[1] - 0.01,
      getNorth: () => origin[1] + 0.01,
    };
    const center = { lng: origin[0], lat: origin[1] };
    const stubMap = {
      on: () => undefined,
      off: () => undefined,
      getCenter: () => center,
      getZoom: () => 19.4, // zoom muy cercano: proyección de un punto suelto fallaba antes
      getBounds: () => boundsBox,
      triggerRepaint: () => undefined,
    };
    const mcStub = { fromLngLat: () => ({ x: 0, y: 0, z: 0, meterInMercatorCoordinateUnits: () => 1 }) } as never;
    const layer = new District3DLayer(stubMap as never, mcStub, {});
    const internal = layer as unknown as { ready: boolean; computeActive: () => boolean };
    internal.ready = true;

    expect(internal.computeActive()).toBe(true);

    // Centro a ~1.0 km (<1350 m) y origen fuera de bounds pero dentro de pad 0.0045 (~330 m fuera)
    center.lng = origin[0] + 0.01;
    boundsBox = {
      getWest: () => origin[0] + 0.004,
      getEast: () => origin[0] + 0.016,
      getSouth: () => origin[1] - 0.006,
      getNorth: () => origin[1] + 0.006,
    };
    // bounds.getEast() = origin + 0.016 >= origin - pad y getWest() = origin + 0.004 <= origin + pad -> inView true
    expect(internal.computeActive()).toBe(true);

    // Bounds completamente alejados del origen (> pad): inView false aunque centerDistance < 1350
    center.lng = origin[0] + 0.01;
    boundsBox = {
      getWest: () => origin[0] + 0.008,
      getEast: () => origin[0] + 0.012,
      getSouth: () => origin[1] - 0.002,
      getNorth: () => origin[1] + 0.002,
    };
    expect(internal.computeActive()).toBe(false);

    // Center fuera del radio 1350 m: inactivo aunque bounds toquen plaza
    center.lng = origin[0] + 0.03;
    boundsBox = {
      getWest: () => origin[0] - 0.01,
      getEast: () => origin[0] + 0.04,
      getSouth: () => origin[1] - 0.01,
      getNorth: () => origin[1] + 0.01,
    };
    expect(internal.computeActive()).toBe(false);
    layer.dispose();
  });
});
