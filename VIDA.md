# Vida urbana: tráfico y peatones simulados sobre calles reales (`traffic-3d`)

> **ES: Esto es una simulación, NO tráfico en vivo.** Los vehículos y peatones se mueven con un modelo procedural determinista sobre geometría real de calles OSM. No representan posiciones GPS, flujo vial actual, tiempos de llegada, frecuencias reales de autobuses ni horarios del Tuzobús.
>
> **EN: This is a simulation, not live traffic.** Vehicles and pedestrians follow a deterministic procedural model on real OpenStreetMap road geometry. It does not show GPS positions, current traffic conditions, real arrival times, or real Tuzobús schedules.

---

## Resumen

`Traffic3DLayer` (`src/traffic.ts`, id **`traffic-3d`**, `renderingMode: '3d'`, `type: 'custom'`) dibuja tráfico y peatones estilizados de baja poligonía sobre la red vial real de Pachuca y da vida a la plaza:

- **Vehículos**: coches (`car`), vans blancas mexicanas tipo combi (`combi`), taxis (`taxi`) y autobús articulado (`bus`) **únicamente** en polilíneas cuyo nombre contiene `'Tuzobús'` o `'Tuzobus'`.
- **Peatones**: figuras pequeñas (~`1.7 m` de altura) caminando **dentro de los polígonos abiertos peatonales** (`part === 'field'` de `plaza.geojson`, incluido el polígono principal `kind === 'plaza'` de la plaza) y **sobre aceras y pasos peatonales** desplazados lateralmente fuera del asfalto (`laneOffset + 3.4 m` desde el eje vial, típicamente `5.8–6.4 m`) más líneas `pedestrian`/`plaza` de `plaza.geojson`.
- Toda la lógica de datos, geometría, espacio y simulación vive en `src/trafficMath.ts` sin ningún import de `three`, por lo que corre y se prueba directamente en Node/Vitest.

---

**Cantidad según la calle disponible**: la flota se limita por los metros de calle cercanos (2.5 veces la densidad de su clase) y cada banqueta admite un peatón cada 14 m. En cerros y orillas hay pocos coches, no la flota completa en una sola calle.

**Dentro de su espacio**: el carril se acerca al eje lo necesario para que el coche quepa en el asfalto. Cada peatón camina solo el tramo de banqueta que no toca asfalto de ninguna calle; en avenidas de dos cuerpos ya no cruza por el carril contiguo.

## 1. Pipeline de datos (`pipeline/build_traffic.py` → `public/data/vida/`)

Generación (desde la raíz de `pachuca-vida`, sin red):

```sh
python3 -B pipeline/build_traffic.py
```

Qué hace exactamente:

1. Abre `public/data/city.pmtiles` con `pmtiles.reader.Reader`, recorre todos los mosaicos z16 que intersectan `bounds` (`262` mosaicos con vías) y decodifica la capa **`roads`** (`mapbox_vector_tile`, `y_coord_down=True`, extent `4096`). Propiedades presentes en la capa: `class` (clase `highway` de OSM, 24 clases en la salida) y `name` (solo guardado para corredores de autobús).
2. Convierte coordenadas MVT (píxeles de mundo Web Mercator) a **metros locales en superficie** (`east`, `north`) relativos a `origin = [-98.7318, 20.1276]`, usando exactamente la misma fórmula que `lngLatToLocalMeters` en `src/districtGeometry.ts` / `src/trafficMath.ts`.
3. **Agrupa y une por vía OSM real**: cada pieza conserva su `id` de feature (asignado por `pipeline/build_tiles.py` de forma única por way OSM) y `class`. Las piezas del mismo `(id, class)` se unen con `shapely.union_all` y `shapely.line_merge`, tras recortar el buffer entre mosaicos vecinos e igualar extremos a menos de 0.6 m, **sin coser segmentos de calles distintas ni inventar geometría**. (Antes el solapamiento difería en centímetros y 236 carriles se doblaban sobre sí mismos.)
4. **Simplifica** cada polilínea resultante con Douglas-Peucker a **`0.85 m`** (metros locales).
5. **Cuantiza** a `unit = 0.2` m y guarda **coordenadas delta enteras**: el primer par `(x0, y0)` es absoluto y los siguientes son incrementos enteros `(dx, dy)`.
6. **Nombres solo para corredores**: `names` solo contiene nombres con `'Tuzobús'` o `'Tuzobus'` (`"Ruta T01 Tuzobús"`, `"Tuzobús"`, `"Tuzobús Ruta Troncal"`, `"Tuzobús Ruta troncal"`). Cualquier otra vía tiene `nameIndex = -1` y `name === ''` en TS. Los nombres se codifican en UTF-8 sin escapar (`ensure_ascii=False`).

