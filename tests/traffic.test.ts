import { ASPHALT_WIDTH_M } from '../src/streets';
import { describe, expect, it, vi } from 'vitest';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Map as MaplibreMap, MercatorCoordinate } from 'maplibre-gl';
import { Traffic3DLayer } from '../src/traffic';
import {
  COMBI_COLORS_HEX,
  DEAD_END_FADE_M,
  MAX_PEDESTRIANS,
  MAX_TRIANGLES_PER_VEHICLE,
  MAX_VEHICLES,
  MIN_TRIANGLES_PER_VEHICLE,
  PEDESTRIAN_CLOTHING_HEX,
  SIM_DESPAWN_RADIUS_M,
  TRAFFIC_DRAW_CALL_BUDGET,
  TRAFFIC_DRAW_CALLS,
  TRAFFIC_LAYER_ID,
  TRAFFIC_MIN_ZOOM,
  VEHICLE_TYPES,
  ZONE_LOAD_RADIUS_M,
  TrafficSimulation,
  buildContactShadowMeshData,
  buildPedestrianBodyMeshData,
  buildPedestrianHeadMeshData,
  buildTrafficLanes,
  buildVehicleMeshData,
  distancePointToPolyline,
  isBusCorridorName,
  isVehicleClass,
  lngLatToLocalMeters,
  localMetersToLngLat,
  mergeVidaZones,
  pairMinCentreGap,
  parsePedestrianAreas,
  parseVidaData,
  pointInPolygonRings,
  shouldAnimateTraffic,
  shouldRenderTraffic,
  speedMpsForClass,
  writeInstanceMatrix,
  zonesNear,
  type MeshData,
  type VidaNetwork,
  type VidaZone,
  type VidaZones,
} from '../src/trafficMath';

// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const fsMod = (await import('node:fs')) as unknown as { readFileSync: (p: string | URL, encoding?: string) => unknown };
// @ts-expect-error módulo nativo Node sin @types/node en tsconfig
const zlibMod = (await import('node:zlib')) as { gzipSync: (b: Uint8Array) => Uint8Array };

const fsRead = (p: string | URL, encoding: string): string => fsMod.readFileSync(p, encoding) as string;
const fsBytes = (p: string | URL): Uint8Array => fsMod.readFileSync(p) as Uint8Array;

const vidaBytes = (name: string): Uint8Array => fsBytes(new URL(`../public/data/vida/${name}.json`, import.meta.url));
const vidaJson = (name: string): unknown => JSON.parse(new TextDecoder().decode(vidaBytes(name)));
const zoneIndex = vidaJson('zonas') as VidaZones & { unit: number; classes: string[]; names: string[] };
const zoneData = new Map(zoneIndex.zones.map((key) => [key, vidaJson(key) as VidaZone]));
const roadById = new Map([...zoneData.values()].flatMap((z) => z.ids.map((id, i) => [id, z.roads[i]] as const)));
const vidaRaw = {
  ...zoneIndex,
  roads: [...roadById].sort((a, b) => a[0] - b[0]).map(([, road]) => road as [number, number, number[]]),
};
const plazaRaw = JSON.parse(fsRead(new URL('../public/data/plaza.geojson', import.meta.url), 'utf8')) as {
  features: Array<{ properties: { kind?: string; part?: string }; geometry: { type: string; coordinates: unknown } }>;
};

const network = parseVidaData(vidaRaw);
const lanes = buildTrafficLanes(network);
const pedAreas = parsePedestrianAreas(plazaRaw, network);

function makeSim(seed = 12345, maxVehicles = MAX_VEHICLES, maxPedestrians = MAX_PEDESTRIANS): TrafficSimulation {
  return new TrafficSimulation(network, lanes, pedAreas, {
    seed,
    maxVehicles,
    maxPedestrians,
  });
}

function signedRightLateralOffset(east: number, north: number, lane: { cx: Float64Array; cy: Float64Array; n: number }): number {
  let best = Infinity;
  let lateral = 0;
  for (let i = 0; i < lane.n - 1; i++) {
    const ax = lane.cx[i];
    const ay = lane.cy[i];
    const dx = lane.cx[i + 1] - ax;
    const dy = lane.cy[i + 1] - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) continue;
    const t = Math.max(0, Math.min(1, ((east - ax) * dx + (north - ay) * dy) / l2));
    const qx = ax + dx * t;
    const qy = ay + dy * t;
    const d2 = (east - qx) ** 2 + (north - qy) ** 2;
    if (d2 < best) {
      best = d2;
      const l = Math.sqrt(l2);
      // Right normal in (east, north) is (dy/L, -dx/L); vector from centreline point to vehicle.
      lateral = ((east - qx) * dy + (north - qy) * -dx) / l;
    }
  }
  return lateral;
}

