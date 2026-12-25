# Ciudad completa con fachadas texturizadas en streaming (`CityChunks`)

Extiende el acabado 3D de fachadas del Centro (`centro.json`, 644 edificios) al resto de Pachuca usando las teselas vectoriales z16 de `public/data/city.pmtiles`, sin dependencias nuevas y sin red externa.

## Qué cubre cada capa

| Capa / fuente | Qué dibuja | Cuándo |
| --- | --- | --- |
| `district-3d` (`src/district.ts`) | Distrito heroico de `centro.json` (644 IDs, excluye siempre 81099) | 3D, Fachadas (`detailEnabled`), `zoom >= 16`, centro a <= 1350 m del Reloj y `inView` geográfico con `map.getBounds()` + `pad` (sin proyectar un solo punto) |
| `city-chunks-3d` (`src/cityChunks.ts`) | Edificios de toda la ciudad **excepto** los IDs de `centro.json` y el Reloj 81099 | 3D, Fachadas y `zoom >= 16` |
| `buildings-3d` (`city.pmtiles`) | Extrusión base de MapLibre | Siempre disponible como respaldo; solo se ocultan en `match` los IDs cuya malla texturizada ya está visible en pantalla |
| `vegetation-3d` (`src/vegetation.ts`) | Vegetación existente | Cableado intacto en `map.ts` (se añade después de `city-chunks-3d`) |

Los IDs de `centro.json` nunca se generan en CityChunks, por lo que Centro tiene prioridad absoluta y **ningún ID se dibuja dos veces** entre ambas capas 3D. Fuera del radio del distrito, esos 644 edificios conservan su extrusión plana en `buildings-3d` (el filtro de Centro solo se aplica cuando el distrito está realmente activo).

## Archivos propios del streaming

- `src/chunkMath.ts`: matemática pura sin DOM: decodificador MVT propio, proyección Mercator exacta, recorte a cuadrado de tesela, dueño único y fusión entre costuras, selección por distancia, LOD, planificador de presupuesto/LRU y estados de ocultamiento.
- `src/chunkWorker.ts`: module Web Worker. Descarga con `PMTiles` (`FetchSource` con HTTP Range y `AbortSignal`), decodifica MVT, fusiona geometría pura y transfiere `Float32Array`/`Uint32Array` con `postMessage(msg, transferList)`.
- `src/cityChunks.ts`: `CityChunksLayer` (`CustomLayerInterface` con `renderingMode: '3d'`), ciclo de vida GPU, subida incremental, terreno DEM incremental, restauración antes de evicción y `hitTest` para popups.
- `src/districtGeometry.ts`: núcleo geométrico puro reutilizable en Worker (`buildGeometryData`) sin DOM; `buildDistrictGeometry` conserva su contrato original (`BufferGeometry`) para Centro. Soporta múltiples polígonos (`polygons`) por edificio y LOD (`detail`).
- `src/district.ts`: `composeBuildings3dFilter` con tabla hash `['match', ['id'], labelsOrdenadosUnicos, false, true]`, `collectHiddenBuildingIds`, `FilterDebouncer` y `SharedFacadeRuntime` (un único `createFinishes` y un único `WebGLRenderer` compartidos con Centro por `WeakMap` de mapa y referencias contadas). El `inView` geográfico de Centro se conserva exactamente.
- `src/map.ts`: monta `CityChunksLayer` entre `District3DLayer` y `Vegetation3DLayer`, compone el filtro de `buildings-3d` (Centro activo + CityChunks visibles + Reloj GLB), aplica `FilterDebouncer`, mantiene popups de clic (`district.hitTest` + `cityChunks.hitTest`) y propaga 2D / Fachadas / Alturas / `retryAll`.

## Por qué `@mapbox/vector-tile` y `pbf` no se importan

