# Juegos, fuentes y monumentos 3D

Capa MapLibre `ParkProps3DLayer` (`id: 'park-props-3d'`, `renderingMode: '3d'`) que coloca objetos low poly en parques y plazas reales de OpenStreetMap.

## Datos reales

- Fuente: `pipeline/source/osm_lugares.json`, Overpass `out tags geom`, © OpenStreetMap contributors, ODbL. `timestamp_osm_base`: `2026-12-25T02:54:49Z`.
- Salida: `public/data/parque.json`, array compacto `[[type, lng, lat, heading], ...]`.
- Sin red. `pipeline/build_park_props.py` solo lee ese JSON.

Etiquetas usadas, y nada más:

| Etiqueta | Elementos | Tipo de salida |
| --- | --- | --- |
| `leisure=playground` | 20 (19 ways cerrados + 1 nodo) | `slide`, `swing`, `climber`, `seesaw` |
| `amenity=fountain` | 8 (4 nodos + 4 ways) | `fountain` |
| `historic=memorial` o `monument` | 33 | `bust` |
| `man_made=obelisk` | 1 | `obelisk` |
| `historic=wayside_cross` | 3 | `cross` |
| `leisure=fitness_station` | 1 | `gym` |

Un elemento, una categoría. El way 1273979359 tiene `historic=memorial` y `man_made=obelisk`; cuenta solo como obelisco. Por eso los bustos son 33 y no 34. Total de filas: 126 (80 juegos + 8 fuentes + 33 bustos + 1 obelisco + 3 cruces + 1 aparato).

Nodos usan su coordenada OSM. Ways usan el centroide del polígono. En este extracto el centroide cae dentro de cada way usado. Si no cayera, el script usaría `representative_point`.

`heading` es grados desde el norte, en sentido horario. Si el elemento trae `direction` numérico, se usa ese valor (dos placas: 270 y 190). Si no, el punto queda en 0. No se inventa un frente medido.

## Juegos: representativos

OSM no trae inventario de juegos. Cada playground recibe cuatro piezas genéricas: resbaladilla, columpio, trepador y subibaja. No son el equipo real del parque.

Huellas usadas solo para sentarlos, en metros, largo a lo largo del eje y ancho cruzado:

| Pieza | Huella |
| --- | --- |
| `slide` | 3.2 x 0.8 |
| `swing` | 1.9 x 2.5 |
| `climber` | 1.7 x 1.7 |
| `seesaw` | 2.8 x 0.6 |

El eje es el lado largo del polígono, no un rumbo levantado. Las cuatro anclas quedan dentro del polígono y sus huellas no se solapan cuando el polígono alcanza. 18 de 19 ways caben a escala 1. El way 1341218057 (unos 5.1 x 7.5 m) se sentó a 0.85 de esa huella para que las anclas sigan dentro. La malla dibujada no se encoge: en ese parque el dibujo puede asomar del polígono.

El nodo 11002825939 no tiene polígono. Las cuatro piezas forman un cuadro de 1.2 m al este y al norte del nodo. Ese desfase es representativo, no una posición medida. Quedan a menos de 2 m del nodo y separadas entre sí.

## Otras mallas: representativas, salvo la altura del obelisco

`src/parkPropsGeometry.ts` funde cada tipo en una sola geometría con color por vértice, base en `y=0`, menos de 400 triángulos.

| Tipo | Qué se dibuja | Medida |
| --- | --- | --- |
| `slide` | escalera, plataforma, rampa roja | 3.2 m, representativa |
| `swing` | marco y dos asientos | 2.5 m de ancho, representativa |
| `climber` | cuatro postes y barrotes | 1.7 m, representativa |
| `seesaw` | tabla y fulcro | 2.8 m, representativa |
| `fountain` | tres tazas y discos de agua | radio 1.2 m, representativa. Los ways de fuente no escalan la malla |
| `bust` | peana y cabeza genérica | 1.78 m, representativa. No es el retrato de la persona nombrada. Placas, estelas y estatuas comparten esta malla porque el encargo pide una peana, no un catálogo de `memorial=*` |
| `obelisk` | fuste y pirámide | alto 12.5 m, tag `height` del way 1273979359. El ancho no está en OSM y es representativo |
| `cross` | cruz de camino | 2.2 m, representativa. Sin tag de altura |
| `gym` | aparato de barras, asiento y banca | representativo. El way 1525895937 es `fitness_station=box`, un área, no un inventario. Un aparato en el centroide marca el sitio |

Colores de juegos: rojo, amarillo, azul, verde, naranja. No hay animación.

## Render (`src/parkProps.ts`)

- `ParkProps3DLayer(map, MercatorCoordinate)` y `setMode3D(boolean)`.
- Una `InstancedMesh` por tipo (9) y un solo `MeshLambertMaterial` con `vertexColors`. No hay `MeshStandardMaterial`. Como máximo 9 draw calls.
- Visible con la capa lista, modo 3D y `zoom >= 16.5`.
- Elevación con `queryTerrainElevation` en `idle` y `terrain`. Si el offset no cambia más de 0.05 m, no hay `triggerRepaint`. `render` no pide repintado ni asigna matrices nuevas.
- Objetos estáticos. Sin `requestAnimationFrame` y sin bucle de repintado.
- URL relativa `data/parque.json`, sin `force-cache`.

## Instalación

`installParkProps(map)` es idempotente (una promesa por mapa), inserta la capa antes de las etiquetas y vuelve a ordenarla en `styledata`. `ensureParkPropsLayerOrder` y `parkPropsLayerFrom` quedan exportados para que el coordinador cablee `setMode3D` sin tocar `map.ts`. También se puede construir `new ParkProps3DLayer(map, MercatorCoordinate)` y llamar `setMode3D`.
