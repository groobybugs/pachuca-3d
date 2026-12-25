import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { lngLatToLocalMeters } from '../src/districtGeometry';
import {
  SHADOW_ALPHA_CENTER,
  TREE_TRIANGLE_MAX,
  TREE_TRIANGLE_MIN,
  TREE_GRID_CELL_M,
  TREE_LOD_TRIANGLE_MAX,
  TREE_LOD_TRIANGLE_MIN,
  TREE_MAX_VISIBLE,
  TREE_NEAR_LOD,
  TREE_ORIGIN_REBASE_M,
  TREE_SELECTION_RADIUS_M,
  TREE_VARIANTS,
  TREE_VARIANT_COUNT,
  VEGETATION_ORIGIN,
  buildShadowGeometry,
  buildTreeLodGeometry,
  buildTreeVariantGeometry,
  createTreeInstanceMatrix,
  packTreeGridCell,
  parseCityTrees,
  parseTreeFeatures,
  shouldRebaseLocalOrigin,
  shouldRebaseLocalOriginTo,
  treeGridKeyFromMeters,
  treeHeightMeters,
  treeRotation,
  treeScale,
  treeTint,
  treeVariantIndex,
  unpackTreeGridCell,
  writeLocalMeters,
} from '../src/treeGeometry';
import {
  ELEVATION_EPSILON,
  VEGETATION_LAYER_ID,
  VEGETATION_MIN_ZOOM,
  elevationChanged,
  shouldRenderVegetation,
  vegetationActiveFromMap,
} from '../src/vegetation';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fsMod = (await import('node:fs')) as { readFileSync: (p: string | URL) => Uint8Array };

interface RawFeature {
  properties: { kind: string; crown_m?: number; tone?: number };
  geometry: { type: string; coordinates: unknown };
}

const rawPlaza = JSON.parse(
  new TextDecoder().decode(
    fsMod.readFileSync(new URL('../public/data/plaza.geojson', import.meta.url)),
  ),
) as { features: RawFeature[] };
const rawTrees = rawPlaza.features.filter((f) => f.properties.kind === 'tree');
const trees = parseTreeFeatures(rawPlaza);

describe('vegetación 3D · datos reales OSM', () => {
  it('usa exactamente los 127 puntos kind=tree de plaza.geojson, sin inventar', () => {
    expect(trees.length).toBe(127);
    expect(trees.length).toBe(rawTrees.length);
    const unique = new Set(trees.map((t) => `${t.lng},${t.lat}`));
    expect(unique.size).toBe(trees.length);
    for (let i = 0; i < trees.length; i++) {
      const coords = rawTrees[i].geometry.coordinates as [number, number];
      expect(trees[i].lng).toBe(coords[0]);
      expect(trees[i].lat).toBe(coords[1]);
      expect(trees[i].crownM).toBe(rawTrees[i].properties.crown_m);
      expect(trees[i].tone).toBe(rawTrees[i].properties.tone);
    }
  });

  it('ignora features que no son kind=tree o sin coordenadas válidas', () => {
    const parsed = parseTreeFeatures({
      features: [
        {
          properties: { kind: 'plaza' },
          geometry: { type: 'Point', coordinates: [-98.73, 20.12] },
        },
        {
          properties: { kind: 'tree', crown_m: 10, tone: 0 },
          geometry: { type: 'Point', coordinates: ['x', 20] },
        },
        {
          properties: { kind: 'tree', crown_m: 10, tone: 1 },
          geometry: { type: 'Point', coordinates: [-98.731, 20.127] },
        },
      ],
    });
    expect(parsed.length).toBe(1);
    expect(parsed[0].lng).toBe(-98.731);
  });
});