Resultados medidos de la ejecución:

| Métrica | Valor |
|---|---|
| Polilíneas | 13 828 |
| Vértices totales | 54 780 |
| Longitud total de red | 1 861.1 km |
| Corredor Tuzobús | 27.0 km |
| Zonas de 1250 m | 94 |
| **Primera vista, gzip** | **9 729 B** (`zonas.json` y `0_0.json`); antes, un solo archivo de 221 330 B |
| Zona más pesada, gzip | 10 100 B, presupuesto 16 384 B |
| Todas las zonas, gzip | 331 136 B, presupuesto 409 600 B |
| **Desviación máxima frente a la geometría de z16** | **0.92 m** |

La verificación se ejecuta dentro del propio script: decodifica los deltas enteros y comprueba la distancia de todos los puntos muestreados a las geometrías fuente originales de z16 mediante un `STRtree` (`assert max_d <= 1.25 m`, además de comprobar presupuesto gzip y que ningún nombre fuera de corredor Tuzobús aparezca en la salida). Si una zona o el total pasan su presupuesto, el script termina con error.

### Zonas

La ciudad se parte en cuadros de 1250 m; el `0_0` está centrado en el origen (el Reloj). La simulación solo necesita las calles a 600 m de la cámara (`ZONE_LOAD_RADIUS_M`), así que la vista inicial baja un archivo. Una calle que cruza varias zonas va completa en cada una, con el mismo número en `ids`, y `mergeVidaZones` la deja una sola vez.

Al acercarse a otra zona, `Traffic3DLayer` la pide y llama `setNetwork`: coches y peatones siguen donde iban y las calles conservan sus alturas. Mientras llega no se recicla a nadie; en un vuelo largo, la zona nueva se puebla completa al llegar. Las zonas a más de 2 km salen de la simulación.

```jsonc
// zonas.json
{
  "origin": [-98.7318, 20.1276],
  "unit": 0.2,
  "classes": ["busway", "footway", "primary", "..."], // tabla de clases OSM highway
  "names": ["Ruta T01 Tuzobús", "Tuzobús", "..."],    // SOLO nombres con Tuzobús / Tuzobus
  "zoneM": 1250,
  "zones": ["-1_-1", "0_0", "..."]
}
// 0_0.json
{
  "ids": [12, 57, "..."], // número estable de cada calle
  "roads": [
    // [classIndex, nameIndex (-1 si no corredor), [ix0, iy0, dx1, dy1, ...] enteros, ancho en dm si la calle es angosta]
    [0, -1, [12345, -6789, 3, 12, -2, 9]]
  ]
}
```

Decodificación (`parseVidaData` / `decodeRoadDeltaCoords`): se acumulan enteros `ix += dx`, `iy += dy` y luego se multiplican por `unit` (`x = ix * unit`), evitando deriva de punto flotante.

Atribución: geometría vial © OpenStreetMap contributors (ODbL), extraída de `public/data/city.pmtiles` (capa `roads`).

---

## 2. Vehículos: geometría original y draw calls

Modelos originales construidos proceduralmente en `src/trafficMath.ts` (nariz en `-Z`, `+Y` arriba, derecha `+X`), con normales unitarias y winding CCW exterior verificado por tests:

