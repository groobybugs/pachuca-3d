# Ciudad completa con fachadas texturizadas en streaming (`CityChunks`)

Extiende el acabado 3D de fachadas del Centro (`centro.json`, 644 edificios) al resto de Pachuca usando las teselas vectoriales z16 de `public/data/city.pmtiles`, sin dependencias nuevas y sin red externa.

## Qué cubre cada capa

| Capa / fuente | Qué dibuja | Cuándo |
| --- | --- | --- |
| `district-3d` (`src/district.ts`) | Distrito heroico de `centro.json` (644 IDs, excluye siempre 81099) | 3D, Fachadas (`detailEnabled`), `zoom >= 16`, centro a <= 1350 m del Reloj y `inView` geográfico con `map.getBounds()` + `pad` (sin proyectar un solo punto) |
| `city-chunks-3d` (`src/cityChunks.ts`) | Edificios de toda la ciudad **excepto** los IDs de `centro.json` y el Reloj 81099 | 3D, Fachadas y `zoom >= 16` |
| `buildings-3d` (`city.pmtiles`) | Extrusión base de MapLibre | Siempre disponible como respaldo; solo se ocultan en `match` los IDs cuya malla texturizada ya está visible en pantalla |
| `vegetation-3d` (`src/vegetation.ts`) | Vegetación existente | Cableado intacto en `map.ts` (se añade después de `city-chunks-3d`) |

Los IDs de `centro.json` nunca se generan en CityChunks, por lo que Centro tiene prioridad absoluta y **ningún ID se dibuja dos veces** entre ambas capas 3D. Fuera del radio del distrito, esos 644 edificios conservan su extrusión plana en `buildings-3d` (Centro solo cubre los suyos cuando el distrito está realmente activo).

## Archivos propios del streaming

- `src/chunkMath.ts`: matemática pura sin DOM: decodificador MVT propio, proyección Mercator exacta, recorte a cuadrado de tesela, dueño único y fusión entre costuras, selección por distancia, LOD, planificador de presupuesto/LRU y estados de ocultamiento.
- `src/chunkWorker.ts`: module Web Worker. Descarga con `PMTiles` (`FetchSource` con HTTP Range y `AbortSignal`), decodifica MVT, fusiona geometría pura y transfiere `Float32Array`/`Uint32Array` con `postMessage(msg, transferList)`.
- `src/cityChunks.ts`: `CityChunksLayer` (`CustomLayerInterface` con `renderingMode: '3d'`), ciclo de vida GPU, subida incremental, terreno DEM incremental, bloques guardados fuera de vista y `hitTest` para popups.
- `src/districtGeometry.ts`: núcleo geométrico puro reutilizable en Worker (`buildGeometryData`) sin DOM; `buildDistrictGeometry` conserva su contrato original (`BufferGeometry`) para Centro. Soporta múltiples polígonos (`polygons`) por edificio y LOD (`detail`).
- `src/district.ts`: `collectHiddenBuildingIds` y `SharedFacadeRuntime` (un único `createFinishes` y un único `WebGLRenderer` compartidos con Centro por `WeakMap` de mapa y referencias contadas). El `inView` geográfico de Centro se conserva exactamente.
- `src/map.ts`: monta `CityChunksLayer` entre `District3DLayer` y `Vegetation3DLayer`, marca los edificios planos cubiertos (Centro activo + CityChunks visibles + modelos GLB), mantiene popups de clic (`district.hitTest` + `cityChunks.hitTest`) y propaga 2D / Fachadas / Alturas / `retryAll`.

## Por qué `@mapbox/vector-tile` y `pbf` no se importan

Aunque existen como paquetes transitivos dentro de `.pnpm`, **no resuelven desde la raíz del proyecto** (`import.meta.resolve` devuelve `ERR_MODULE_NOT_FOUND`). Por eso `chunkMath.ts` incluye un lector protobuf pequeño conforme a la especificación MVT: `Tile.layers` (field 3), `Layer` (`name`, `features`, `keys`, `values`, `extent`), `Feature` (`id`, `tags` empaquetados o no, `type`, `geometry` empaquetada o no) y `Value` (`string`, `float`, `double`, `int`, `uint`, `sint`, `bool`), comandos `MoveTo`/`LineTo`/`ClosePath` con zigzag y clasificación de anillos equivalente a `classifyRings`. Solo procesa la capa `buildings` (`type === POLYGON`, con `id` entero). No se añadió ninguna dependencia a `package.json`.

## Dueño único y fusión sin medias piezas ni solapes