describe('vegetación 3D · geometría procedural', () => {
  it('genera 4 variantes de especie con 250-900 triángulos cada una', () => {
    expect(TREE_VARIANT_COUNT).toBe(4);
    expect(new Set(TREE_VARIANTS.map((v) => v.name)).size).toBe(4);
    for (const spec of TREE_VARIANTS) {
      expect(spec.lobeCount).toBeGreaterThanOrEqual(5);
      expect(spec.lobeCount).toBeLessThanOrEqual(7);
      expect(spec.branchCount).toBeGreaterThanOrEqual(2);
      expect(spec.branchCount).toBeLessThanOrEqual(3);
    }

    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const geo = buildTreeVariantGeometry(v, THREE);
      expect(geo.triangles).toBeGreaterThanOrEqual(TREE_TRIANGLE_MIN);
      expect(geo.triangles).toBeLessThanOrEqual(TREE_TRIANGLE_MAX);
      expect(geo.triangles).toBeLessThanOrEqual(900);
      expect(geo.crownTriangles).toBeGreaterThan(200);
      expect(geo.trunkTriangles).toBeGreaterThan(0);

      for (const part of [geo.crown, geo.trunk]) {
        const pos = part.getAttribute('position');
        const norm = part.getAttribute('normal');
        const col = part.getAttribute('color');
        expect(pos.count).toBeGreaterThan(0);
        expect(norm.count).toBe(pos.count);
        expect(col.count).toBe(pos.count);
        expect(col.itemSize).toBe(3);
        for (let i = 0; i < norm.count; i += 17) {
          const length = Math.hypot(norm.getX(i), norm.getY(i), norm.getZ(i));
          expect(length).toBeCloseTo(1, 4);
        }
      }
    }
  });

  it('pinta gradiente de color más oscuro abajo y soleado arriba en la copa', () => {
    const geo = buildTreeVariantGeometry(0, THREE);
    const pos = geo.crown.getAttribute('position');
    const col = geo.crown.getAttribute('color');
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      minY = Math.min(minY, pos.getY(i));
      maxY = Math.max(maxY, pos.getY(i));
    }
    const lower: number[] = [];
    const upper: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const t = (pos.getY(i) - minY) / (maxY - minY);
      const lum = col.getX(i) * 0.2126 + col.getY(i) * 0.7152 + col.getZ(i) * 0.0722;
      if (t <= 0.25) lower.push(lum);
      if (t >= 0.75) upper.push(lum);
    }
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(lower.length).toBeGreaterThan(0);
    expect(upper.length).toBeGreaterThan(0);
    expect(avg(lower)).toBeLessThan(avg(upper));
  });

  it('ningún color de vértice de copa baja de luminancia relativa 0.10 lineal en LOD near y far', () => {
    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const near = buildTreeVariantGeometry(v, THREE);
      const far = buildTreeLodGeometry(v, THREE);
      const nearPos = near.crown.getAttribute('position');
      const farPos = far.geometry.getAttribute('position');
      const targets = [
        { col: near.crown.getAttribute('color'), count: nearPos.count },
        // Los primeros 36 vértices (3 lóbulos de 12) son la copa; los 12 últimos son el tronco.
        { col: far.geometry.getAttribute('color'), count: farPos.count - 12 },
      ];
      for (const { col, count } of targets) {
        for (let i = 0; i < count; i++) {
          const lum = col.getX(i) * 0.2126 + col.getY(i) * 0.7152 + col.getZ(i) * 0.0722;
          expect(lum).toBeGreaterThanOrEqual(0.10);
        }
      }
      near.crown.dispose();
      near.trunk.dispose();
      far.geometry.dispose();
    }
  });

  it('normales unitarias finitas y salida determinista en LOD near y far', () => {
    const same = (a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, b: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) => {
      expect(a.count).toBe(b.count);
      expect(a.itemSize).toBe(b.itemSize);
      for (let i = 0; i < a.count; i++) {
        for (let k = 0; k < a.itemSize; k++) expect(a.getComponent(i, k)).toBe(b.getComponent(i, k));
      }
    };
    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const near = buildTreeVariantGeometry(v, THREE);
      const again = buildTreeVariantGeometry(v, THREE);
      const far = buildTreeLodGeometry(v, THREE);
      const farAgain = buildTreeLodGeometry(v, THREE);
      expect(near.triangles).toBe(again.triangles);
      expect(far.triangles).toBe(farAgain.triangles);
      same(near.crown.getAttribute('position'), again.crown.getAttribute('position'));
      same(near.crown.getAttribute('normal'), again.crown.getAttribute('normal'));
      same(near.crown.getAttribute('color'), again.crown.getAttribute('color'));
      same(near.trunk.getAttribute('position'), again.trunk.getAttribute('position'));
      same(far.geometry.getAttribute('position'), farAgain.geometry.getAttribute('position'));
      same(far.geometry.getAttribute('color'), farAgain.geometry.getAttribute('color'));
      const parts = [near.crown, near.trunk, far.geometry];
      for (const part of parts) {
        const norm = part.getAttribute('normal');
        for (let i = 0; i < norm.count; i++) {
          const x = norm.getX(i);
          const y = norm.getY(i);
          const z = norm.getZ(i);
          expect(Number.isFinite(x)).toBe(true);
          expect(Number.isFinite(y)).toBe(true);
          expect(Number.isFinite(z)).toBe(true);
          expect(Math.hypot(x, y, z)).toBeCloseTo(1, 4);
        }
      }
      near.crown.dispose();
      near.trunk.dispose();
      again.crown.dispose();
      again.trunk.dispose();
      far.geometry.dispose();
      farAgain.geometry.dispose();
    }
  });

  it('sombra de contacto con alfa radial RGBA y borde transparente', () => {
    const shadow = buildShadowGeometry(THREE);
    const col = shadow.getAttribute('color');
    expect(col.itemSize).toBe(4);
    expect(col.getW(0)).toBeCloseTo(SHADOW_ALPHA_CENTER, 5);
    let maxRimAlpha = 0;
    let minAlpha = 1;
    for (let i = 1; i < col.count; i++) {
      minAlpha = Math.min(minAlpha, col.getW(i));
    }
    // Los últimos 20 vértices son el anillo exterior.
    for (let i = col.count - 20; i < col.count; i++) maxRimAlpha = Math.max(maxRimAlpha, col.getW(i));
    expect(maxRimAlpha).toBe(0);
    expect(minAlpha).toBe(0);
    expect(SHADOW_ALPHA_CENTER).toBeGreaterThan(0.2);
  });

  it('variación determinista de altura, rotación y tinte por árbol', () => {
    for (const tree of trees) {
      expect(treeVariantIndex(tree)).toBe(tree.tone % TREE_VARIANT_COUNT);
      expect(treeScale(tree)).toBeCloseTo(treeScale(tree), 12);
      expect(treeRotation(tree)).toBeCloseTo(treeRotation(tree), 12);
      expect(treeTint(tree)).toEqual(treeTint(tree));
      expect(treeHeightMeters(tree)).toBeCloseTo(
        treeScale(tree) * TREE_VARIANTS[treeVariantIndex(tree)].heightFactor,
        10,
      );
    }
    const variants = new Set(trees.map((tree) => treeVariantIndex(tree)));
    expect(variants.size).toBe(4);
    const first = trees[0];
    const heights = trees.map((tree) => treeHeightMeters(tree));
    expect(Math.max(...heights)).toBeGreaterThan(Math.min(...heights));
    expect(treeRotation(first)).toBeGreaterThanOrEqual(0);
    expect(treeRotation(first)).toBeLessThan(Math.PI * 2);
    const tints = trees.map((tree) => treeTint(tree));
    expect(tints.some((t) => t[0] !== tints[0][0])).toBe(true);
  });
});