| Modelo | Estilo | Triángulos (rango pedido 60–150) | Color |
|---|---|---|---|
| `car` | Sedán compacto con cabina acristalada oscura, faros y calaveras, 4 ruedas hex | **120** | `instanceColor` con paleta viva pero sobria (terracota, azul, salvia, mostaza, burdeos, crema, pizarra…) sobre pintura blanca de vértice |
| `combi` | Van blanca mexicana tipo combi con parabrisas inclinado y ventanas laterales | **112** | `instanceColor` blancos cálidos/crema/plata muy sutiles (`#f8f6f0`, `#f4f1ea`…) sobre cuerpo blanco |
| `taxi` | Sedán taxi con cofre distintivo y **letrero de techo** | **132** | `instanceColor` dorados/amarillos/crema de taxi |
| `bus` | **Autobús articulado**: cabina delantera + fuelle (acordeón) oscuro + cabina trasera, 6 ruedas | **108** | Librea Tuzobús roja (`#c82832`) y techo blanco horneados en vertex colors (`instanceColor` sin usar, color exacto) |

- **Sombras de contacto suaves**: un único `InstancedMesh` de disco radial con atributo `color` RGBA (alfa central `0.34`, borde exterior exactamente `0`, `transparent: true`, `depthWrite: false`, `polygonOffset`), escalado de forma no uniforme según ancho/largo de cada vehículo y orientado con su rumbo.
- **Draw calls totales: 7 (presupuesto ≤ 8)**:
  1. coches (`InstancedMesh`), 2. combis (`InstancedMesh`), 3. taxis (`InstancedMesh`), 4. buses (`InstancedMesh`), 5. cuerpos de peatón (`InstancedMesh`), 6. cabezas de peatón (`InstancedMesh`), 7. sombras de contacto (`InstancedMesh`).
- Todas las mallas tienen **`frustumCulled = false`**, `DynamicDrawUsage` y se rellenan de forma compacta (`0..count-1`) escribiendo directamente en los `Float32Array` de `instanceMatrix` e `instanceColor`.

---

## 3. Movimiento de vehículos

- **Lado derecho con offset**: para cada vía conducible (`VEHICLE_CLASSES`: `primary`, `secondary`, `tertiary`, `residential`, `trunk`, `unclassified`, `living_street`, `service`, `busway`, `*_link`, etc.; **excluye** `footway`, `path`, `pedestrian`, `steps`, `cycleway`, `track`…) se crean dos `Lane` dirigidos (uno por sentido). Cada `Lane` precomputa su polilínea desplazada a la **derecha del sentido de viaje** (`r = (ty, -tx)` en `(east, north)`; viajar al norte `+y` desplaza al este `+x`) con offset `2.1–2.8 m` según clase.
  - Unión por **miter exacto** de líneas paralelas de segmento (distancia perpendicular exacta `laneOffset` a ambos segmentos, limitado a `1.45×` en picos) y una relajación en tiempo de construcción (5 pasadas) que evita que curvas en horquilla ultra cerradas plieguen el offset sobre el eje.
  - Las posiciones de los vehículos interpolan directamente esa polilínea offset: **distancia a la polilínea offset `< 1e-6 m`** en todo momento y > 99% de muestras a `< 0.35 m` del offset exacto (mediana y p99 ≈ `0.000 m`).
