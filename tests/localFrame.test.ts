import { MercatorCoordinate } from 'maplibre-gl';
import { Matrix4, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { lngLatToLocalMeters } from '../src/districtGeometry';
import { localMeterScale, placeLocalFrame } from '../src/mapUtils';

const ORIGIN: [number, number] = [-98.7318009, 20.1275717];
const CORNERS: Array<[number, number]> = [[-98.795, 20.05], [-98.71, 20.05], [-98.795, 20.155], [-98.71, 20.155]];
const METERS = 2 * Math.PI * 6378137 * Math.cos((20.1 * Math.PI) / 180);

describe('marco local de las capas 3D', () => {
  it('coincide con MapLibre a menos de 1 cm en las cuatro esquinas de la ciudad', () => {
    const origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
    const scale = localMeterScale(ORIGIN[1]);
    for (const corner of CORNERS) {
      const [east, north] = lngLatToLocalMeters(corner[0], corner[1], ORIGIN);
      const real = MercatorCoordinate.fromLngLat(corner, 0);
      expect(Math.hypot(origin.x + east * scale - real.x, origin.y - north * scale - real.y) * METERS).toBeLessThan(0.01);
      // La escala de MapLibre es para alturas: usada en horizontal corría las colonias varios metros.
      const wrong = origin.meterInMercatorCoordinateUnits();
      expect(Math.hypot(origin.x + east * wrong - real.x, origin.y - north * wrong - real.y) * METERS).toBeGreaterThan(3);
    }
  });

  it('la altura usa la latitud del centro de la vista, igual que el relieve', () => {
    const map = { getCenter: () => ({ lng: -98.78, lat: 20.06 }) };
    const o = MercatorCoordinate.fromLngLat(ORIGIN, 0);
    const m = placeLocalFrame(map as never, new Matrix4(), new Vector3(), o.x, o.y, ORIGIN[1], 2400);
    expect(m.elements[14]).toBeCloseTo(MercatorCoordinate.fromLngLat([-98.78, 20.06], 2400).z, 12);
  });
});