describe('vegetación 3D · matrices en metros locales', () => {
  it('coloca cada árbol real en su este/norte local con Y arriba y escala por crown_m', () => {
    for (const tree of trees) {
      const [east, north] = lngLatToLocalMeters(tree.lng, tree.lat, VEGETATION_ORIGIN);
      const scale = treeScale(tree);
      const rotation = treeRotation(tree);
      const up = 37.25;
      const matrix = createTreeInstanceMatrix(east, north, up, scale, rotation, THREE);

      const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(matrix);
      expect(origin.x).toBeCloseTo(east, 6);
      expect(origin.y).toBeCloseTo(up, 6);
      expect(origin.z).toBeCloseTo(-north, 6);

      const tip = new THREE.Vector3(0, 1, 0).applyMatrix4(matrix);
      expect(tip.x).toBeCloseTo(east, 6);
      expect(tip.y).toBeCloseTo(up + scale, 6);
      expect(tip.z).toBeCloseTo(-north, 6);

      const side = new THREE.Vector3(1, 0, 0).applyMatrix4(matrix);
      expect(Math.hypot(side.x - origin.x, side.z - origin.z)).toBeCloseTo(scale, 6);
    }
  });

  it('respeta el umbral de 0.05 m al actualizar elevaciones', () => {
    expect(ELEVATION_EPSILON).toBe(0.05);
    expect(elevationChanged(0, 0.04)).toBe(false);
    expect(elevationChanged(0, 0.05)).toBe(false);
    expect(elevationChanged(0, 0.06)).toBe(true);
    expect(elevationChanged(-1.2, -1.14)).toBe(true);
  });
});