- **Giros suaves en vértices**: rumbo calculado por *pure pursuit* (`lookahead` adaptativo a velocidad, `4.2 m` mínimo en autos y `7 m` en buses), mirando hacia la primera arista conectada cuando el lookahead cruza un cruce.
- **Velocidades por clase**: troncal/primary `11–11.8 m/s`, secundaria `9.2 m/s`, terciaria `7.8 m/s`, residencial `6.0 m/s`, unclassified `6.5 m/s`, service `4.3 m/s`, living_street `3.6 m/s`, busway `12 m/s` (buses limitados a `≤ 10.5 m/s` base, `~38–42 km/h` máximo). Aceleración y frenado suaves; la velocidad real se ajusta al desplazamiento efectivamente permitido por el espacio libre.
- **Sin solapamiento**: espaciado mínimo centro a centro `pairMinCentreGap(a, b) = (La + Lb)/2 + 3.2 m` y holgura de entrada a cruce `ENTRY_CLEARANCE_M = 18 m`. En cada paso los vehículos activos se procesan **de líder a seguidor** por arista (`s` descendente, desempate determinista por slot) con listas enlazadas preasignadas. Además de verificarse contra `laneMinS`, se comprueba directamente que ningún vehículo en la arista destino esté dentro de la zona de entrada. La prueba sobre datos reales verifica **0 solapes** a lo largo de miles de frames.
- **Cruces y callejones sin salida**: los endpoints de polilíneas se agrupan en nodos de cruce (radio `4 m`, rejilla espacial). Cada arista conecta con las aristas dirigidas que salen de su nodo final (sin U-turn automático sobre la reversa de la misma polilínea), ordenadas por alineación con el tramo entrante. Al llegar a un **callejón sin salida** (sin aristas de continuación, o sin continuación de corredor Tuzobús para un autobús), el vehículo **se desvanece suavemente** a lo largo de los últimos `24 m` (`DEAD_END_FADE_M`, o 45 % de la arista si es corta) reduciendo `fade` y su escala con suavizado `smoothstep` hasta reciclarse invisible.
- **Buses solo en Tuzobús (3–6 en corredor)** y **autos fuera del corredor**: los autobuses articulados rojo/blanco (`bus`) nacen únicamente en lanes con `isBus` y solo continúan por **`lane.busNext`**. Cuando cualquier segmento de corredor está a **`≤ 900 m`** de la cámara, el simulador mantiene **3 a 6 autobuses activos** (objetivo `5`) sobre lanes de corredor cercanos (`maintainBuses`), reciclando buses que salen del corredor o se alejan y reponiendo plazas libres tanto en `updateCamera` como desde `step` (cada 0.35 s de simulación). Los vehículos regulares (`car`, `combi`, `taxi`) **nunca nacen ni transitan lanes de corredor**: `lane.next` excluye aristas `isBus` y `populateVehiclesAroundCamera` solo muestrea lanes `!isBus` (verificado: 0 autos en corredor).
- **Semilla determinista**: `20261224` por defecto (`mulberry32` puro sobre enteros sin estado global); dos simulaciones con la misma semilla producen trayectorias idénticas bit a bit.
- **Simulación local concentrada, densidad y reciclado**:
  - Se pueblan aristas hasta `SIM_RADIUS_M = 520 m` del centro de cámara, con despawn fuera de `SIM_DESPAWN_RADIUS_M = 570 m` (`outR ≤ 570 m`).
  - **Concentración cercana**: ~`60 %` de los vehículos activos dentro de `350 m` (control por anillos: recorte de exceso en anillo exterior `> 350 m` para liberar cupo interior sin hacer pop cerca de cámara). Tope de pool **`MAX_VEHICLES = 260`** y objetivo activo de flota `~0.8 * maxVehicles` (~208 con pool completo); en vista densa a zoom 18.9 por el Reloj se observan **25–45 vehículos en frustum**.
  - **Spawn ponderado por longitud de lane y clase** (`lane.length * densityPerKmForClass(cls)`) con refuerzo de cercanía (`×1.75` en lanes cuyo bbox está a `< 195 m` de cámara), pesos precalculados en `Float64Array` preasignado por llamada y muestreo roulette sin allocations. Mantenimiento periódico dentro de `step()` cada `0.35 s` acumulados (además de primer llenado y saltos de cámara en `updateCamera`), por lo que la densidad no depende de la frecuencia de `updateCamera`.
  - **Sin popping cercano**: tras el primer llenado (`first`), todo spawn de vehículos y reposición de peatones exige **`≥ 62 m`** del centro de cámara (`MIN_SPAWN_DIST_FROM_CAM_M = 62`, `MIDLANE_SPAWN_DIST_FROM_CAM_M = 62`); en el primer llenado se permite poblar también la zona cercana. Además de holgura `pairMinCentreGap + 1.5 m` en la misma arista, los spawns verifican separación 2D (`has2DClearance`) frente a todos los vehículos activos.
  - **Limpieza al saltar de cámara**: tras relleno inicial o salto (`jump > 140 m`), los vehículos se colocan con `fade = 1` (sin ventana vacía de fundido tras un vuelo de cámara) y a `≥ 62 m` si no es el primer llenado.

---

## 4. Peatones