Aunque existen como paquetes transitivos dentro de `.pnpm`, **no resuelven desde la raíz del proyecto** (`import.meta.resolve` devuelve `ERR_MODULE_NOT_FOUND`). Por eso `chunkMath.ts` incluye un lector protobuf pequeño conforme a la especificación MVT: `Tile.layers` (field 3), `Layer` (`name`, `features`, `keys`, `values`, `extent`), `Feature` (`id`, `tags` empaquetados o no, `type`, `geometry` empaquetada o no) y `Value` (`string`, `float`, `double`, `int`, `uint`, `sint`, `bool`), comandos `MoveTo`/`LineTo`/`ClosePath` con zigzag y clasificación de anillos equivalente a `classifyRings`. Solo procesa la capa `buildings` (`type === POLYGON`, con `id` entero). No se añadió ninguna dependencia a `package.json`.

## Dueño único y fusión sin medias piezas ni solapes

1. **Recorte exacto por tesela:** cada anillo MVT (que trae buffer alrededor de la tesela) se recorta con Sutherland-Hodgman al cuadrado exacto `[0, extent] x [0, extent]` con snap exacto a `0`/`extent`. Como `(tileX + 4096/4096)` y `(tileX + 1 + 0/4096)` son el mismo entero en punto flotante, la frontera compartida tiene coordenadas locales bit a bit idénticas. Los fragmentos de dos teselas distintas **no se solapan en interior**.
2. **Vecindario 5x5 en worker:** para construir la tesela `T`, el worker obtiene y decodifica su vecindario 5x5 mediante una caché LRU compartida de teselas decodificadas con `Promise` deduplicada y conteo de referencias (`refs`) para abortar el fetch subyacente solo cuando ningún trabajo activo la necesita.
3. **Dueño determinista:** para cada ID presente en `T`, se elige como fragmento ganador el de **mayor área neta** (desempate por `tileX`, luego `tileY`). Solo la tesela del fragmento ganador construye ese edificio. Para huellas que caben en un bloque 3x3 (ancho/alto menores que una tesela z16 de ~574 m), toda tesela que toca el edificio ve el conjunto completo de fragmentos en su ventana, por lo que todas calculan **el mismo ganador**.
4. **Fusión completa:** el dueño recibe **todos** los fragmentos del edificio en la ventana y los extruye juntos como multipolígono sin solape (`polygons` en `districtGeometry.ts`). Resultado: ni IDs repetidos entre chunks, ni huecos por edificios omitidos, ni "medios edificios" aunque una mitad pertenezca a otra tesela. Los huecos que tocan la arista de corte se omiten para no pasar anillos degenerados a `earcut`; el sólido exterior y la cobertura se conservan.
5. Los spans de vértices (`spans`) se acumulan por edificio sobre todos sus fragmentos para poder desplazar Y por terreno y para hacer `hitTest` exacto sobre cada polígono real.

## Presupuesto, LOD, LRU y trabajo en hilo principal

- Objetivo: **12 chunks vivos** (`CITY_TARGET_CHUNKS = 12`), clamp de configuración entre **9 y 16** (`CITY_MIN_CHUNKS` / `CITY_MAX_CHUNKS`), máximo duro de **16** registros vivos (incluyendo `loading` y `evicting`) y **1.5 millones de triángulos GPU** (`CITY_MAX_TRIANGLES = 1_500_000`).
- Prioridad: distancia del centro de cámara al cuadrado geográfico de cada tesela z16 (0 si el centro cae dentro), seleccionando teselas del viewport expandido un 12% más el anillo 3x3 del centro.
- LOD:
  - **Cercano** (`distM <= 380 m`, `CITY_NEAR_RADIUS_M`): muros con AO y zócalo + pretiles detallados + props de azotea + losa de techo.
  - **Lejano**: muros + losas planas de azotea, sin pretiles, sin props y sin malla de sombra (ahorra ~80% de triángulos frente a LOD cercano).
  - Cuando un chunk lejano ya visible entra en radio cercano se solicita su versión `near` y se intercambia **atómicamente** en el frame en que se sube, conservando el chunk anterior hasta ese instante y aplicando los mismos offsets de altura (sin parpadeo). No hay downgrades por movimiento (solo al reingresar tras evicción).