describe('vegetación 3D · visibilidad y capa', () => {
  it('expone id vegetation-3d y umbral de zoom 15.5', () => {
    expect(VEGETATION_LAYER_ID).toBe('vegetation-3d');
    expect(VEGETATION_MIN_ZOOM).toBe(15.5);
  });

  it('sigue visible en zoom cercano descentrado sin proyectar el origen', () => {
    expect(shouldRenderVegetation({ ready: true, is3d: true, zoom: 15.5 })).toBe(true);
    expect(shouldRenderVegetation({ ready: true, is3d: true, zoom: 19.2 })).toBe(true);
    expect(shouldRenderVegetation({ ready: true, is3d: true, zoom: 15.49 })).toBe(false);
    expect(shouldRenderVegetation({ ready: true, is3d: false, zoom: 19.2 })).toBe(false);
    expect(shouldRenderVegetation({ ready: false, is3d: true, zoom: 19.2 })).toBe(false);

    // Mapa simulado con centro y límites lejos del origen: la visibilidad no proyecta el origen.
    const offCentreMap = {
      getZoom: () => 18.6,
      getCenter: () => ({ lng: -98.62, lat: 20.24 }),
      getBounds: () => ({
        getWest: () => -98.63,
        getEast: () => -98.61,
        getSouth: () => 20.23,
        getNorth: () => 20.25,
      }),
    };
    expect(vegetationActiveFromMap(offCentreMap, true, true)).toBe(true);
    expect(vegetationActiveFromMap(offCentreMap, true, false)).toBe(false);
  });
});

