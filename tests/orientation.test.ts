import { describe, expect, it } from 'vitest';
import { Matrix4, Vector3 } from 'three';
import { parseLandmarks } from '../src/data';
import { buildLandmarkLocalMatrix } from '../src/models3d';
import indexJson from '../public/landmarks/index.json';
import reportJson from '../qa/orientation-report.json';

// Measured minimum rotated rectangle of building id 81099 in public/data/city.pmtiles z16,
// in local ground ENU metres relative to landmark.center [-98.7318009, 20.1275717].
// Produced by qa/check_orientation.py (qa/orientation-report.json).
const MEASURED_MRR_CORNERS_ENU: Array<[number, number]> = [
  [3.2204, -8.3702],
  [-8.3214, -3.1489],
  [-3.1001, 8.393],
  [8.4417, 3.1717],
];

const MODEL_PLAN_HALF_M = 12.94 / 2; // published 12.94 m square plan (generator PLAN = 12.94)
const EARTH_R = 6378137.0;

function meterInMercatorCoordinateUnits(latDeg: number): number {
  return 1 / (2 * Math.PI * EARTH_R * Math.cos((latDeg * Math.PI) / 180));
}

/**
 * Transform model plan corners through the SAME pure matrix helper used by the renderer,
 * then convert local MapLibre Mercator offsets back to ground ENU metres.
 * In MapLibre Mercator, local +X is east and local +Y is south; `scale` converts ground
 * metres at landmark latitude to Mercator units isotropically.
 */
function modelPlanCornersEnu(headingDeg: number, tx = 0, ty = 0, tz = 0, scale = 1): Array<[number, number]> {
  const matrix = buildLandmarkLocalMatrix({ Matrix4, Vector3 }, tx, ty, tz, scale, headingDeg);
  const h = MODEL_PLAN_HALF_M;
  const planCorners: Array<[number, number, number]> = [
    [-h, 0, -h],
    [h, 0, -h],
    [h, 0, h],
    [-h, 0, h],
  ];
  return planCorners.map(([x, y, z]) => {
    const v = new Vector3(x, y, z).applyMatrix4(matrix);
    return [(v.x - tx) / scale, -(v.y - ty) / scale];
  });
}

function maxNearestCornerError(modelCorners: Array<[number, number]>, measured: Array<[number, number]>): number {
  return Math.max(
    ...measured.map(([mx, my]) => Math.min(...modelCorners.map(([cx, cy]) => Math.hypot(mx - cx, my - cy)))),
  );
}