- LRU: `lastUsed` se refresca en chunks deseados. Víctimas: primero chunks ya no deseados, luego `lastUsed` más antiguo (desempate por mayor distancia), sin tocar protegidos ni chunks ya en fase `evicting`.
- Hilo principal (< ~4 ms):
  - Toda decodificación, recorte, fusión y construcción de buffers ocurre en el Worker.
  - **Como máximo 1 chunk subido por frame** (creación normal o intercambio de upgrade, nunca ambos): envuelve los typed arrays recibidos con `new BufferAttribute` sin copiarlos y sin recalcular `boundingSphere` (`frustumCulled = false`).
  - Disposición acotada por frame (lotes pequeños de geometrías ya fuera de escena).
  - Alturas por terreno acotadas por tiempo (~1.8 ms) y número de consultas (~96) por frame, y como máximo **un chunk** de buffers actualizados por frame usando `addUpdateRange` (actualización parcial `bufferSubData` de Three 0.170).
  - **Sin bucles perpetuos de render:** solo se llama `map.triggerRepaint()` cuando una etapa hizo progreso real (subida, intercambio, lote de alturas con avance pendiente o evicción finalizada). Las respuestas del worker despiertan el siguiente frame bajo demanda.

## Sin parpadeo ni huecos en `buildings-3d`

MapLibre marca la fuente vectorial para recarga (`'reload'`) al llamar `setFilter`, por lo que los cambios se deben aplicar con debounce y en el orden correcto:

1. **Ocultar después de visible:**
   - Un chunk recién construido espera en CPU (`readyQueue`) hasta que `tryAdmit` confirma que cabe bajo caps duros tras iniciar desalojos si hacen falta.
   - Al subir con relieve activo, las alturas iniciales se calculan en lotes incrementales **antes** de añadir sus meshes a la escena (`preparing`), mientras la extrusión plana sigue visible al 100%. Sin relieve, se añade en el mismo frame.
   - En `render()`, después de `renderer.render(scene, camera)` real, los chunks en escena se marcan `visible = true`. Solo entonces sus `coveredIds` entran en `getHiddenIds()` y `map.ts` programa `setFilter` con debounce (~110 ms, `maxWait` ~260 ms).
   - Además la malla de CityChunks se construye con un envolvente minúsculo ligeramente mayor que la extrusión plana (`minHeight` 2.6 m, `roofLift` 0.08 m, `wallOutset` 0.06 m): durante la breve recarga de teselas de MapLibre el sólido texturizado cubre a la extrusión plana sin z-fighting.
2. **Restaurar antes de evicción:**
   - Un chunk `active` desalojado pasa a `evicting`: sus IDs salen del filtro deseado (se programa `setFilter` urgente ~28 ms) **pero sus meshes siguen en escena y dibujándose** (`totalTriangles` los sigue contabilizando).
   - `map.ts` notifica `notifyFilterApplied(ids)` tras cada `setFilter`. Cuando una llamada posterior al inicio de la evicción ya no contiene esos IDs y además llega `idle` (o gracia de ~420 ms / timeout duro de 4 s como red de seguridad), se quitan los meshes de la escena, se elimina el registro del presupuesto y sus geometrías se disponen en un frame posterior.
   - Si la cámara vuelve a querer ese chunk mientras está en `evicting`, se reactiva sin dejar de haberlo dibujado (`reactivate`) y se vuelve a ocultar su plano sin hueco.
3. **2D y «Alturas»:** `getHiddenIds()` pasa a vacío de inmediato y todos los chunks activos entran al mismo flujo `evicting`: se restaura toda la extrusión plana antes de retirar la malla texturizada, y una vez retirada ya no se vuelve a dibujar. El Reloj conserva su lógica `clockBuildingHidden` de siempre.
4. **Popups de clic:** los edificios ocultos en `buildings-3d` ya no salen en `queryRenderedFeatures`, así que `handleMapClick` cae en `district.hitTest` y luego en `cityChunks.hitTest` (bbox + punto-en-polígono con huecos sobre `polygons`) abriendo el mismo popup con `h` y `source`.

## Relieve (`queryTerrainElevation`)