describe('vegetación 3D · ciudad, rejilla y LOD', () => {
  it('parsea el fixture compacto [lng, lat, crown_m, source] y descarta filas inválidas', () => {
    const fixture = [
      [-98.7321, 20.1281, 5.4, 'node'],
      [-98.7335, 20.1272, 4.1, 'row'],
      [-98.7299, 20.1259, 6.8, 'wood'],
      [-98.73, 20.12, -1, 'node'],
      [-98.73, 20.12, 3, 'other'],
      [-98.73, 'x', 3, 'node'],
      [-98.73, 20.12],
    ];
    const parsed = parseCityTrees(fixture);
    expect(parsed.length).toBe(3);
    expect(parsed.map((t) => t.source)).toEqual(['node', 'row', 'wood']);
    expect(parsed[0].lng).toBe(-98.7321);
    expect(parsed[0].crownM).toBe(5.4);
    for (const tree of parsed) {
      expect(tree.tone).toBeGreaterThanOrEqual(0);
      expect(tree.tone).toBeLessThan(TREE_VARIANT_COUNT);
      expect(tree.osmId).toBeNull();
    }
    expect(parseCityTrees({ features: [] })).toEqual([]);
    expect(parseCityTrees(null)).toEqual([]);
  });

  it('rejilla de 250 m, radio de 900 m, tope de 1200 y LOD cercano de 250', () => {
    expect(TREE_GRID_CELL_M).toBe(250);
    expect(TREE_SELECTION_RADIUS_M).toBe(900);
    expect(TREE_MAX_VISIBLE).toBe(1200);
    expect(TREE_NEAR_LOD).toBe(250);
    expect(TREE_ORIGIN_REBASE_M).toBe(1000);
    const key = packTreeGridCell(-3, 7);
    expect(unpackTreeGridCell(key)).toEqual([-3, 7]);
    expect(treeGridKeyFromMeters(249.9, -0.1)).toBe(packTreeGridCell(0, -1));
  });

  it('genera versión económica de 60 a 90 triángulos por variante con colores emparejados', () => {
    for (let v = 0; v < TREE_VARIANT_COUNT; v++) {
      const lod = buildTreeLodGeometry(v, THREE);
      expect(lod.variant).toBe(v);
      expect(lod.triangles).toBeGreaterThanOrEqual(TREE_LOD_TRIANGLE_MIN);
      expect(lod.triangles).toBeLessThanOrEqual(TREE_LOD_TRIANGLE_MAX);
      const pos = lod.geometry.getAttribute('position');
      const norm = lod.geometry.getAttribute('normal');
      const col = lod.geometry.getAttribute('color');
      expect(pos.count).toBeGreaterThan(0);
      expect(norm.count).toBe(pos.count);
      expect(col.count).toBe(pos.count);
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        minY = Math.min(minY, pos.getY(i));
        maxY = Math.max(maxY, pos.getY(i));
      }
      const lower: number[] = [];
      const upper: number[] = [];
      for (let i = 0; i < pos.count; i++) {
        const t = (pos.getY(i) - minY) / (maxY - minY);
        const lum = col.getX(i) * 0.2126 + col.getY(i) * 0.7152 + col.getZ(i) * 0.0722;
        if (t <= 0.3) lower.push(lum);
        if (t >= 0.7) upper.push(lum);
      }
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      expect(lower.length).toBeGreaterThan(0);
      expect(upper.length).toBeGreaterThan(0);
      expect(avg(lower)).toBeLessThan(avg(upper));
      lod.geometry.dispose();
    }
  });

  it('proyecta metros locales y rebasa el origen flotante al superar 1 km', () => {
    const out: [number, number] = [0, 0];
    const [districtEast, districtNorth] = lngLatToLocalMeters(
      VEGETATION_ORIGIN[0] + 0.002,
      VEGETATION_ORIGIN[1] + 0.001,
      VEGETATION_ORIGIN,
    );
    writeLocalMeters(
      VEGETATION_ORIGIN[0] + 0.002,
      VEGETATION_ORIGIN[1] + 0.001,
      VEGETATION_ORIGIN,
      out,
    );
    expect(out[0]).toBeCloseTo(districtEast, 6);
    expect(out[1]).toBeCloseTo(districtNorth, 6);

    const near: [number, number] = [VEGETATION_ORIGIN[0] + 0.002, VEGETATION_ORIGIN[1]];
    const far: [number, number] = [VEGETATION_ORIGIN[0] + 0.02, VEGETATION_ORIGIN[1]];
    expect(shouldRebaseLocalOrigin(VEGETATION_ORIGIN, near)).toBe(false);
    expect(shouldRebaseLocalOrigin(VEGETATION_ORIGIN, far)).toBe(true);
    expect(
      shouldRebaseLocalOriginTo(VEGETATION_ORIGIN, far[0], far[1]),
    ).toBe(true);
    expect(
      shouldRebaseLocalOriginTo(VEGETATION_ORIGIN, near[0], near[1]),
    ).toBe(false);
  });
});