- Pool fijo preasignado de hasta **`MAX_PEDESTRIANS = 190` peatones**, con **120–200 peatones dentro de `300 m`** de la cámara (en datos del Reloj se mantienen ~183–190 dentro de 300 m en todo momento).
- **~45 % dentro de polígonos peatonales abiertos reales**: `parsePedestrianAreas` toma los polígonos `part === 'field'` (o sin `part`) de `kind === 'pedestrian'` o `kind === 'plaza'` en `plaza.geojson` (7 polígonos abiertos reales, incluido el gran campo de la plaza `kind === 'plaza', part === 'field'` que antes quedaba excluido, y excluyendo duplicados decorativos `inlay` y bandas `border`). Todos tienen puntos interiores verificados con `pointInPolygonRings` (anillos exteriores y huecos), y la selección pondera por área para que la plaza principal reciba la mayor parte. Cada paso verifica que la nueva posición siga estrictamente dentro del polígono.
- **~55 % en aceras fuera del asfalto y pasos de plaza**: aceras construidas desde los ejes de calles conducibles desplazadas lateralmente a `laneOffset + 3.4 m` del eje (`5.8–6.4 m` desde el eje, fuera del carril de asfalto) en ambos lados de la calle (`sidewalk: true` en `FootpathPath`), más líneas `pedestrian`/`plaza` de `plaza.geojson`. Los `footway` crudos de las zonas se conservan en `footpaths` con `sidewalk: false` (casi la mitad caen a `< 3.5 m` del eje vial, sobre el asfalto) y **no** se usan para spawn de peatones. Caminan por `s` con ping-pong suave en extremos y se reciclan únicamente si salen de `276 m` (o en primer llenado), a posiciones `≤ 270 m` y a `≥ 62 m` de cámara cuando no es el primer llenado. Reposición adicional en `step()` (`topUpPedestriansNearCamera`) si el conteo dentro de `300 m` baja del 88 % del pool.
- **Aspecto y altura (~1.7 m)**: dos `InstancedMesh` pequeños que comparten matriz por peatón (torso blanco teñido por `instanceColor` con 12 colores de ropa variados más pantalones oscuros; cabeza teñida con tonos de piel variados). Malla base de `1.52 m` con `scale` por persona `1.05–1.19` -> altura total `1.60–1.81 m` (media ~`1.70 m`).
- **Bobbing suave**: oscilación vertical ligada a la distancia caminada (`sin(phase) * 0.032 m`, máximo `±3.2 cm`), proporcional a la velocidad de paso.

---

## 5. Eficiencia, altura de terreno y reglas de parada

- **Visible desde zoom `16.2` en 3D** (`TRAFFIC_MIN_ZOOM = 16.2` y `mode3d === true`). `shouldRenderTraffic` y `computeActive` solo usan `ready`, `is3d`/`mode3d` y `map.getZoom()`.
- **Nunca se hace culling proyectando un único punto origen** (ese patrón causó el bug de desaparición). La capa no llama a `project` ni condiciona su visibilidad a un punto en pantalla, y todas sus mallas tienen `frustumCulled = false`.
- **Animación mediante `map.triggerRepaint()` a un máximo de 30 fps**:
  - `tick(nowMs)` encadena `map.triggerRepaint()` solo mientras la animación está permitida, de modo que MapLibre vuelve a llamar a `render`.
  - El avance de la simulación (`sim.step`) y la reescritura de matrices de instancia están limitados a intervalos de `FRAME_INTERVAL_MS = 1000/30` (~33.3 ms, tolerancia de 1.5 ms), acumulando `dt` acotado (`≤ 0.1 s`) para evitar saltos. En un reloj de 60 Hz se ejecutan ~30 pasos por segundo.
  - **Se detiene por completo** (sin `triggerRepaint`, sin `sim.step`, sin escritura continua de matrices) cuando se cumple **cualquiera** de estas condiciones:
    - zoom `< 16.2` (incluye mapa alejado),
    - modo 2D (`setMode3D(false)`),
    - pestaña oculta (`document.hidden`, con listener `visibilitychange`),
    - pausa (`setPlaying(false)` o evento `atlas-life` con `detail: false`),
    - `prefers-reduced-motion: reduce` (MediaQueryList con listener `change`).
  - `setPlaying(false)` **no** llama a `triggerRepaint`. Reanudar con `setPlaying(true)` lanza un único repintado para arrancar el ciclo. `onRemove` / `dispose` elimina todos los listeners de mapa, ventana, documento y MediaQueryList y libera geometrías, materiales, mallas y renderer.
