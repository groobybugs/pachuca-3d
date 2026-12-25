# SUPERFICIES.md · Áreas verdes y superficies de suelo como teselas vectoriales

## Objetivo
El navegador ya no descarga los archivos completos `verde.geojson` (~596 KB) ni `suelos.geojson` (~550 KB).
Ambas capas leen solo las teselas visibles del archivo vectorial compartido `public/data/superficies.pmtiles` (capas `verde` y `suelos`).

## Archivos fuente (no servidos al navegador)
- `pipeline/data/verde.geojson` (movido desde `public/data/verde.geojson`, datos reales OSM ODbL).
- `pipeline/data/suelos.geojson` (movido desde `public/data/suelos.geojson`, polígonos OSM y líneas representativas documentadas en `suelos.geojson`).

`pipeline/build_green.py` y `pipeline/build_ground.py` escriben ahora sus `OUT_GEOJSON` en `pipeline/data/`.
Los tests (`tests/green.test.ts`, `tests/ground.test.ts`, `tests/surfaces.test.ts`) siguen validando íntegramente esos archivos fuente, sin relajar ninguna aserción. `pipeline/build_green.py` y `pipeline/build_ground.py` siguen siendo la vía de regeneración de los GeoJSON fuente; no se ejecutaron en este cambio para conservar intactos los datos verificados.

## Construcción de `public/data/superficies.pmtiles`
Script: `pipeline/build_surfaces.py` (offline, sin red). Usa las mismas librerías que `pipeline/build_tiles.py`: `mapbox_vector_tile`, `pmtiles.writer.Writer`, `pmtiles.tile` (`Compression.GZIP`, `TileType.MVT`, `zxy_to_tileid`), `gzip`, `mercantile` y `shapely`.

- **Formato**: PMTiles v3, MVT (`TileType.MVT`), compresión gzip (`Compression.GZIP`, `compresslevel=6`, `mtime=0`), orden Hilbert (`zxy_to_tileid`).
- **Capas**: `verde` (polígonos de `verde.geojson`) y `suelos` (polígonos de `suelos.geojson` más líneas `track_lane` donde aplica el zoom).
- **Zooms**: `12` a `16` (`min_zoom=12`, `max_zoom=16`).
- **Extent**: `4096`. Las geometrías se recortan (`intersection`) al cuadro de la tesela expandido por un **buffer de 64 unidades** (`64/4096` del ancho/alto de tesela en cada eje) y se cuantizan con `quantize_bounds` de la tesela sin buffer, por lo que las coordenadas recortadas caen en `[-64, 4160]`.
- **Simplificación solo bajo zoom 15**: tolerancia `span_x * k / 4096` con `k = 3.0` (z12), `2.0` (z13), `1.0` (z14), `preserve_topology=True`. En **z15 y z16 no se simplifica**; solo recorte y cuantización entera del extent 4096.
- **Propiedades**: únicamente `kind` y `sport` (esta última solo cuando existe en la fuente y no es nula, preservando la semántica de `['has', 'sport']` de los filtros de canchas). Sin `name`, `osm_id` ni otros campos.

### Omisión por zoom mínimo del estilo
Se omite de las teselas de zoom `z < N` todo `kind` dibujado solo desde zoom `N` en `src/green.ts` / `src/ground.ts`:
- `track_lane`: `ground-track-lane-lines` tiene `minzoom: 15` -> presente en `suelos` en z15 y z16; omitido en z12, z13 y z14.
- `stall`: `ground-stall-lines` tiene `minzoom: GROUND_STALL_MINZOOM = 17` -> dibujado solo desde z17; como el archivo cubre z12..16, se omite en todas las teselas del archivo (sus líneas representativas siguen en `pipeline/data/suelos.geojson` para los tests).
- Todos los demás `kind` (`grass`, `garden`, `scrub`, `cemetery`, `woods`, `pitch`, `water`, `pool`, `track`, `playground`, `square`, `parking`) tienen una capa `fill` sin `minzoom` (dibujada en todos los zooms) -> incluidos desde z12 hasta z16.

