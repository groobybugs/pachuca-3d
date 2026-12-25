import maplibregl from 'maplibre-gl';
import type { CustomLayerInterface } from 'maplibre-gl';
import { installFarFacades } from './farFacades';
import { installGround } from './ground';
import { installAirport } from './airportGround';
import { installCourts, CourtProps3DLayer } from './courts';
import { Furniture3DLayer } from './furniture';
import { ParkProps3DLayer } from './parkProps';
import { Traffic3DLayer } from './traffic';
import { Matches3DLayer } from './matches';
import { Flights3DLayer } from './flights';
import { installPlaces } from './places';

type Extra3DLayer = CustomLayerInterface & { setMode3D(enabled: boolean): void };
const layers: Extra3DLayer[] = [];

async function safely(name: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.warn(`Capa ${name} no disponible`, err);
  }
}

/** Instala las capas de detalle en orden; una falla no afecta a las demás. */
export async function installExtras(map: maplibregl.Map, is3d: () => boolean): Promise<void> {
  await safely('farFacades', () => installFarFacades(map));
  await safely('ground', () => installGround(map));
  await safely('airport', () => installAirport(map));
  await safely('courts', () => installCourts(map));
  await safely('places', () => installPlaces(map));
  const add = (name: string, create: () => Extra3DLayer): void => {
    void safely(name, () => {
      const layer = create();
      layer.setMode3D(is3d());
      map.addLayer(layer);
      layers.push(layer);
    });
  };
  add('courts', () => new CourtProps3DLayer(map, maplibregl.MercatorCoordinate));
  add('furniture', () => new Furniture3DLayer(map, maplibregl.MercatorCoordinate));
  add('parkProps', () => new ParkProps3DLayer(map, maplibregl.MercatorCoordinate));
  add('traffic', () => new Traffic3DLayer(map, maplibregl.MercatorCoordinate));
  add('matches', () => new Matches3DLayer(map, maplibregl.MercatorCoordinate));
  add('flights', () => new Flights3DLayer(map));
}

export function setExtrasMode3D(enabled: boolean): void {
  for (const layer of layers) layer.setMode3D(enabled);
}