1. **Recorte exacto por tesela:** cada anillo MVT (que trae buffer alrededor de la tesela) se recorta con Sutherland-Hodgman al cuadrado exacto `[0, extent] x [0, extent]` con snap exacto a `0`/`extent`. Como `(tileX + 4096/4096)` y `(tileX + 1 + 0/4096)` son el mismo entero en punto flotante, la frontera compartida tiene coordenadas locales bit a bit idénticas. Los fragmentos de dos teselas distintas **no se solapan en interior**.
2. **Vecindario 3x3 en worker:** para construir la tesela `T`, el worker obtiene y decodifica su vecindario 3x3 mediante una caché LRU compartida de teselas decodificadas con `Promise` deduplicada y conteo de referencias (`refs`) para abortar el fetch subyacente solo cuando ningún trabajo activo la necesita.
3. **Dueño determinista:** para cada ID presente en `T`, se elige como fragmento ganador el de **mayor área neta** (desempate por `tileX`, luego `tileY`). Solo la tesela del fragmento ganador construye ese edificio. Para huellas que caben en un bloque 3x3 (ancho/alto menores que una tesela z16 de ~574 m), toda tesela que toca el edificio ve el conjunto completo de fragmentos en su ventana, por lo que todas calculan **el mismo ganador**.
4. **Fusión completa:** el dueño recibe **todos** los fragmentos del edificio en la ventana y los extruye juntos como multipolígono sin solape (`polygons` en `districtGeometry.ts`). Resultado: ni IDs repetidos entre chunks, ni huecos por edificios omitidos, ni "medios edificios" aunque una mitad pertenezca a otra tesela. Los huecos que tocan la arista de corte se omiten para no pasar anillos degenerados a `earcut`; el sólido exterior y la cobertura se conservan.
5. Los spans de vértices (`spans`) se acumulan por edificio sobre todos sus fragmentos para poder desplazar Y por terreno y para hacer `hitTest` exacto sobre cada polígono real.

## Presupuesto, LOD, LRU y trabajo en hilo principal

- Objetivo: **12 chunks vivos** (`CITY_TARGET_CHUNKS = 12`), clamp de configuración entre **9 y 16** (`CITY_MIN_CHUNKS` / `CITY_MAX_CHUNKS`), máximo duro de **16** registros vivos (incluyendo los que cargan y los guardados) y **1.5 millones de triángulos GPU** (`CITY_MAX_TRIANGLES = 1_500_000`).
- Prioridad: distancia del centro de cámara al cuadrado geográfico de cada tesela z16 (0 si el centro cae dentro), seleccionando teselas del viewport expandido un 12% más el anillo 3x3 del centro.
- LOD:
  - **Cercano** (`distM <= 380 m`, `CITY_NEAR_RADIUS_M`): muros con AO y zócalo + pretiles detallados + props de azotea + losa de techo.
  - **Lejano**: muros + losas planas de azotea, sin pretiles, sin props y sin malla de sombra (ahorra ~80% de triángulos frente a LOD cercano).
  - Cuando un chunk lejano ya visible entra en radio cercano se solicita su versión `near` y se intercambia **atómicamente** en el frame en que se sube, conservando el chunk anterior hasta ese instante y aplicando los mismos offsets de altura (sin parpadeo). No hay downgrades por movimiento.
- Cola: hasta 4 cargas a la vez. Cada una que termina o falla pide la siguiente, aunque la cámara no se mueva.
- LRU: `lastUsed` se refresca en chunks deseados. Víctimas: primero chunks ya no deseados, luego `lastUsed` más antiguo (desempate por mayor distancia), sin tocar protegidos.
- Hilo principal (< ~4 ms):
  - Toda decodificación, recorte, fusión y construcción de buffers ocurre en el Worker.
  - **Como máximo 1 chunk subido por frame** (creación normal o intercambio de upgrade, nunca ambos): envuelve los typed arrays recibidos con `new BufferAttribute` sin copiarlos. La esfera de cada bloque sale de sus límites y cotas (`fitBounds`), sin recorrer vértices, y Three.js descarta los que quedan fuera de la cámara. El primer dibujo no se descarta: así los datos llegan a la GPU de un bloque por cuadro y no todos juntos al girar.
  - Disposición acotada por frame (lotes pequeños de geometrías ya fuera de escena).
  - Alturas por terreno acotadas por tiempo y número de consultas por frame (1.8 ms y 96 en movimiento, 10 ms y 1200 con la cámara quieta), y como máximo **un chunk** de buffers actualizados por frame usando `addUpdateRange` (actualización parcial `bufferSubData` de Three 0.170).
  - **Sin bucles perpetuos de render:** solo se llama `map.triggerRepaint()` cuando una etapa hizo progreso real (subida, intercambio, lote de alturas con avance pendiente o bloque que entra o sale). Las respuestas del worker despiertan el siguiente frame bajo demanda.