- **Cero allocations por frame en las rutas calientes**:
  - `sim.step` no crea objetos ni arreglos (buffers `Int32Array`/`Float32Array` preasignados y contadores de *stamp* para listas por carril; sin barridos de las 24 326 aristas: solo recorre los ≤ 220 vehículos activos).
  - `writeInstances` escribe matrices directamente en los `Float32Array` con `writeInstanceMatrix` (trigonométrica pura, sin `new Matrix4`, sin `Vector3` temporales, sin closures).
  - `tick`, `computeActive`, `computeCanAnimate` y `render` no crean literales de objeto por frame; la transformada Mercator del origen (`fromLngLat`) solo se recalcula cuando cambia `originElev`.
- **CPU por frame**: medida en tests sobre datos reales (~200 vehículos activos), `sim.step` cuesta **< 0.1 ms por paso** de media (presupuesto `< 2 ms`). La prueba de integración de capa carga `ensureLoaded` y mide `tick` completo verificando `< 2 ms`.
- **Altura de terreno**: se consulta con `map.queryTerrainElevation` y se **cachea por vértice de polilínea** en `lane.absElev` (`Float32Array` con centinela `UNKNOWN_ELEV`), refrescado en eventos **`idle`** y **`terrain`** (y con presupuesto pequeño acotado durante reciclaje en movimiento). En render se interpola linealmente por segmento y se resta `originElev` para posicionar en el espacio local de Mercator (`scale(s, -s, s) * rotX(π/2)`, misma convención verificada que `vegetation.ts`). Si el terreno está apagado, usa altura local `0`.

---

## 6. API pública e integración en `map.ts` y botón

Constructor y métodos solicitados:

```ts
new Traffic3DLayer(map: MaplibreMap, mercatorCoordinate: typeof MercatorCoordinate)
layer.setMode3D(is3d: boolean): void
layer.setPlaying(playing: boolean): void
layer.isPlaying(): boolean
```

Además expone, por compatibilidad con `District3DLayer` / `Vegetation3DLayer` en `map.ts`:

- `id` (`'traffic-3d'`), `type` (`'custom'`), `renderingMode` (`'3d'`), `onAdd`, `onRemove`.
- `setDetailEnabled(enabled: boolean)` (compatibilidad de firma; el tráfico se rige por zoom `>= 16.2` y 3D).
- `handleCameraChange()`, `handleIdle()`, `handleTerrainChange()`, `isReady()`, `isFailed()`, `retryIfFailed()`, `getRenderState()`.
- En `onAdd` se suscribe por sí solo a `'idle'`, `'terrain'` y `'move'` del mapa (de forma idempotente), así que funciona tanto si `map.ts` solo hace `map.addLayer(layer)` como si además llama a sus hooks manuales.

Evento global del botón de vida / juego:

```ts
// Pausar o reanudar desde el botón (map.ts / UI):
window.dispatchEvent(new CustomEvent('atlas-life', { detail: false })); // pausa total
window.dispatchEvent(new CustomEvent('atlas-life', { detail: true }));  // reanudar simulación
```

El listener de `'atlas-life'` se registra **en el constructor** (con guarda `typeof window !== 'undefined'`) y se elimina en `dispose()`, por lo que captura eventos incluso antes de `onAdd`.

Sugerencia de cableado en `map.ts` (la realiza el coordinador):