- Con relieve apagado, offset vertical = 0 (coincide con `buildings-3d` a base 0).
- Con relieve encendido, la escena usa `originElev = 0` y cada edificio desplaza sus vértices por `E * cos(lat0) / cos(latEdificio)`, donde `E` viene de `map.queryTerrainElevation(centroidLngLat)`. Así su coordenada Mercator `z` equivale exactamente a `mercatorZfromAltitude(E, latEdificio)` en toda la ciudad, no solo en el origen.
- Evento `terrain` incrementa `terrainGen` y encola refinamiento incremental; eventos `idle` reintentan una vez por idle únicamente los puntos cuyo DEM aún no tenía muestra (`queryTerrainElevation` devolvió `null`), sin girar en vacío.

## Pruebas y verificación

Archivos: `tests/cityChunks.test.ts` y `tests/district.test.ts`.

- Decoder MVT sintético (Polygon con hueco, MultiPolygon, double/float/string values, tags empaquetados y no empaquetados, tolerancia a bytes truncados) y contra `public/data/city.pmtiles` real leído desde disco con `pmtiles` en Node (611 y 953 features en teselas reales, reloj 81099 en su tesela, posiciones y áreas concordantes con `centro.json`).
- Propiedad de dueño único en 7x7 teselas reales z16 alrededor del Reloj: 25 dueños con vecindarios 5x5 propios, **cero IDs duplicados**, **cero huecos** en 3x3 interior (cada ID cubierto exactamente una vez) y conservación aditiva de área en fusiones de costura (más de 30 edificios en más de una tesela).
- Caso sintético exacto de rectángulo partido entre dos teselas: dueño único, área total igual al rectángulo completo y cero solape de polígonos.
- LOD near vs far (pretiles/props presentes solo en near), mallas multipolígono con área de losa exacta, typed arrays `Float32Array`/`Uint32Array`.
- Planificador LRU y caps: prioridad por distancia, cap de 1.5M triángulos, cap de chunks vivos, ocultamiento solo tras `noteRendered`, restauración antes de borrar triángulos, `reactivate` sin parpadeo, limpieza en 2D/Alturas, `neverHideIds` para Centro y Reloj.
- `FilterDebouncer` con fake timers: coalescencia en un `setFilter`, urgencia corta para restauración, espera máxima acotada y cancelación.
- Integración `chunkWorker.ts` real en Node con `self` y `fetch` mockeados (sirviendo HTTP 206 `Range` y gzip desde `city.pmtiles`): mensajes `init`/`build`/`cancel`/`dispose`, respuestas `far`/`near` consistentes y cancelación efectiva durante fetch.
- `SharedFacadeRuntime`: una sola llamada a `createFinishes` y una sola instancia de `WebGLRenderer` con ref-count. `District3DLayer` conserva `inView` geográfico con `getBounds` y `pad` a zoom cercano.

Comandos desde `pachuca/`:

```sh
pnpm test
pnpm exec tsc --noEmit
pnpm exec vite build --outDir /tmp/chunks-dist
```

## Datos y atribución

- Huellas, `h` y `source`: `public/data/city.pmtiles` capa `buildings` (Overture Maps Foundation ODbL y contribuidores de OpenStreetMap ODbL; ver `DATA.md` e `info.json`). Todos los edificios reales z14-z16 se conservaron en la tesela; z16 tiene `extent = 4096` y compresión gzip.
- Relieve: Copernicus DEM GLO-30 Terrarium local (`public/data/dem`), elevación superficial DSM, no levantamiento arquitectónico.
- Alturas: `h` conserva la semántica de `DATA.md` (`measured` = altura explícita en fuente, no garantía de levantamiento en campo). Las losas y pretiles usan la misma convención local `y` arriba, `Z = -north` que Centro.
- Límites conocidos: las teselas z16 cuantizan a 4096 (~14 cm/píxel en Pachuca) y simplifican ligeramente, por lo que la fachada reproduce la huella de la tesela. Los huecos interiores que quedan pegados a una línea de corte de tesela se omiten solo en ese fragmento de costura para mantener triangulación robusta. Entre fragmentos vecinos del mismo edificio pueden existir caras internas coincidentes (normales opuestas, ocultas dentro del sólido), evitadas en el exterior por el zócalo continuo y la losa compartida sin solape.
