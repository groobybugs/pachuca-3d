// Nada que se apoye en el suelo puede quedar sobre el asfalto. La revisión completa, con edificios,
// está en pipeline/check_placement.py; aquí se usa vida/, cuya geometría está simplificada a 0.85 m.
import { describe, expect, it } from 'vitest';
import { ASPHALT_WIDTH_M } from '../src/streets';
import { distancePointToPolyline, isVehicleClass, lngLatToLocalMeters, mergeVidaZones, type VidaZone, type VidaZones } from '../src/trafficMath';

// @ts-expect-error node:fs sin tipos en este proyecto; solo se usa en pruebas
const fs = (await import('node:fs')) as unknown as { readFileSync: (p: URL) => Uint8Array };
const load = (name: string): unknown =>
  JSON.parse(new TextDecoder().decode(fs.readFileSync(new URL(`../public/data/${name}`, import.meta.url))));

const index = load('vida/zonas.json') as VidaZones;
const network = mergeVidaZones(index, index.zones.map((key) => load(`vida/${key}.json`) as VidaZone));
const TOLERANCE_M = 1.1;
const streets = network.roads
  .filter((r) => isVehicleClass(r.cls))
  .map((r) => ({
    r,
    half: (r.widthM ?? ASPHALT_WIDTH_M[r.cls] ?? 6) / 2,
    minX: Math.min(...r.xs), maxX: Math.max(...r.xs), minY: Math.min(...r.ys), maxY: Math.max(...r.ys),
  }));

function onAsphalt(lng: number, lat: number): boolean {
  const [x, y] = lngLatToLocalMeters(lng, lat, network.origin);
  return streets.some(
    ({ r, half, minX, maxX, minY, maxY }) =>
      x > minX - half && x < maxX + half && y > minY - half && y < maxY + half &&
      distancePointToPolyline(x, y, r.xs, r.ys) < half - TOLERANCE_M,
  );
}

type Row = [string, number, number, ...unknown[]];

describe('colocación · nada sobre el asfalto', () => {
  it.each([
    ['mobiliario', load('mobiliario.json') as Row[]],
    ['porterías y canastas', (load('canchas.json') as { props: Row[] }).props],
    ['partidos', (load('partidos.json') as Row[]).filter((r) => !r.includes('stadium'))],
    ['árboles', (load('arboles.json') as Array<[number, number, ...unknown[]]>).map((t): Row => ['tree', t[0], t[1]])],
  ])('%s', (_name, rows) => {
    expect(rows.length).toBeGreaterThan(150);
    expect(rows.filter((r) => onAsphalt(r[1], r[2]))).toEqual([]);
  });
});