```ts
import { TRAFFIC_LAYER_ID, Traffic3DLayer } from './traffic';

const layer = new Traffic3DLayer(this.map, maplibregl.MercatorCoordinate);
layer.setMode3D(this.is3d);
this.map.addLayer(layer); // id 'traffic-3d'

// Al alternar 3D/2D (junto a districtLayer.setMode3D / vegetationLayer.setMode3D):
layer.setMode3D(this.is3d);

// Botón (texto recomendado acorde a la simulación, p. ej. "Simulación de calles" / "Pausar animación", nunca "tráfico en vivo"):
layer.setPlaying(!layer.isPlaying());
// o, de forma desacoplada:
window.dispatchEvent(new CustomEvent('atlas-life', { detail: nextPlaying }));
```

No depende de `coveredIds` ni oculta edificios del PMTiles: solo se dibuja por encima de calles y terreno.

---

## 7. Pruebas

Archivo: `tests/traffic.test.ts` (26 pruebas):

- Zonas: una sola en la vista inicial, 16 KB gzip por archivo, ninguna calle faltante a 600 m de la cámara, y al cambiar de zonas nadie se mueve. Deltas enteros y decodificación exacta, solo nombres de corredor Tuzobús, clases OSM reales, coordenadas coherentes sin segmentos degenerados ni inventados, redondeo de coordenadas locales.
- Geometría: 60–150 triángulos por vehículo, normales unitarias y CCW consistentes, combis blancas, bus articulado de dos secciones, sombra radial con borde alfa `0`, 7 draw calls (`≤ 8`), polígono peatonal y cabeza pequeños.
- Carril derecho: offset derecho exacto en dirección norte (`+east`) y sur (`-east`), `reverseIndex`, velocidades por clase.
- Movimiento en ciudad real: posiciones sobre polilínea offset (`< 1e-6 m`) y laterales a la derecha, sin solapamiento por arista (`pairMinCentreGap`), buses 100 % en nombres Tuzobús, transiciones entre aristas conectadas observadas y fundidos monótonos en callejones sin salida.
- Determinismo con semilla fija (idéntico bit a bit) y diferencia con otra semilla.
- Reciclado al mover cámara (`≤ 570 m` tras `updateCamera`) y **0 apariciones a menos de 60 m** del espectador tras el primer llenado.
- **Prueba focal Reloj zoom 18.9 (`[-98.7316, 20.1272]`)**: simula salto de cámara hacia el Reloj y 15 s de pasos a 30 Hz con reciclaje periódico; verifica **25–45 vehículos dentro del frustum de vista a z18.9**, proporción **~60 % (`0.54–0.66`) dentro de 350 m**, total `≤ 260` vehículos, **0 autos en lanes de corredor**, **0 solapes por arista** (`pairMinCentreGap`), **3–6 buses articulados en corredor** cuando hay corredor a `< 900 m` (todos los buses activos sobre corredor y dentro de 900 m), **120–200 peatones dentro de 300 m** sobre polígonos `field` o aceras/senderos `sidewalk`, colores de ropa variados (`≥ 8`), altura media `1.6–1.8 m` (~1.7 m), bobbing (`< 4 cm`), 0 apariciones de vehículos a `< 60 m` tras el primer llenado y draw calls sin cambio (`7`).
- Peatones `≤ MAX_PEDESTRIANS (190)`, dentro de polígonos peatonales `field` reales (7 de `plaza.geojson`) o exactamente sobre aceras/senderos `sidewalk`, colores de ropa variados y bobbing acotado (`< 4 cm`).
- Topes de conteo y **parada total cuando `setPlaying(false)`** (posiciones y `time` inalterados).
- CPU `< 2 ms` y guardas estáticas contra allocations de arreglos en `step`.
- Matrices `writeInstanceMatrix` equivalentes a `Matrix4.compose` y orientación de morro verificada.
- Capa real cargada en Node con `fetch` simulado (`ensureLoaded` con `import('three')` dinámico): 7 `InstancedMesh` con `frustumCulled = false`, librea de bus sin `instanceColor`, cap de 30 fps (`~30` llamadas a `step` en 60 ticks de 60 Hz), CPU de `tick` `< 2 ms` y parada completa (0 `triggerRepaint` y 0 `step`) en **pausa, zoom < 16.2, modo 2D, pestaña oculta y `prefers-reduced-motion`**, y limpieza de listener `'atlas-life'`.

Comandos de verificación:

```sh
pnpm exec tsc --noEmit
pnpm test
```