## Sin parpadeo ni huecos en `buildings-3d`

Un edificio plano tapado por una malla lleva el estado `covered` (`setFeatureState`), y `unlessCovered` (`src/farFacades.ts`) lo dibuja a 1000 km de altura, detrás de la cámara. El cambio se ve en el cuadro siguiente. Antes se usaba `setFilter`: MapLibre rehacía todas las teselas de la ciudad y vaciaba las que tenía guardadas, en cada zoom.

1. **Ocultar después de visible:**
   - Un chunk recién construido espera en CPU (`readyQueue`) hasta que `tryAdmit` confirma que cabe bajo caps duros, soltando antes los que hagan falta.
   - Al subir con relieve activo, las alturas iniciales se calculan en lotes incrementales **antes** de añadir sus meshes a la escena (`preparing`), mientras la extrusión plana sigue visible al 100%. Sin relieve, se añade en el mismo frame.
   - En `render()` entra a lo sumo un chunk por cuadro (`nextToShow`). Solo después de dibujarlo sus `coveredIds` entran en `getHiddenIds()`.
   - La malla de CityChunks tiene un envolvente minúsculo ligeramente mayor que la extrusión plana (`minHeight` 2.6 m, `roofLift` 0.08 m, `wallOutset` 0.06 m): en el cuadro en que coinciden no hay z-fighting.
2. **Guardar en vez de tirar:**
   - Al salir de la vista, alejarse de z16, o pasar a 2D o «Alturas», los chunks salen de escena uno por cuadro (`nextToHide`): el que sale todavía se dibuja en el cuadro en que su plano se restaura, sin hueco.
   - La malla se queda en memoria bajo los mismos caps. Al volver se dibuja de inmediato, sin red, sin worker y sin subirla otra vez.
   - Solo se sueltan los guardados más antiguos, y solo cuando un chunk a la vista necesita su lugar (`parkedToDrop`) o sus triángulos (`tryAdmit`).
3. **Alturas al volver:** un chunk guardado no se reasienta. Si llegó relieve mientras tanto (`settledGen`), se revisa al regresar.
4. **Popups de clic:** `handleMapClick` ignora los edificios planos con estado `covered` y cae en `district.hitTest` y luego en `cityChunks.hitTest` (bbox + punto-en-polígono con huecos sobre `polygons`) abriendo el mismo popup con `h` y `source`.

## Relieve (`queryTerrainElevation`)

- Con relieve apagado, offset vertical = 0 (coincide con `buildings-3d` a base 0).
- Con relieve encendido, la escena usa `originElev = 0` y cada edificio desplaza sus vértices por `E * cos(lat0) / cos(latEdificio)`, donde `E` viene de `map.queryTerrainElevation(centroidLngLat)`. Así su coordenada Mercator `z` equivale exactamente a `mercatorZfromAltitude(E, latEdificio)` en toda la ciudad, no solo en el origen.
- Evento `terrain` incrementa `terrainGen` y encola refinamiento incremental. `src/map.ts` lo emite otra vez al llegar cada tesela de relieve, así que no se reintenta en cada `idle`.

## Pruebas y verificación

Archivos: `tests/cityChunks.test.ts` y `tests/district.test.ts`.

- Decoder MVT sintético (Polygon con hueco, MultiPolygon, double/float/string values, tags empaquetados y no empaquetados, tolerancia a bytes truncados) y contra `public/data/city.pmtiles` real leído desde disco con `pmtiles` en Node (611 y 953 features en teselas reales, reloj 81099 en su tesela, posiciones y áreas concordantes con `centro.json`).
- Propiedad de dueño único en 7x7 teselas reales z16 alrededor del Reloj: 25 dueños con vecindarios propios, **cero IDs duplicados**, **cero huecos** en 3x3 interior (cada ID cubierto exactamente una vez) y conservación aditiva de área en fusiones de costura (más de 30 edificios en más de una tesela).
- Caso sintético exacto de rectángulo partido entre dos teselas: dueño único, área total igual al rectángulo completo y cero solape de polígonos.
- LOD near vs far (pretiles/props presentes solo en near), mallas multipolígono con área de losa exacta, typed arrays `Float32Array`/`Uint32Array`.
- Planificador LRU y caps: prioridad por distancia, cap de 1.5M triángulos, cap de chunks vivos, ocultamiento solo tras dibujar, bloques guardados que vuelven sin otra carga y se sueltan por antigüedad solo si falta lugar, `neverHideIds` para Centro y Reloj.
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