describe('orientación real de landmarks (Reloj Monumental)', () => {
  it('public/landmarks/index.json trae heading_deg 24.34 para el Reloj y 0 por defecto para Cristo Rey', () => {
    const parsed = parseLandmarks(indexJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.dropped).toBe(0);
    const reloj = parsed.value.items.find((l) => l.id === 'reloj-monumental');
    const cristo = parsed.value.items.find((l) => l.id === 'cristo-rey');
    expect(reloj?.heading_deg).toBeCloseTo(24.34, 6);
    expect(cristo?.heading_deg).toBe(0); // orientación de Cristo desconocida, no inventada
  });

  it('huella medida es un cuadrado de ~12.67 m a -24.34° y 65.66° CCW desde el este', () => {
    // Verify embedded fixture agrees with generated report.
    expect(reportJson.reloj_monumental.building_feature_id).toBe(81099);
    expect(reportJson.reloj_monumental.chosen_heading_deg).toBeCloseTo(24.34, 2);
    const sides: number[] = [];
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = MEASURED_MRR_CORNERS_ENU[i];
      const [x2, y2] = MEASURED_MRR_CORNERS_ENU[(i + 1) % 4];
      const dx = x2 - x1;
      const dy = y2 - y1;
      sides.push(Math.hypot(dx, dy));
      if (i === 1 || i === 2) {
        const ccw = (Math.atan2(dy, dx) * 180) / Math.PI;
        if (i === 1) expect(ccw).toBeCloseTo(65.66, 1);
        else expect(ccw).toBeCloseTo(-24.34, 1);
      }
    }
    for (const s of sides) expect(s).toBeCloseTo(12.668, 1);
  });

  it('esquinas del plan del modelo con heading_deg caen a <0.6 m de las esquinas medidas (misma matriz del renderer)', () => {
    const parsed = parseLandmarks(indexJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const reloj = parsed.value.items.find((l) => l.id === 'reloj-monumental')!;
    const heading = reloj.heading_deg ?? 0;
    const [, lat] = reloj.center;
    // Use non-zero translation and realistic Mercator scale to exercise full T*S*Rx*Ry chain.
    const scale = meterInMercatorCoordinateUnits(lat);
    const tx = 0.23456789;
    const ty = 0.81234567;
    const tz = -0.0000123;
    const corners = modelPlanCornersEnu(heading, tx, ty, tz, scale);
    for (const [mx, my] of MEASURED_MRR_CORNERS_ENU) {
      const nearest = Math.min(...corners.map(([cx, cy]) => Math.hypot(mx - cx, my - cy)));
      expect(nearest).toBeLessThan(0.6);
    }
    expect(maxNearestCornerError(corners, MEASURED_MRR_CORNERS_ENU)).toBeLessThan(0.6);

    // Model centre stays at the vertical axis through model centre (origin offset ~0),
    // which matches footprint centroid within 0.03 m (well inside 0.6 m).
    const meanE = corners.reduce((s, c) => s + c[0], 0) / corners.length;
    const meanN = corners.reduce((s, c) => s + c[1], 0) / corners.length;
    expect(Math.hypot(meanE, meanN)).toBeLessThan(1e-6);
    expect(reportJson.reloj_monumental.orientation.mrr.centroid_offset_dist_m).toBeLessThan(0.6);

    // Heading 0 (axis-aligned north, the old bug) does not match the rotated plaza footprint.
    expect(maxNearestCornerError(modelPlanCornersEnu(0), MEASURED_MRR_CORNERS_ENU)).toBeGreaterThan(0.6);
    // Opposite sign (-heading) also fails.
    expect(maxNearestCornerError(modelPlanCornersEnu(-heading), MEASURED_MRR_CORNERS_ENU)).toBeGreaterThan(0.6);
  });

  it('el signo opuesto (-24.34) rota hacia el lado contrario y falla por margen amplio', () => {
    const good = maxNearestCornerError(modelPlanCornersEnu(24.34), MEASURED_MRR_CORNERS_ENU);
    const bad = maxNearestCornerError(modelPlanCornersEnu(-24.34), MEASURED_MRR_CORNERS_ENU);
    expect(good).toBeLessThan(0.6);
    expect(bad).toBeGreaterThan(0.6);
    expect(bad).toBeGreaterThan(5); // ~6.45 m measured error for wrong sign
  });

  it('heading_deg se valida en parseLandmarks: default 0, rango [-360, 360], finito y numérico', () => {
    const base = {
      id: 'x',
      name: 'X',
      center: [-98.73, 20.12],
      description: '',
      source: 'https://example.org/',
      model: true,
      height_m: 10,
    };
    const missing = parseLandmarks([base]);
    expect(missing.ok && missing.value.items[0].heading_deg).toBe(0);

    const valid = parseLandmarks([
      { ...base, id: 'a', heading_deg: -24.34 },
      { ...base, id: 'b', heading_deg: 0 },
      { ...base, id: 'c', heading_deg: 114.34 },
    ]);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.dropped).toBe(0);
      expect(valid.value.items.map((i) => i.heading_deg)).toEqual([-24.34, 0, 114.34]);
    }

    for (const bad of [NaN, Infinity, -Infinity, '24.34', null, 720, -720.5]) {
      const r = parseLandmarks([{ ...base, heading_deg: bad }]);
      expect(r.ok && r.value.items.length === 0 && r.value.dropped === 1).toBe(true);
    }
  });
});
