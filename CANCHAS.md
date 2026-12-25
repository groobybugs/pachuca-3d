# Canchas de Pachuca

Marcas blancas y props 3D de las canchas `leisure=pitch` de
`pipeline/source/osm_verde.json` (Overpass, ODbL, OpenStreetMap contributors, base
`2026-12-25T02:32:40Z`). Sin red. Generador:
`python3 -B pipeline/build_courts.py`.

## Archivos

- `public/data/canchas.json`: `lines` (polilíneas `[lng, lat]`) y `props`
  (`["goal"|"hoop", lng, lat, heading]`). Heading en grados, sentido horario desde el norte.
  Unos 42 KB gzip, bajo el tope de 120 KB.
- `src/courts.ts`: `installCourts(map)` y `CourtProps3DLayer`.
- `tests/courts.test.ts`: marcas dentro del polígono (0.3 m), porterías en ambos extremos, conteos por deporte.

## Qué es real y qué es representativo

El borde de cada cancha es el anillo OSM, sin mover vértices. No hay nodos de portería,
aro ni cotas de pintura en el extracto. El trazado interior y los props son
representativos: proporciones de reglamento escaladas al largo y ancho reales de esa
cancha (rectángulo mínimo rotado) y recortadas al polígono. No son medidas de campo.

Una cancha es aproximadamente rectangular si el área del polígono supera 0.8 veces el
rectángulo mínimo rotado. Si no lo es, o si el deporte no está en la lista, solo lleva borde.

| deporte | canchas | trazado si es rectangular | props |
|---|---:|---|---|
| soccer | 58 | borde, mediocampo, círculo central, áreas grande y chica | portería en cada extremo (116) |
| basketball | 97 | borde, mediocampo, círculo, zonas | aro en cada extremo (194) |
| tennis | 40 | borde, red, líneas de servicio | ninguno |
| volleyball | 1 | borde, red, líneas de ataque (como líneas de servicio) | ninguno |
| futsal | 4 | solo borde (no está en la lista de trazado) | portería en cada extremo (8) |
| sin sport, skateboard, baseball, padel, beachvolleyball, badminton, chess | 55 | solo borde | ninguno |

Proporciones representativas usadas al escalar: fútbol 105 x 68 m (círculo 9.15 m, área 16.5 x 40.32 m, área chica 5.5 x 18.32 m); básquetbol 28 x 15 m (círculo 1.8 m, zona 5.8 x 4.9 m); tenis 23.77 x 10.97 m (servicio a 6.40 m, ancho de singles 8.23 m); voleibol 18 m con líneas a 3 m de la red. La portería 3D mide 7.32 x 2.44 m y el aro está a 3.05 m; ambos son modelos genéricos, no un levantamiento.

## Capas

`installCourts` es idempotente, pide `data/canchas.json` con URL relativa y sin `force-cache`, y dibuja una capa de línea blanca desde zoom 16. El grosor es unos 0.12 m con mínimo de 1 px. Queda encima de `green-pitch-*` y debajo de vialidades y edificios.

`CourtProps3DLayer` es una capa custom de MapLibre. `setMode3D` la enciende o apaga. Dibuja porterías y aros como dos `InstancedMesh` (como mucho 2 draw calls) desde zoom 16.5 y solo a menos de 900 m del centro de la cámara. El renderer, la elevación de terreno y la matriz siguen la técnica de `src/vegetation.ts`. `three` entra solo con `import('three')`.

## Nada encima de nada

`pipeline/clearance.py` lee edificios y asfalto de `city.pmtiles` tal como se dibujan. De las 319 canchas, 73 tienen más de 35 % bajo un edificio (techadas o construidas después de mapearse) y no se pintan; 58 se recortan y 7 se quedan sin porterías ni canastas porque no caben. Quedan 146 porterías y 168 canastas. `pipeline/check_placement.py` falla si algo queda dentro de un edificio o sobre el asfalto; `tests/placement.test.ts` repite la revisión contra las calles.
