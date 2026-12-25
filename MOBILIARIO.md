# Mobiliario urbano 3D

Capa MapLibre `Furniture3DLayer` (`id: 'furniture-3d'`, `renderingMode: '3d'`) que dibuja mobiliario low poly en nodos reales de OpenStreetMap.

## Datos reales

- Fuente: `pipeline/source/osm_lugares.json`, Overpass `out tags geom`, © OpenStreetMap contributors, ODbL. `timestamp_osm_base`: `2026-12-25T02:54:49Z`.
- Salida: `public/data/mobiliario.json`, array compacto `[[type, lng, lat, heading], ...]` en el orden de los nodos de la fuente.
- Solo nodos. Este extracto también tiene ways (`historic=monument` 2, `historic=memorial` 9, `amenity=fountain` 4). No se convierten en centroides ni se agregan puntos.
- Conteos de nodos: `traffic_signals` 265, `bus_stop` 342, `street_lamp` 18, `bench` 6, `fountain` 4, `memorial` 22, `monument` 1. Total 658. No se inventan lámparas ni paradas que OSM no trae.

`pipeline/build_furniture.py` lee `public/data/city.pmtiles` (z16, capas `roads` y `buildings`) sin red.

## Rumbo y desplazamiento

- `heading` es el rumbo de la tangente de la vialidad z16 más cercana, grados desde el norte en sentido horario.
- Semáforos y paradas se mueven al borde de esa vialidad, como máximo 6 m en el marco local del generador. El ancho medio por clase (`primary` 5.0 m, `residential` 2.4 m, `footway` 0.9 m, etc.) es una suposición de carril, no un ancho medido. Si el nodo ya está sobre el eje, el lado por defecto es el derecho del sentido de la línea (tráfico por la derecha). Si el borde cae dentro de un edificio, se prueba el otro lado y un deslizamiento a lo largo de la vía, siempre con el tope de 6 m.
- Ningún punto de salida queda dentro de una huella `buildings` de `city.pmtiles` (margen 0.6 m al colocar, verificado a 0.05 m). Si el nodo OSM ya cae dentro de una huella, se aparta al claro más cercano. Ese escape puede pasar de 6 m: el tope de 6 m es el del borde de la vía, no el de salir de un edificio. En esta corrida, 8 memoriales, 1 monumento y 1 luminaria se apartaron (máximo unos 22 m). Bancas y fuentes quedaron en su coordenada OSM.

## Geometría representativa

`src/furnitureGeometry.ts` no usa alturas ni anchos medidos: los nodos no traen dimensiones fiables. Las medidas siguientes son de representación, no un levantamiento.

| Tipo | Malla | Medida representativa |
| --- | --- | --- |
| `traffic_signals` | poste, brazo, lentes rojo / ámbar / verde | poste 4.2 m |
| `bus_stop` | techo, banca, letrero | ancho 3.1 m, techo a 2.32 m |
| `street_lamp` | poste y luminaria | poste 5.7 m |
| `bench` | asiento, respaldo, patas | largo 1.8 m, asiento a 0.45 m |
| `fountain` | taza y disco de agua azul | radio 1.15 m |
| `memorial`, `monument` | la misma peana de piedra | peana hasta 2.06 m |

Cada malla queda bajo 260 triángulos, en metros, con la base en `y=0` y color por vértice. `monument` comparte la peana de `memorial` porque el encargo pide una peana, no dos monumentos medidos.

## Render (`src/furniture.ts`)

- Una `InstancedMesh` por tipo. Three se carga con `import('three')` dentro de `ensureLoaded`; el módulo no importa `three` como valor.
- Visible con la capa lista, modo 3D y `zoom >= 16.5`.
- Solo piezas a 900 m o menos del centro de la cámara. La selección se rellena cuando ese centro se mueve más de 100 m, o al activar la capa. `render` no asigna matrices ni vectores nuevos: reutiliza los buffers creados al cargar.
- Elevación: `map.queryTerrainElevation`, origen Mercator local y la misma composición de matriz que `src/vegetation.ts` (`rotX` de 90°, escala con Y negada, `mainMatrix` de MapLibre). El offset se refresca en `idle` / `terrain` si cambia más de 0.05 m.
- URL relativa `data/mobiliario.json`, sin `force-cache`.

## Instalación

`installFurniture(map)` es idempotente (una promesa por mapa), inserta la capa antes de las etiquetas y vuelve a ordenarla en `styledata`. `ensureFurnitureLayerOrder` y `furnitureLayerFrom` quedan exportados para que el coordinador cablee `setMode3D` sin tocar `map.ts`. También se puede construir `new Furniture3DLayer(map, MercatorCoordinate)` y llamar `setMode3D` como en la vegetación.

## Pruebas

`tests/furniture.test.ts` compara conteos y orden contra `osm_lugares.json`, exige que ningún punto caiga dentro de `buildings` en `city.pmtiles`, y revisa el presupuesto de triángulos y la base en `y=0`.

## Nada encima de nada

`pipeline/clearance.py` lee edificios y asfalto de `city.pmtiles` tal como se dibujan. Semáforos y paradas se ponen en la orilla de su calle y, si ahí pasa otra, en el hueco libre más cercano (14 m como máximo; si no hay, se omiten). `pipeline/check_placement.py` falla si algo queda dentro de un edificio o sobre el asfalto; `tests/placement.test.ts` repite la revisión contra las calles.