### Tamaños medidos reales
Salida de `python3 -B pipeline/build_surfaces.py`:
- Teselas escritas: `508` (`{"12": 8, "13": 13, "14": 35, "15": 107, "16": 345}`), sin teselas vacías.
- Tamaño total del archivo `.pmtiles`: `364039` bytes.
- Mayor tesela gzip del archivo: **z12 x924 y1814 = 27188 bytes (26.55 KiB)** (MVT sin comprimir: 51940 bytes), por debajo del límite de **40 KB (`40000` bytes)**.
- Mayor tesela gzip por zoom: z12 `27188` B, z13 `13318` B, z14 `7453` B, z15 `4395` B, z16 `2142` B.

## Integración en el cliente (`src/green.ts` y `src/ground.ts`)
- Ambos módulos usan un único `source` vectorial compartido con id **`"superficies"`** (`GREEN_SOURCE` y `GROUND_SOURCE` valen `'superficies'`).
- El source se crea solo si `!map.getSource('superficies')` con:
  - `type: 'vector'`
  - `url`: construida igual que la source de `city.pmtiles` (`pmtiles://${pmtilesUrl}` con `pmtilesUrl = resolveLocalUrl('data/superficies.pmtiles', ...)`), por lo que usa el protocolo `pmtiles://` ya registrado por la app y URLs locales relativas al documento.
  - `maxzoom: 16`
  - `attribution`: la atribución OSM ODbL existente de cada módulo.
- Cada capa de `greenLayerDefinitions()` lleva `source: 'superficies'` y `'source-layer': 'verde'`. Cada capa de `groundLayerDefinitions()` lleva `source: 'superficies'` y `'source-layer': 'suelos'`.
- **Sin cambios visuales**: ids de capa (`GREEN_LAYER_IDS`, `GROUND_LAYER_IDS`), orden interno y anclas (`findAnchor`, `ensureGreenLayerOrder`, `ensureGroundLayerOrder`), `minzoom`, `filter`, `layout`, `paint`, imágenes y texturas son idénticos a antes.
- **Instalación idempotente sin GeoJSON**: `installGreen` e `installGround` conservan sus promesas memoizadas en el mapa (`__greenEnvironmentPromise`, `__groundSurfacesPromise`), sus banderas de escucha `styledata` separadas y el manejo seguro durante transiciones de estilo. Solo hacen `fetch` de texturas (`loadDrawable` con URLs relativas `textures/*.png` y sin `force-cache`); se eliminó el fetch y la opción `geojsonUrl` de `GreenInstallOptions`/`GroundInstallOptions`. Como ambos chequean `map.getSource('superficies')`, en conjunto agregan la source una sola vez.
- No se tocaron `map.ts`, `main.ts`, `style.ts` ni `index.html`: el coordinador conecta los exports existentes `installGreen(map)` e `installGround(map)` (que ya se llaman sin opciones en `map.ts` y `extras.ts`). La app registra el protocolo `pmtiles` (`map.ts` / `Protocol` de `pmtiles`), por lo que `superficies` funciona con el mismo registro.

## Verificación
- `tests/surfaces.test.ts` comprueba:
  - Los GeoJSON fuente están en `pipeline/data/` y ya no existen en `public/data/`; existe `public/data/superficies.pmtiles`.
  - Cabecera PMTiles (`minZoom` 12, `maxZoom` 16, MVT, gzip), capas presentes `verde` y `suelos`, propiedades limitadas a `kind`/`sport` y ninguna tesela almacenada supera `40000` bytes gzip (verificados los `numAddressedTiles` del archivo).
  - Cada feature poligonal con área mayor a 20 m² de ambos GeoJSON (más de 2000 polígonos reales) está presente en teselas z16 con el mismo `kind` y `sport`, comprobado con puntos interiores deterministas alejados del borde mediante unión de polígonos z16 decodificados.
  - `track_lane` ausente en z12..z14 y presente en z15..z16; `stall` ausente en z12..z16.
  - Instalaciones `installGreen` e `installGround` idempotentes sobre el mismo mapa: una sola llamada a `addSource`, cero peticiones GeoJSON, solo texturas relativas sin `force-cache`, `source-layer` correcto y orden de capas base y de ambos grupos intacto, incluso tras eventos `styledata`.
- Tests originales de `green.test.ts` y `ground.test.ts` mantienen todas sus aserciones de datos (geometría, áreas, bbox, decimales, conteos OSM, atribución, tamaños gzip de los GeoJSON fuente, árboles y stalls) y actualizan solo la ruta fuente y las expectativas del source/carga.

Comandos:
```sh
python3 -B pipeline/build_surfaces.py
pnpm exec tsc --noEmit
pnpm test
```