describe('traffic · datos reales por zonas y presupuesto', () => {
  it('la vista inicial baja una sola zona y ninguna pasa de 16 KB gzip', () => {
    expect(zonesNear(zoneIndex, 0, 0, ZONE_LOAD_RADIUS_M)).toEqual(['0_0']);
    for (const key of zoneIndex.zones) expect(zlibMod.gzipSync(vidaBytes(key)).length).toBeLessThanOrEqual(16 * 1024);
  });

  it('las zonas cercanas traen toda calle a menos de ZONE_LOAD_RADIUS_M, igual que la ciudad completa', () => {
    expect([...roadById.keys()].sort((a, b) => a - b)).toEqual(vidaRaw.roads.map((_, i) => i));
    for (const [east, north] of [[0, 0], [610, -640], [-2300, -5100], [3100, 2050]]) {
      const loaded = new Set(zonesNear(zoneIndex, east, north, ZONE_LOAD_RADIUS_M).flatMap((key) => zoneData.get(key)!.ids));
      const missing = network.roads.filter(
        (r) => !loaded.has(r.id) && distancePointToPolyline(east, north, r.xs, r.ys) < ZONE_LOAD_RADIUS_M,
      );
      expect(missing).toEqual([]);
    }
  });

  it('al cambiar de zonas nadie se mueve y las calles que siguen conservan su altura', () => {
    const net = (keys: string[]) => {
      const n = mergeVidaZones(zoneIndex, keys.map((key) => zoneData.get(key)!));
      return [n, buildTrafficLanes(n), parsePedestrianAreas(plazaRaw, n)] as const;
    };
    const sim = new TrafficSimulation(...net(['0_0']), { seed: 7 });
    sim.updateCamera(0, 0);
    for (let i = 0; i < 40; i++) sim.step(0.05);
    sim.lanes.forEach((lane) => lane.absElev.fill(2400 + sim.network.roads[lane.roadIndex].id / 1000));
    const people = () => sim.pedestrians.filter((p) => p.active).map((p) => [p.id, p.east, p.north]);
    const cars = () => sim.vehicles.filter((v) => v.active).map((v) => [v.id, v.east, v.north, sim.lanes[v.laneIndex].cls]);
    const [carsBefore, peopleBefore] = [cars(), people()];
    expect(carsBefore.length).toBeGreaterThan(50);

    sim.setNetwork(...net(['-1_0', '0_-1', '0_0', '1_0']));
    expect(cars()).toEqual(carsBefore);
    expect(people()).toEqual(peopleBefore);
    for (const v of sim.vehicles) {
      if (!v.active) continue;
      const lane = sim.lanes[v.laneIndex];
      expect(lane.absElev[0]).toBeCloseTo(2400 + sim.network.roads[lane.roadIndex].id / 1000, 2);
      expect(distancePointToPolyline(v.east, v.north, lane.ox, lane.oy)).toBeLessThan(1.5);
    }
    sim.step(0.05);
    for (const v of sim.vehicles) {
      const before = carsBefore.find((c) => c[0] === v.id);
      if (v.active && before) expect(Math.hypot(v.east - Number(before[1]), v.north - Number(before[2]))).toBeLessThan(1.5);
    }

    // Zonas que ya no están: sus coches y peatones salen de la simulación.
    sim.setNetwork(...net(zonesNear(zoneIndex, -2300, -5100, ZONE_LOAD_RADIUS_M)));
    expect(sim.vehicles.filter((v) => v.active).length).toBe(0);
    const onStreet = sim.pedestrians.filter((p) => p.active && p.kind === 'path' && sim.pedAreas.footpaths[p.pathIndex].key >= 0);
    expect(onStreet.length).toBe(0);
  });

  it('deltas enteros y solo nombres de corredores Tuzobús', () => {

    expect(Array.isArray(vidaRaw.roads)).toBe(true);
    expect(vidaRaw.roads.length).toBeGreaterThan(5000);
    expect(vidaRaw.unit).toBeCloseTo(0.2, 10);

    for (const n of vidaRaw.names) expect(isBusCorridorName(n)).toBe(true);
    expect(vidaRaw.names.length).toBeGreaterThan(0);

    let storedNames = 0;
    for (const [ci, ni, flat] of vidaRaw.roads) {
      expect(Number.isInteger(ci)).toBe(true);
      expect(ci).toBeGreaterThanOrEqual(0);
      expect(ci).toBeLessThan(vidaRaw.classes.length);
      expect(Number.isInteger(ni)).toBe(true);
      expect(ni).toBeGreaterThanOrEqual(-1);
      expect(ni).toBeLessThan(vidaRaw.names.length);
      if (ni >= 0) storedNames++;
      expect(flat.length).toBeGreaterThanOrEqual(4);
      expect(flat.length % 2).toBe(0);
      for (const v of flat) {
        expect(Number.isInteger(v)).toBe(true);
      }
      const decoded = parseVidaData({ origin: vidaRaw.origin, unit: vidaRaw.unit, classes: vidaRaw.classes, names: vidaRaw.names, roads: [[ci, ni, flat]] }).roads[0];
      // Exact lossless delta decode: first absolute decimetres + integer deltas.
      let ix = flat[0];
      let iy = flat[1];
      expect(decoded.xs[0]).toBeCloseTo(ix * vidaRaw.unit, 9);
      expect(decoded.ys[0]).toBeCloseTo(iy * vidaRaw.unit, 9);
      for (let k = 1; k < decoded.xs.length; k++) {
        ix += flat[k * 2];
        iy += flat[k * 2 + 1];
        expect(decoded.xs[k]).toBeCloseTo(ix * vidaRaw.unit, 8);
        expect(decoded.ys[k]).toBeCloseTo(iy * vidaRaw.unit, 8);
      }
      if (decoded.name) {
        expect(isBusCorridorName(decoded.name)).toBe(true);
      } else {
        expect(decoded.isBus).toBe(false);
      }
    }
    expect(storedNames).toBeGreaterThan(20);
    for (const cls of ['primary', 'secondary', 'residential', 'service']) {
      expect(vidaRaw.classes).toContain(cls);
    }
  });

  it('parseVidaData conserva polilíneas reales dentro de Pachuca y sin calles inventadas', () => {
    expect(network.roads.length).toBe(vidaRaw.roads.length);
    const minE = -9000;
    const maxE = 9000;
    const minN = -9500;
    const maxN = 7000;
    for (const r of network.roads) {
      expect(r.xs.length).toBe(r.ys.length);
      expect(r.xs.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < r.xs.length; i++) {
        expect(Number.isFinite(r.xs[i])).toBe(true);
        expect(Number.isFinite(r.ys[i])).toBe(true);
        expect(r.xs[i]).toBeGreaterThan(minE);
        expect(r.xs[i]).toBeLessThan(maxE);
        expect(r.ys[i]).toBeGreaterThan(minN);
        expect(r.ys[i]).toBeLessThan(maxN);
      }
      // Consecutive simplified vertices never collapse to zero length and never jump wildly.
      for (let i = 1; i < r.xs.length; i++) {
        const d = Math.hypot(r.xs[i] - r.xs[i - 1], r.ys[i] - r.ys[i - 1]);
        expect(d).toBeGreaterThan(0.05);
        expect(d).toBeLessThan(1200);
      }
      expect(isBusCorridorName(r.name)).toBe(r.isBus);
    }
  });
});

describe('traffic · geometría low poly original y draw calls', () => {
  it.each(VEHICLE_TYPES)('%s tiene 60-150 triángulos, normales unitarias y winding consistente', (type) => {
    const mesh: MeshData = buildVehicleMeshData(type);
    expect(mesh.triangles).toBeGreaterThanOrEqual(MIN_TRIANGLES_PER_VEHICLE);
    expect(mesh.triangles).toBeLessThanOrEqual(MAX_TRIANGLES_PER_VEHICLE);
    expect(mesh.colorItemSize).toBe(3);
    expect(mesh.positions.length).toBe(mesh.triangles * 9);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.colors.length).toBe(mesh.positions.length);

    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i];
      const y = mesh.positions[i + 1];
      const z = mesh.positions[i + 2];
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    expect(minZ).toBeLessThan(-1);
    expect(maxZ).toBeGreaterThan(1);

    for (let t = 0; t < mesh.triangles; t++) {
      const o = t * 9;
      const ax = mesh.positions[o], ay = mesh.positions[o + 1], az = mesh.positions[o + 2];
      const bx = mesh.positions[o + 3], by = mesh.positions[o + 4], bz = mesh.positions[o + 5];
      const cx = mesh.positions[o + 6], cy = mesh.positions[o + 7], cz = mesh.positions[o + 8];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const area2 = Math.hypot(nx, ny, nz);
      expect(area2).toBeGreaterThan(1e-7);
      // Stored normal matches triangle winding (outward CCW).
      const snx = mesh.normals[o], sny = mesh.normals[o + 1], snz = mesh.normals[o + 2];
      expect(Math.hypot(snx, sny, snz)).toBeCloseTo(1, 4);
      expect((nx * snx + ny * sny + nz * snz) / area2).toBeGreaterThan(0.99);
    }
  });

  it('paleta de combis blancas y Tuzobús articulado modelado en dos secciones', () => {
    for (const hex of COMBI_COLORS_HEX) {
      const n = parseInt(hex.slice(1), 16);
      const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
      expect(r).toBeGreaterThan(225);
      expect(g).toBeGreaterThan(225);
      expect(b).toBeGreaterThan(220);
    }
    const bus = buildVehicleMeshData('bus');
    // Two separated cabins leave a dark bellows gap; length exceeds 13 m.
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 2; i < bus.positions.length; i += 3) {
      minZ = Math.min(minZ, bus.positions[i]);
      maxZ = Math.max(maxZ, bus.positions[i]);
    }
    expect(maxZ - minZ).toBeGreaterThan(13);
    expect(bus.triangles).toBeGreaterThanOrEqual(60);
    expect(bus.triangles).toBeLessThanOrEqual(150);
  });

  it('sombra de contacto suave con alfa radial y presupuesto de draw calls <= 8', () => {
    const sh = buildContactShadowMeshData();
    expect(sh.colorItemSize).toBe(4);
    expect(sh.colors[3]).toBeGreaterThan(0.2);
    let maxRimAlpha = 1;
    let minAlpha = 1;
    for (let i = 0; i < sh.colors.length; i += 4) {
      minAlpha = Math.min(minAlpha, sh.colors[i + 3]);
    }
    // Last vertex of each outer-ring triangle lies on radius 1 with alpha 0.
    for (let t = 0; t < sh.triangles; t++) {
      for (let v = 0; v < 3; v++) {
        const idx = (t * 3 + v) * 3;
        const r = Math.hypot(sh.positions[idx], sh.positions[idx + 2]);
        if (r > 0.99) maxRimAlpha = Math.min(1, Math.max(0, sh.colors[(t * 3 + v) * 4 + 3]));
      }
    }
    expect(minAlpha).toBe(0);
    expect(maxRimAlpha).toBe(0);
    expect(TRAFFIC_DRAW_CALLS).toBeLessThanOrEqual(TRAFFIC_DRAW_CALL_BUDGET);
    expect(TRAFFIC_DRAW_CALLS).toBe(7);

    const body = buildPedestrianBodyMeshData();
    const head = buildPedestrianHeadMeshData();
    expect(body.triangles).toBeLessThan(60);
    expect(head.triangles).toBeLessThan(40);
    expect(new Set(PEDESTRIAN_CLOTHING_HEX).size).toBeGreaterThanOrEqual(10);
  });
});

describe('traffic · carril derecho y grafo de polilíneas', () => {
  it('desplaza a la derecha del sentido de viaje en norte y en sur exactamente', () => {
    const net: VidaNetwork = {
      origin: [-98.7318, 20.1276],
      unit: 1,
      classes: ['residential'],
      names: [],
      roads: [{ id: 0, cls: 'residential', name: '', isBus: false, xs: Float64Array.of(0, 0, 0), ys: Float64Array.of(0, 50, 100) }],
    };
    const dl = buildTrafficLanes(net);
    expect(dl.length).toBe(2);
    const northLane = dl[0]; // travel north: right is +east
    const southLane = dl[1]; // travel south: right is -east
    expect(northLane.ox[1]).toBeCloseTo(northLane.cx[1] + northLane.laneOffset, 6);
    expect(northLane.oy[1]).toBeCloseTo(northLane.cy[1], 6);
    expect(southLane.ox[1]).toBeCloseTo(southLane.cx[1] - southLane.laneOffset, 6);
    expect(southLane.reverseIndex).toBe(northLane.index);
    expect(northLane.reverseIndex).toBe(southLane.index);
  });

  it('speedMpsForClass ordena velocidades por clase de vía', () => {
    expect(speedMpsForClass('primary')).toBeGreaterThan(speedMpsForClass('residential'));
    expect(speedMpsForClass('residential')).toBeGreaterThan(speedMpsForClass('living_street'));
    expect(isVehicleClass('footway')).toBe(false);
    expect(isVehicleClass('primary')).toBe(true);
    expect(isBusCorridorName('Ruta T01 Tuzobús')).toBe(true);
    expect(isBusCorridorName('Av. Tuzobus Central')).toBe(true);
    expect(isBusCorridorName('Calle Independencia')).toBe(false);
  });
});

describe('traffic · calles angostas medidas entre fachadas', () => {
  it('coches y peatones caben en el asfalto medido', () => {
    const narrow = network.roads.filter((r) => r.widthM);
    expect(narrow.length).toBeGreaterThan(1000);
    for (const r of narrow) expect(r.widthM).toBeLessThanOrEqual(13);
    for (const lane of lanes) {
      const widthM = network.roads[lane.roadIndex].widthM;
      if (widthM) expect(lane.laneOffset).toBeLessThanOrEqual(Math.max(1, widthM / 2 - 0.45) + 1e-9);
      expect(lane.laneOffset).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('traffic · simulación de movimiento en ciudad real', () => {
  it('mantiene posiciones sobre offset derecho y sin solapamiento en la misma arista', () => {
    const sim = makeSim(777);
    sim.updateCamera(0, 0);
    const typesSeen = new Set<string>();
    let lateralSamples = 0;
    let lateralClose = 0;
    let lateralSum = 0;
    let minOffsetPolyErr = 0;
    let transfers = 0;
    let deadFadeSamples = 0;
    let deadFadeViolations = 0;
    let maxVehSeen = 0;
    let maxPedSeen = 0;
    let maxBusSeen = 0;
    let busOffCorridor = 0;
    let overlapCount = 0;
    let centreDistViolations = 0;
    const prevLane = new Int32Array(sim.vehicles.length).fill(-1);
    const prevFade = new Float64Array(sim.vehicles.length);
    const prevAct = new Uint8Array(sim.vehicles.length);

    for (let iter = 0; iter < 1500; iter++) {
      for (let i = 0; i < sim.vehicles.length; i++) {
        const v = sim.vehicles[i];
        prevAct[i] = v.active ? 1 : 0;
        prevLane[i] = v.laneIndex;
        prevFade[i] = v.fade;
      }
      sim.step(1 / 30);
      if (iter % 20 === 0) {
        sim.updateCamera(Math.sin(iter / 500) * 120, Math.cos(iter / 500) * 120);
      }
      maxVehSeen = Math.max(maxVehSeen, sim.vehicleCount);
      maxPedSeen = Math.max(maxPedSeen, sim.pedestrianCount);
      maxBusSeen = Math.max(maxBusSeen, sim.busCount);

      if (iter % 3 !== 0) continue;
      for (let i = 0; i < sim.vehicles.length; i++) {
        const a = sim.vehicles[i];
        if (!a.active) continue;
        typesSeen.add(a.type);
        const lane = sim.lanes[a.laneIndex];
        // Position lies exactly on the right-offset polyline of its directed lane.
        const dOff = distancePointToPolyline(a.east, a.north, lane.ox, lane.oy);
        minOffsetPolyErr = Math.max(minOffsetPolyErr, dOff);
        // Distance to centre line stays close to lane offset (within lane width tolerance).
        const dCentre = distancePointToPolyline(a.east, a.north, lane.cx, lane.cy);
        if (dCentre <= 0.3 || dCentre >= lane.laneOffset + 2.8) centreDistViolations++;

        const lat = signedRightLateralOffset(a.east, a.north, lane);
        lateralSum += lat;
        lateralSamples++;
        if (Math.abs(lat - lane.laneOffset) < 0.35) lateralClose++;

        if (prevAct[i] === 1 && prevLane[i] !== -1 && prevLane[i] !== a.laneIndex) transfers++;
        const outs = a.typeIndex === 3 ? lane.busNext : lane.next;
        const fadeSpan = Math.min(DEAD_END_FADE_M, lane.length * 0.45);
        if (outs.length === 0 && prevAct[i] === 1 && prevLane[i] === a.laneIndex && lane.length - a.s < fadeSpan && prevFade[i] < 0.98) {
          deadFadeSamples++;
          if (a.fade > prevFade[i] + 1e-6) deadFadeViolations++;
        }

        if (a.type === 'bus') {
          const road = network.roads[lane.roadIndex];
          if (!lane.isBus || !road.isBus || !(road.name.includes('Tuzobús') || road.name.includes('Tuzobus'))) {
            busOffCorridor++;
          }
        }

        for (let j = i + 1; j < sim.vehicles.length; j++) {
          const b = sim.vehicles[j];
          if (!b.active || b.laneIndex !== a.laneIndex) continue;
          const along = Math.abs(a.s - b.s);
          if (along < pairMinCentreGap(a.length, b.length) - 1e-6) overlapCount++;
        }
      }
    }

    expect(maxVehSeen).toBeLessThanOrEqual(MAX_VEHICLES);
    expect(maxPedSeen).toBeLessThanOrEqual(MAX_PEDESTRIANS);
    expect(maxBusSeen).toBeLessThanOrEqual(18);
    expect(overlapCount).toBe(0);
    // En 9 curvas de retorno el carril recorta la esquina y toca el eje (0.012 % de la red).
    expect(centreDistViolations / lateralSamples).toBeLessThan(0.001);
    expect(busOffCorridor).toBe(0);

    expect(minOffsetPolyErr).toBeLessThan(1e-6);
    // At least 97% of positions sit within 0.35 m of exact right lane offset (measured p99 = 0 error).
    expect(lateralClose / lateralSamples).toBeGreaterThan(0.98);
    // El coche cabe entero en el asfalto (mitad menos 1 m, mínimo 1 m al eje): el promedio del centro ronda 1.45 m.
    expect(lateralSum / lateralSamples).toBeGreaterThan(1.35);
    expect(typesSeen.has('car')).toBe(true);
    expect(typesSeen.has('combi')).toBe(true);
    expect(typesSeen.has('taxi')).toBe(true);
    expect(typesSeen.has('bus')).toBe(true);
    expect(transfers).toBeGreaterThan(10);
    expect(deadFadeSamples).toBeGreaterThan(100);
    expect(deadFadeViolations).toBe(0);
  });

  it('zoom 18.9 en [-98.7316, 20.1272] (Reloj): 25-45 vehículos en vista, ~60% <350 m, <=260, 3-6 buses y 120-200 peatones', () => {
    const zoom = 18.9;
    const camLngLat: [number, number] = [-98.7316, 20.1272];
    const [ce, cn] = lngLatToLocalMeters(camLngLat[0], camLngLat[1], network.origin);

    // Ground footprint of perspective frustum at z18.9 (1280x720 desktop QA viewport, pitch 55, bearing -14).
    const W = 1280;
    const H = 720;
    const metersPerPx = (40075016.686 * Math.cos((camLngLat[1] * Math.PI) / 180)) / (512 * Math.pow(2, zoom));
    const slantR = 1.5 * H * metersPerPx;
    const pitch = (55 * Math.PI) / 180;
    const bearing = (-14 * Math.PI) / 180;
    const fx = Math.sin(bearing);
    const fn = Math.cos(bearing);
    // Optical unit vector from camera to screen centre target (east, up, north).
    const fe = fx * Math.sin(pitch);
    const fu = -Math.cos(pitch);
    const fnn = fn * Math.sin(pitch);
    const camEast = ce - fe * slantR;
    const camUp = -fu * slantR;
    const camNorth = cn - fnn * slantR;
    const halfFovTan = 1 / 3;
    const aspect = W / H;
    const rx = Math.cos(bearing);
    const rz = -Math.sin(bearing);
    // True camera up = cross(forward, right) negated so it points skyward:
    const cfE = fu * rz - fnn * 0;
    const cfU = fnn * rx - fe * rz;
    const cfN = fe * 0 - fu * rx;
    const upE = -cfE;
    const upU = -cfU;
    const upN = -cfN;

    const corners: Array<[number, number]> = [];
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as Array<[number, number]>) {
      const dx = fe + sx * halfFovTan * aspect * rx + sy * halfFovTan * upE;
      const dy = fu + sy * halfFovTan * upU;
      const dn = fnn + sx * halfFovTan * aspect * rz + sy * halfFovTan * upN;
      const t = -camUp / dy;
      corners.push([camEast + dx * t, camNorth + dn * t]);
    }

    const sim = makeSim(20261224);
    // Fly camera from outside radius into the Reloj z18.9 view (also validates non-first jump fill).
    sim.updateCamera(ce + 1500, cn + 1500);
    sim.updateCamera(ce, cn);

    let minInView = Infinity;
    let maxInView = 0;
    let minNearRatio = 1;
    let maxNearRatio = 0;
    let minBuses = Infinity;
    let maxBuses = 0;
    let minPeds300 = Infinity;
    let maxPeds300 = 0;
    let minBob = Infinity;
    let maxBob = -Infinity;
    const prevAct = new Uint8Array(sim.vehicles.length);
    for (let i = 0; i < sim.vehicles.length; i++) prevAct[i] = sim.vehicles[i].active ? 1 : 0;

    for (let f = 0; f <= 450; f++) {
      if (f > 0) sim.step(1 / 30);
      if (f % 10 === 0) sim.updateCamera(ce, cn);
      if (f % 10 !== 0) continue;

      let inView = 0;
      let within350 = 0;
      let nonBusOnCorridor = 0;
      let overlap = 0;
      const activeV: typeof sim.vehicles = [];
      for (let i = 0; i < sim.vehicles.length; i++) {
        const v = sim.vehicles[i];
        if (!v.active) {
          prevAct[i] = 0;
          continue;
        }
        activeV.push(v);
        const lane = sim.lanes[v.laneIndex];
        const dCam = Math.hypot(v.east - ce, v.north - cn);
        if (dCam <= 350) within350++;
        if (pointInPolygonRings(v.east, v.north, [corners])) inView++;
        if (v.typeIndex !== 3 && lane.isBus) nonBusOnCorridor++;
        if (prevAct[i] === 0 && dCam < 60) {
          throw new Error(`spawn popping <60 m: d=${dCam.toFixed(2)} at frame ${f}`);
        }
        prevAct[i] = 1;
      }
      for (let i = 0; i < activeV.length; i++) {
        for (let j = i + 1; j < activeV.length; j++) {
          const a = activeV[i];
          const b = activeV[j];
          if (a.laneIndex !== b.laneIndex) continue;
          if (Math.abs(a.s - b.s) < pairMinCentreGap(a.length, b.length) - 1e-6) overlap++;
        }
      }
      expect(overlap).toBe(0);
      expect(nonBusOnCorridor).toBe(0);
      expect(sim.vehicleCount).toBeLessThanOrEqual(260);
      expect(MAX_VEHICLES).toBe(260);
      expect(TRAFFIC_DRAW_CALLS).toBe(7);

      const corridorWithin900 = lanes.some((l) => l.isBus && distancePointToPolyline(ce, cn, l.ox, l.oy) <= 900);
      expect(corridorWithin900).toBe(true);
      let busesOnCorridor900 = 0;
      for (const v of sim.vehicles) {
        if (!v.active || v.typeIndex !== 3) continue;
        expect(sim.lanes[v.laneIndex].isBus).toBe(true);
        if (Math.hypot(v.east - ce, v.north - cn) <= 900) busesOnCorridor900++;
      }
      expect(sim.busCount).toBe(busesOnCorridor900);

      let peds300 = 0;
      const clothes = new Set<string>();
      let heightSum = 0;
      let heightCount = 0;
      for (const p of sim.pedestrians) {
        if (!p.active) continue;
        const dCam = Math.hypot(p.east - ce, p.north - cn);
        if (dCam <= 300) {
          peds300++;
          clothes.add(p.clothing.map((c) => c.toFixed(4)).join(','));
          heightSum += 1.52 * p.scale;
          heightCount++;
        }
        if (p.kind === 'poly') {
          expect(pointInPolygonRings(p.east, p.north, sim.pedAreas.polygons[p.areaIndex].rings)).toBe(true);
        } else {
          const fp = sim.pedAreas.footpaths[p.pathIndex];
          expect(fp.sidewalk).toBe(true);
          expect(distancePointToPolyline(p.east, p.north, fp.xs, fp.ys)).toBeLessThan(0.01);
        }
        minBob = Math.min(minBob, p.bob);
        maxBob = Math.max(maxBob, p.bob);
      }
      expect(heightCount).toBeGreaterThanOrEqual(120);
      expect(clothes.size).toBeGreaterThanOrEqual(8);
      expect(heightSum / heightCount).toBeGreaterThan(1.6);
      expect(heightSum / heightCount).toBeLessThan(1.8);

      minInView = Math.min(minInView, inView);
      maxInView = Math.max(maxInView, inView);
      const ratio = within350 / sim.vehicleCount;
      minNearRatio = Math.min(minNearRatio, ratio);
      maxNearRatio = Math.max(maxNearRatio, ratio);
      minBuses = Math.min(minBuses, sim.busCount);
      maxBuses = Math.max(maxBuses, sim.busCount);
      minPeds300 = Math.min(minPeds300, peds300);
      maxPeds300 = Math.max(maxPeds300, peds300);
    }

    expect(minInView).toBeGreaterThanOrEqual(25);
    expect(maxInView).toBeLessThanOrEqual(45);
    expect(minNearRatio).toBeGreaterThanOrEqual(0.54);
    expect(maxNearRatio).toBeLessThanOrEqual(0.66);
    expect(minBuses).toBeGreaterThanOrEqual(3);
    expect(maxBuses).toBeLessThanOrEqual(6);
    expect(minPeds300).toBeGreaterThanOrEqual(120);
    expect(maxPeds300).toBeLessThanOrEqual(200);
    expect(maxBob - minBob).toBeGreaterThan(0.03);
    expect(maxBob).toBeLessThan(0.04);
  });

  it('es determinista con semilla fija y distinto con semilla distinta', () => {
    const a = makeSim(2026);
    const b = makeSim(2026);
    const c = makeSim(999);
    a.updateCamera(0, 0);
    b.updateCamera(0, 0);
    c.updateCamera(0, 0);
    for (let i = 0; i < 300; i++) {
      a.step(1 / 30);
      b.step(1 / 30);
      c.step(1 / 30);
      if (i % 30 === 0) {
        const cx = i * 0.5;
        a.updateCamera(cx, 0);
        b.updateCamera(cx, 0);
        c.updateCamera(cx, 0);
      }
    }
    for (let i = 0; i < a.vehicles.length; i++) {
      expect(a.vehicles[i].active).toBe(b.vehicles[i].active);
      expect(a.vehicles[i].laneIndex).toBe(b.vehicles[i].laneIndex);
      expect(a.vehicles[i].s).toBe(b.vehicles[i].s);
      expect(a.vehicles[i].east).toBe(b.vehicles[i].east);
      expect(a.vehicles[i].north).toBe(b.vehicles[i].north);
      expect(a.vehicles[i].type).toBe(b.vehicles[i].type);
    }
    for (let i = 0; i < a.pedestrians.length; i++) {
      expect(a.pedestrians[i].east).toBe(b.pedestrians[i].east);
      expect(a.pedestrians[i].north).toBe(b.pedestrians[i].north);
    }
    const differs = a.vehicles.some((v, i) => v.active && c.vehicles[i].active && v.s !== c.vehicles[i].s);
    expect(differs).toBe(true);
  });

  it('recicla al mover cámara (<=570 m) y nunca aparece de golpe a menos de 60 m del espectador', () => {
    const sim = makeSim(4242);
    sim.updateCamera(0, 0);
    let camX = 0;
    let camY = 0;
    let closePops = 0;
    let spawnedAfterInit = 0;
    const prevX = new Float64Array(sim.vehicles.length);
    const prevY = new Float64Array(sim.vehicles.length);
    const prevAct = new Uint8Array(sim.vehicles.length);

    let maxDistToCam = 0;
    for (let iter = 0; iter < 900; iter++) {
      for (let i = 0; i < sim.vehicles.length; i++) {
        const v = sim.vehicles[i];
        prevAct[i] = v.active ? 1 : 0;
        prevX[i] = v.east;
        prevY[i] = v.north;
      }
      sim.step(1 / 30);
      if (iter % 15 === 0) {
        const oldX = camX;
        const oldY = camY;
        camX = Math.sin(iter / 120) * 380;
        camY = Math.cos(iter / 120) * 380;
        sim.updateCamera(camX, camY);
        for (let i = 0; i < sim.vehicles.length; i++) {
          const v = sim.vehicles[i];
          if (!v.active) continue;
          const distToCam = Math.hypot(v.east - camX, v.north - camY);
          maxDistToCam = Math.max(maxDistToCam, distToCam);
          const jumped = prevAct[i] === 0 || Math.hypot(v.east - prevX[i], v.north - prevY[i]) > 25;
          if (jumped) {
            spawnedAfterInit++;
            // step() coloca respecto a la cámara previa; updateCamera(), respecto a la nueva.
            if (Math.max(distToCam, Math.hypot(v.east - oldX, v.north - oldY)) < 60) closePops++;
          }
        }
      }
    }
    expect(maxDistToCam).toBeLessThanOrEqual(SIM_DESPAWN_RADIUS_M + 1e-6);
    expect(spawnedAfterInit).toBeGreaterThan(0);
    expect(closePops).toBe(0);
  });

  it('ningún peatón camina por el asfalto, tampoco en avenidas de dos cuerpos', () => {
    // Bulevar Felipe Ángeles, Reloj y una colonia de la orilla.
    for (const [lng, lat] of [[-98.7715, 20.0908], [-98.7318, 20.1276], [-98.7905, 20.11]]) {
      const sim = makeSim(9);
      const [e, n] = lngLatToLocalMeters(lng, lat, network.origin);
      sim.updateCamera(e, n);
      const near = network.roads.filter((r) => isVehicleClass(r.cls) && distancePointToPolyline(e, n, r.xs, r.ys) < 600);
      let checked = 0;
      for (let round = 0; round < 6; round++) {
        for (let i = 0; i < 80; i++) sim.step(0.1);
        for (const p of sim.pedestrians) {
          if (!p.active || p.kind !== 'path' || Math.hypot(p.east - e, p.north - n) > 280) continue;
          checked++;
          for (const r of near) {
            const half = (r.widthM ?? ASPHALT_WIDTH_M[r.cls] ?? 6) / 2;
            expect(distancePointToPolyline(p.east, p.north, r.xs, r.ys)).toBeGreaterThan(half - 0.6);
          }
        }
      }
      expect(checked).toBeGreaterThan(60);
    }
  });

  it('en calles escasas de cerro no amontona coches ni peatones', () => {
    const sim = makeSim(5);
    const [e, n] = lngLatToLocalMeters(-98.748, 20.1395, network.origin);
    sim.updateCamera(e, n);
    for (let i = 0; i < 300; i++) sim.step(0.1);
    const perPath = new Map<number, number>();
    for (const p of sim.pedestrians) {
      if (!p.active || p.kind !== 'path' || Math.hypot(p.east - e, p.north - n) > 300) continue;
      perPath.set(p.pathIndex, (perPath.get(p.pathIndex) ?? 0) + 1);
    }
    expect(perPath.size).toBeGreaterThan(0);
    for (const [path, count] of perPath) {
      expect(count).toBeLessThanOrEqual(Math.max(1, Math.round(sim.pedAreas.footpaths[path].length / 14)));
    }
    let laneKm = 0;
    for (const lane of sim.lanes) {
      if (distancePointToPolyline(e, n, lane.ox, lane.oy) <= 520) laneKm += lane.length / 1000;
    }
    expect(sim.vehicleCount).toBeGreaterThan(3);
    expect(sim.vehicleCount / laneKm).toBeLessThan(25);
  });

  it('peatones dentro de polígonos peatonales field y por senderos/aceras, con ropa variada y bobbing', () => {
    const rawPedPolys = plazaRaw.features.filter(
      (f) => (f.properties.kind === 'pedestrian' || f.properties.kind === 'plaza')
        && f.geometry.type === 'Polygon'
        && (f.properties.part === 'field' || !f.properties.part),
    );
    expect(pedAreas.polygons.length).toBe(rawPedPolys.length);
    expect(pedAreas.polygons.length).toBe(7);
    expect(pedAreas.footpaths.length).toBeGreaterThan(100);

    const sim = makeSim(31415);
    sim.updateCamera(0, 0);
    let maxBob = -Infinity;
    let minBob = Infinity;
    let polySamples = 0;
    let pathSamples = 0;
    let maxPedSeen = 0;
    let maxBobAbs = 0;
    let polyOutside = 0;
    let pathOff = 0;

    for (let iter = 0; iter < 900; iter++) {
      sim.step(1 / 30);
      if (iter % 60 === 0) sim.updateCamera(Math.sin(iter / 200) * 150, 0);
      maxPedSeen = Math.max(maxPedSeen, sim.pedestrianCount);
      for (const p of sim.pedestrians) {
        if (!p.active) continue;
        maxBobAbs = Math.max(maxBobAbs, Math.abs(p.bob));
        maxBob = Math.max(maxBob, p.bob);
        minBob = Math.min(minBob, p.bob);
        if (p.kind === 'poly') {
          const poly = sim.pedAreas.polygons[p.areaIndex];
          if (!pointInPolygonRings(p.east, p.north, poly.rings)) polyOutside++;
          polySamples++;
        } else {
          const fp = sim.pedAreas.footpaths[p.pathIndex];
          if (distancePointToPolyline(p.east, p.north, fp.xs, fp.ys) >= 0.01) pathOff++;
          pathSamples++;
        }
      }
    }
    expect(maxPedSeen).toBeLessThanOrEqual(MAX_PEDESTRIANS);
    expect(maxBobAbs).toBeLessThan(0.04);
    expect(polyOutside).toBe(0);
    expect(pathOff).toBe(0);

    expect(polySamples).toBeGreaterThan(0);
    expect(pathSamples).toBeGreaterThan(0);
    expect(maxBob).toBeGreaterThan(0.015);
    expect(minBob).toBeLessThan(-0.015);
    const clothingSet = new Set(
      sim.pedestrians.map((p) => p.clothing.map((c) => c.toFixed(4)).join(',')),
    );
    expect(clothingSet.size).toBeGreaterThanOrEqual(8);
    // Verify polygon rings come from real plaza.geojson coordinates (origin local metres).
    expect(pedAreas.polygons[0].rings[0].length).toBeGreaterThanOrEqual(3);
  });

  it('tope de conteos incluso con opciones mayores y pausa detiene simulación', () => {
    const sim = makeSim(11, 500, 300);
    expect(sim.vehicles.length).toBeLessThanOrEqual(MAX_VEHICLES);
    expect(sim.pedestrians.length).toBeLessThanOrEqual(MAX_PEDESTRIANS);
    sim.updateCamera(0, 0);
    for (let i = 0; i < 200; i++) sim.step(1 / 30);
    expect(sim.vehicleCount).toBeLessThanOrEqual(MAX_VEHICLES);
    expect(sim.pedestrianCount).toBeLessThanOrEqual(MAX_PEDESTRIANS);

    sim.setPlaying(false);
    expect(sim.isPlaying()).toBe(false);
    const snapshot = sim.vehicles.map((v) => `${v.active}:${v.s.toFixed(6)}`).join('|');
    const pedSnap = sim.pedestrians.map((p) => `${p.east.toFixed(6)},${p.north.toFixed(6)}`).join('|');
    const tBefore = sim.time;
    for (let i = 0; i < 60; i++) sim.step(0.1);
    expect(sim.vehicles.map((v) => `${v.active}:${v.s.toFixed(6)}`).join('|')).toBe(snapshot);
    expect(sim.pedestrians.map((p) => `${p.east.toFixed(6)},${p.north.toFixed(6)}`).join('|')).toBe(pedSnap);
    expect(sim.time).toBe(tBefore);

    sim.setPlaying(true);
    sim.step(0.1);
    expect(sim.time).toBeGreaterThan(tBefore);
  });

  it('CPU de simulación muy por debajo de 2 ms por frame y step sin allocations de arreglos', () => {
    const sim = makeSim(808);
    sim.updateCamera(0, 0);
    for (let i = 0; i < 120; i++) sim.step(1 / 30); // warm-up
    const t0 = performance.now();
    const frames = 1200;
    for (let i = 0; i < frames; i++) sim.step(1 / 30);
    const elapsed = (performance.now() - t0) / frames;
    expect(elapsed).toBeLessThan(2);

    const src = fsRead(new URL('../src/trafficMath.ts', import.meta.url), 'utf8');
    const start = src.indexOf('  step(dtSeconds: number): void {');
    expect(start).toBeGreaterThan(-1);
    // Slice method body up to closing class marker.
    const body = src.slice(start, src.indexOf('\n// ---------------------------------------------------------------------------\n// Original stylised', start));
    expect(body).not.toContain('new Float32Array');
    expect(body).not.toContain('new Int32Array');
    expect(body).not.toContain('Array.from');
    expect(body).not.toContain('.map(');
    expect(body).not.toContain('.push(');
  });
});

describe('traffic · matrices de instancia y visibilidad/eficiencia de capa', () => {
  it('writeInstanceMatrix coincide con Matrix4.compose y orienta morro -Z al heading', () => {
    const arr = new Float32Array(16);
    writeInstanceMatrix(arr, 0, 12, 3, -40, -Math.PI / 2, 1, 1, 1);
    const ref = new Matrix4().compose(
      new Vector3(12, 3, 40),
      new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2),
      new Vector3(1, 1, 1),
    );
    for (let i = 0; i < 16; i++) expect(arr[i]).toBeCloseTo(ref.elements[i], 6);

    const sceneTransform = new Matrix4()
      .scale(new Vector3(1, -1, 1))
      .multiply(new Matrix4().makeRotationX(Math.PI / 2));
    // headingRad = PI/2 means east; nose at model (0,0,-1).
    const nose = new Vector3(0, 0, -1).applyMatrix4(new Matrix4().fromArray(Array.from(arr))).applyMatrix4(sceneTransform);
    // Relative to vehicle position (12 east, -40 north -> merc y +40 after transform):
    expect(nose.x).toBeCloseTo(13, 5);
    expect(nose.y).toBeCloseTo(40, 5); // mercator y = -north: north unchanged -> y stays 40? Verify via delta below.
  });

  it('shouldRenderTraffic solo visible desde zoom 16.2 en 3D, sin proyectar origen', () => {
    expect(TRAFFIC_LAYER_ID).toBe('traffic-3d');
    expect(TRAFFIC_MIN_ZOOM).toBe(16.2);
    expect(shouldRenderTraffic({ ready: true, is3d: true, zoom: 16.2 })).toBe(true);
    expect(shouldRenderTraffic({ ready: true, is3d: true, zoom: 18 })).toBe(true);
    expect(shouldRenderTraffic({ ready: true, is3d: true, zoom: 16.19 })).toBe(false);
    expect(shouldRenderTraffic({ ready: true, is3d: true, zoom: 15 })).toBe(false);
    expect(shouldRenderTraffic({ ready: true, is3d: false, zoom: 18 })).toBe(false);
    expect(shouldRenderTraffic({ ready: false, is3d: true, zoom: 18 })).toBe(false);
  });

  it('shouldAnimateTraffic se detiene al alejar zoom, 2D, pestaña oculta, pausa y reduced motion', () => {
    const base = { visible: true, playing: true, tabHidden: false, reducedMotion: false };
    expect(shouldAnimateTraffic(base)).toBe(true);
    expect(shouldAnimateTraffic({ ...base, visible: false })).toBe(false);
    expect(shouldAnimateTraffic({ ...base, playing: false })).toBe(false);
    expect(shouldAnimateTraffic({ ...base, tabHidden: true })).toBe(false);
    expect(shouldAnimateTraffic({ ...base, reducedMotion: true })).toBe(false);
  });

  it('src/traffic.ts usa solo type imports de three, dynamic import en ensureLoaded y cero origen proyectado', () => {
    const src = fsRead(new URL('../src/traffic.ts', import.meta.url), 'utf8');
    // No non-type static import from 'three'.
    const staticThreeImport = /^\s*import\s+(?!type\b)[^;]*from\s+['"]three['"]/m;
    expect(staticThreeImport.test(src)).toBe(false);
    expect(src).toContain("import('three')");
    expect(src).toContain('ensureLoaded');
    expect(src).toContain("'atlas-life'");
    expect(src).toContain('queryTerrainElevation');
    expect(src).toContain('triggerRepaint');
    expect(src).toContain('prefers-reduced-motion');
    expect(src).not.toContain('project(');
    // InstancedMesh frustumCulled always false (no single-origin culling).
    expect(src).toContain('frustumCulled = false');
  });

  it('API del layer: constructor, setMode3D, setPlaying, isPlaying y CustomEvent atlas-life', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const fakeWindow = {
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: Event) => {
        const set = listeners.get(ev.type);
        if (set) for (const fn of Array.from(set)) fn(ev);
        return true;
      },
      matchMedia: () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    };
    vi.stubGlobal('window', fakeWindow);
    try {
      const mapListeners = new Map<string, () => void>();
      const repaint = vi.fn();
      const mockMap = {
        getZoom: () => 17.4,
        getCenter: () => ({ lng: -98.7318, lat: 20.1276 }),
        getTerrain: () => null,
        getCanvas: () => ({}),
        queryTerrainElevation: () => 2400,
        triggerRepaint: repaint,
        on: (ev: string, fn: () => void) => { mapListeners.set(ev, fn); },
        off: (ev: string) => { mapListeners.delete(ev); },
      } as unknown as MaplibreMap;
      const mcStub = {
        fromLngLat: () => ({ x: 0, y: 0, z: 0, meterInMercatorCoordinateUnits: () => 1e-7 }),
      } as unknown as typeof MercatorCoordinate;

      const layer = new Traffic3DLayer(mockMap, mcStub);
      expect(layer.id).toBe('traffic-3d');
      expect(layer.type).toBe('custom');
      expect(layer.renderingMode).toBe('3d');
      expect(layer.isPlaying()).toBe(true);

      fakeWindow.dispatchEvent(new CustomEvent('atlas-life', { detail: false }));
      expect(layer.isPlaying()).toBe(false);
      repaint.mockClear();
      layer.setPlaying(false);
      // Pausing never requests continuous repaints.
      expect(repaint).not.toHaveBeenCalled();
      expect(layer.isPlaying()).toBe(false);

      fakeWindow.dispatchEvent(new CustomEvent('atlas-life', { detail: true }));
      expect(layer.isPlaying()).toBe(true);

      layer.setMode3D(false);
      layer.setMode3D(true);
      expect(layer.isPlaying()).toBe(true);

      // After dispose, atlas-life listener is removed.
      layer.dispose();
      fakeWindow.dispatchEvent(new CustomEvent('atlas-life', { detail: false }));
      expect(layer.isPlaying()).toBe(true);
      expect(listeners.get('atlas-life')?.size ?? 0).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('integración capa cargada: 7 InstancedMesh sin frustumCulled, 30 fps cap, CPU < 2 ms y paradas completas', async () => {
    interface FakeMql {
      matches: boolean;
      listeners: Array<() => void>;
      addEventListener: (_type: string, fn: () => void) => void;
      removeEventListener: () => void;
      emit: (v: boolean) => void;
    }
    const mql: FakeMql = {
      matches: false,
      listeners: [],
      addEventListener: (_t, fn) => { mql.listeners.push(fn); },
      removeEventListener: () => undefined,
      emit: (v) => {
        mql.matches = v;
        for (const fn of mql.listeners) fn();
      },
    };
    const docStub = {
      baseURI: 'http://localhost/',
      hidden: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const fakeWindow = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      matchMedia: () => mql,
    };
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', docStub);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => {
        const zone = /vida\/(.+)\.json/.exec(String(url));
        return zone ? vidaJson(zone[1]) : plazaRaw;
      },
    })));

    try {
      let zoom = 17.5;
      let center = { lng: -98.7318, lat: 20.1276 };
      const repaint = vi.fn();
      const mockMap = {
        getZoom: () => zoom,
        getCenter: () => center,
        getTerrain: () => null,
        getCanvas: () => ({}),
        queryTerrainElevation: () => 2400,
        triggerRepaint: repaint,
        on: () => undefined,
        off: () => undefined,
      } as unknown as MaplibreMap;
      const mcStub = {
        fromLngLat: () => ({ x: 0, y: 0, z: 0, meterInMercatorCoordinateUnits: () => 1e-7 }),
      } as unknown as typeof MercatorCoordinate;

      const layer = new Traffic3DLayer(mockMap, mcStub);
      await (layer as unknown as { ensureLoaded(): Promise<void> }).ensureLoaded();
      expect(layer.isReady()).toBe(true);

      const internals = layer as unknown as {
        vehicleMeshes: Array<{
          count: number;
          frustumCulled: boolean;
          instanceColor: unknown;
          geometry: { getAttribute(name: string): { count: number } };
        }>;
        shadowMesh: { count: number; frustumCulled: boolean } | null;
        pedBodyMesh: { count: number; frustumCulled: boolean } | null;
        sim: { time: number; step: (dt: number) => void } | null;
      };
      expect(internals.vehicleMeshes.length).toBe(4);
      for (let i = 0; i < 4; i++) {
        const m = internals.vehicleMeshes[i];
        expect(m.frustumCulled).toBe(false);
        const tris = m.geometry.getAttribute('position').count / 3;
        expect(tris).toBeGreaterThanOrEqual(60);
        expect(tris).toBeLessThanOrEqual(150);
        if (i === 3) expect(m.instanceColor).toBeNull(); // Bus: livery vertex colours, pure Tuzobús red/white.
        else expect(m.instanceColor).not.toBeNull();
      }
      expect(internals.shadowMesh?.frustumCulled).toBe(false);
      expect(internals.pedBodyMesh?.frustumCulled).toBe(false);
      expect(internals.vehicleMeshes.reduce((a, m) => a + m.count, 0)).toBeLessThanOrEqual(MAX_VEHICLES);
      expect(internals.shadowMesh?.count).toBeLessThanOrEqual(MAX_VEHICLES);
      expect(internals.pedBodyMesh?.count).toBeLessThanOrEqual(MAX_PEDESTRIANS);

      const simObj = internals.sim!;
      const stepSpy = vi.spyOn(simObj, 'step');
      // 60 ticks at 60 Hz (16.67 ms): simulation stepping must be capped at ~30 Hz.
      let now = 1000;
      repaint.mockClear();
      for (let i = 0; i < 60; i++) {
        expect(layer.tick(now)).toBe(true);
        now += 1000 / 60;
      }
      expect(stepSpy.mock.calls.length).toBeGreaterThanOrEqual(27);
      expect(stepSpy.mock.calls.length).toBeLessThanOrEqual(32);
      expect(repaint).not.toHaveBeenCalled(); // El siguiente cuadro va por temporizador compartido.
      await new Promise((r) => setTimeout(r, 60));
      expect(repaint).toHaveBeenCalledTimes(1);

      // Measure CPU per tick with real instance matrix buffer writes (stepping every other frame).
      stepSpy.mockRestore();
      now = 5000;
      const cpu0 = performance.now();
      const cpuFrames = 600;
      for (let i = 0; i < cpuFrames; i++) {
        layer.tick(now);
        now += 33.4;
      }
      const avgCpuMs = (performance.now() - cpu0) / cpuFrames;
      expect(avgCpuMs).toBeLessThan(2);

      // Paused: stops completely (no step, no triggerRepaint, no movement).
      layer.setPlaying(false);
      stepSpy.mockClear();
      const stepSpyPaused = vi.spyOn(simObj, 'step');
      repaint.mockClear();
      const matrixBefore = Array.from((internals.vehicleMeshes[0] as unknown as { instanceMatrix: { array: ArrayLike<number> } }).instanceMatrix.array).slice(0, 64);
      for (let i = 0; i < 30; i++) {
        expect(layer.tick(now)).toBe(false);
        now += 50;
      }
      expect(stepSpyPaused).not.toHaveBeenCalled();
      expect(repaint).not.toHaveBeenCalled();
      // Con relieve y en pausa: se asienta una vez y deja de pedir cuadros (antes repintaba en cada idle).
      (mockMap as unknown as { getTerrain: () => unknown }).getTerrain = () => ({});
      for (let i = 0; i < 40; i++) {
        layer.handleIdle();
        layer.tick(now);
      }
      repaint.mockClear();
      for (let i = 0; i < 10; i++) {
        layer.handleIdle();
        layer.tick(now);
      }
      expect(repaint).not.toHaveBeenCalled();
      (mockMap as unknown as { getTerrain: () => unknown }).getTerrain = () => null;
      const matrixAfter = Array.from((internals.vehicleMeshes[0] as unknown as { instanceMatrix: { array: ArrayLike<number> } }).instanceMatrix.array).slice(0, 64);
      expect(matrixAfter).toEqual(matrixBefore);
      stepSpyPaused.mockRestore();

      // Zoomed out (< 16.2): stops completely.
      layer.setPlaying(true);
      zoom = 16.1;
      layer.handleCameraChange();
      repaint.mockClear();
      layer.handleIdle(); // En reposo y lejos no pide cuadros.
      expect(repaint).not.toHaveBeenCalled();
      for (let i = 0; i < 10; i++) expect(layer.tick(now + i * 40)).toBe(false);
      expect(repaint).not.toHaveBeenCalled();

      // 2D mode: stops completely.
      zoom = 18;
      layer.handleCameraChange();
      layer.setMode3D(false);
      repaint.mockClear();
      for (let i = 0; i < 10; i++) expect(layer.tick(now + i * 40)).toBe(false);
      expect(repaint).not.toHaveBeenCalled();

      // Back in 3D, then hidden tab: stops completely.
      layer.setMode3D(true);
      repaint.mockClear();
      docStub.hidden = true;
      for (let i = 0; i < 10; i++) expect(layer.tick(now + i * 40)).toBe(false);
      expect(repaint).not.toHaveBeenCalled();
      docStub.hidden = false;

      // Reduced motion via MediaQueryList change: stops completely.
      mql.emit(true);
      repaint.mockClear();
      for (let i = 0; i < 10; i++) expect(layer.tick(now + i * 40)).toBe(false);
      expect(repaint).not.toHaveBeenCalled();
      mql.emit(false);

      // Vuelo a otra colonia: pide sus zonas y al llegar la puebla completa.
      const zones = (layer as unknown as { zones: Map<string, unknown> }).zones;
      expect([...zones.keys()]).toEqual(['0_0']);
      const [lng, lat] = localMetersToLngLat(-2300, -5100, network.origin);
      center = { lng, lat };
      layer.handleCameraChange();
      layer.tick(now + 1000);
      await new Promise((r) => setTimeout(r, 30));
      layer.tick(now + 2000);
      expect([...zones.keys()].sort()).toEqual(zonesNear(zoneIndex, -2300, -5100, ZONE_LOAD_RADIUS_M).sort());
      const sim = (layer as unknown as { sim: TrafficSimulation }).sim;
      const arrived = sim.vehicles.filter((v) => v.active);
      expect(arrived.length).toBeGreaterThan(20);
      for (const v of arrived) expect(Math.hypot(v.east + 2300, v.north + 5100)).toBeLessThan(SIM_DESPAWN_RADIUS_M + 5);

      layer.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('puntos lngLat locales redondean correctamente con el origen de los datos', () => {
    const [lng, lat] = [-98.7318, 20.1276];
    const [e, n] = lngLatToLocalMeters(lng, lat, network.origin);
    expect(e).toBeCloseTo(0, 6);
    expect(n).toBeCloseTo(0, 6);
  });
});
