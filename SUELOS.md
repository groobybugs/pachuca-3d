# SUELOS.md · Estacionamientos, plazas, agua y juegos en Pachuca

Superficies de suelo urbano construidas **offline** a partir de OpenStreetMap, con líneas de cajón y carriles representativos documentados abajo.

## Archivos

- `pipeline/build_ground.py`: pipeline offline y generador Pillow de texturas.
- `public/data/suelos.geojson`: FeatureCollection final (~144.3 KB gzip; límite < 150 KB).
- `src/ground.ts`: exporta `installGround(map)`, `ensureGroundLayerOrder(map)`, `groundLayerDefinitions()` y constantes `GROUND_*`.
- `pipeline/textures/ground_asphalt.png`, `ground_paving.png`, `ground_rubber.png`: texturas originales sin costuras (seamless) de **256×256 px RGB** hechas con **Pillow** (`ground_asphalt`: grano asfáltico con ruido periódico FFT; `ground_paving`: losas cálidas de piedra 16×8 texels escalonadas con rejilla periódica; `ground_rubber`: caucho terracota suave con motas/puntos de colores dibujados con envoltura de bordes ±256 px).
- `tests/ground.test.ts`: pruebas de geometría válida, conteos por kind contra OSM, stalls dentro de lotes y fuera de edificios de `city.pmtiles`, orden de capas en el estilo real y `installGround` idempotente.

## Fuente y licencia (datos reales, sin red)

- Entrada: `pipeline/source/osm_lugares.json` (Overpass `out tags geom`, **OpenStreetMap contributors**, licencia **ODbL-1.0**).
- Base OSM (`osm3s.timestamp_osm_base`): `2026-12-25T02:54:49Z`. Atribución incluida en `suelos.geojson` (`attribution`, `license: "ODbL-1.0"`) y en el source de MapLibre (`GROUND_SOURCE_ATTRIBUTION`).
- Edificios para exclusión de stalls: capa `buildings` z16 de `public/data/city.pmtiles` (misma decodificación local métrica que `pipeline/build_green.py`, índice `STRtree`).

## Qué es dato real y qué reglas de selección se usan

Coordenadas geográficas reales de OSM; ningún nombre, lugar ni posición inventada. Cada polígono conserva `osm_id` (id del way OSM) y `kind` en `properties`:

| `kind` | Regla OSM (ways cerrados con geometría) | Cantidad |
| --- | --- | --- |
| `parking` | `amenity=parking` (se excluye `parking=underground`: 1 way subterráneo, no superficie) | 399 |
| `square` | `place=square` | 8 |
| `playground` | `leisure=playground` | 19 |
| `water` | `natural=water` | 44 |
| `pool` | `leisure=swimming_pool` o `amenity=swimming_pool` | 2 |
| `track` | `leisure=track` con deporte de atletismo (`sport` vacío, `running` o `athletics`; excluye `cycling` y `horse_racing`) | 11 |

Prioridad de clasificación por way: `pool` → `water` → `parking` → `square` → `playground` → `track` (un way = un `kind`, sin duplicados de `osm_id`).

Límites de los datos de entrada, documentados sin invención:

- Las **relaciones multipolígono** del extracto `out tags geom` no traen `members` ni geometría de miembros (solo `bounds` y `tags`), por eso no se reconstruyen: se omiten 10 relaciones con tags objetivo y se registran en `metadata.dropped.relation_without_member_geometry`.
- Los **nodes** (`amenity=parking`, `place=square`, `leisure=playground` sin geometría de polígono) no son superficies y se omiten (`node_not_polygon`).
- Las ways abiertas `leisure=track` (`sport=running`, fragmentos de líneas de carril sin `area`) no se convierten en polígonos rellenos (`open_track_way`: 10); los 11 lazos cerrados de atletismo sí forman bandas de pista.

### Geometría

- Proyección local métrica equirrectangular (`KX = 111320·cos(20.1175°)`, `KY = 110540`) alrededor de `(-98.7525, 20.1175)`.
- Reparación puntual con `make_valid` y conservación del polígono mayor si un `MultiPolygon` surge de autointersección previa.
- **Simplificación `0.4 m`** (`simplify(0.4, preserve_topology=True)`) y **redondeo a 6 decimales** lon/lat. Cada anillo queda cerrado con ≥4 posiciones; validez verificada también tras redondear (`shapely.is_valid`, sin auto-intersecciones en `tests/ground.test.ts`).
- Tamaño comprimido verificado en build y test con `gzip -9`: **144,278 B** (< 150,000 B y < 150 KiB).

## Elementos representativos (NO medidos en campo)

### Líneas de cajón de estacionamiento (`kind=stall`, `LineString`)

- **Son representativas, no levantamientos de pintura existente**: OSM no mapea la mayoría de las rayas individuales. `metadata.representative.stall` también lo declara dentro del GeoJSON.
- Módulo **2.5 m × 5 m**: cada segmento mide **5.0 m** antes de redondear y las rayas paralelas se espacian **2.5 m** (ancho de cajón). Tras el redondeo a 6 decimales (paso ~0.105 m en longitud), la longitud medida en lon/lat queda en ~4.86–5.13 m.
- **Orientación**: cada segmento es **paralelo a la arista más larga** del rectángulo envolvente orientado de área mínima del polígono del estacionamiento (lado mayor del OBB del casco convexo).
- **Filas**: paso de fila de **11.0 m** = 5.0 m de fondo de cajón + **6.0 m de pasillo de circulación representativo** (ancho de pasillo no medido; valor convencional documentado).
- **Dónde se generan**: solo en polígonos `parking` con área **> 300 m²** que no tengan `parking=multi-storey` ni tag `building` (estructuras cubiertas).
- **Estrictamente dentro del polígono**: `poly.contains(line)` sobre las coordenadas finales redondeadas y distancia a cualquier borde/hoyo **≥ 0.25 m** (la prueba TS verifica interior estricto sin tocar ningún segmento de los anillos).
- **Nunca sobre edificios**: descartadas si `line.distance(edificio) < 0.35 m` para cualquier huella `buildings` de `city.pmtiles` z16. La prueba TS verifica cero intersección con aristas de huellas y punto medio fuera de ellas.
- **Límites**: **máximo 12,000 segmentos** y presupuesto gzip < 150 KB. Se seleccionan en **round-robin por lote** (orden `osm_id` ascendente) para repartir cobertura por toda la ciudad y no llenar solo los lotes más grandes; se recorta la cola determinísticamente si se supera 145 KB gzip. Resultado actual: **4,918 segmentos `stall`** (máximo permitido respetado con holgura).

### Pistas de atletismo (`kind=track` y `kind=track_lane`)

- Las ways `leisure=track` con `area=yes` serían superficies directas; en este extracto las 11 pistas atléticas cerradas son **lazos centrales** sin `area=yes`. Rellenar el lazo pintaría también el campo interior, así que se construye una **banda anular** con `buffer(4.2 m)` alrededor del lazo OSM (`TRACK_HALF_WIDTH_M = 4.2`, **semiancho representativo** de 8.4 m totales porque OSM no trae tag `width`), conservando el interior como hoyo del polígono y simplificando a 0.4 m.
- `kind=track_lane` (**LineStrings adicionales, 61 en total**) dibuja **líneas divisorias de carril representativas**: offsets de `±1.4 m`, `±2.8 m` y `0 m` respecto al lazo central OSM, recortados a ≥0.5 m dentro de la banda de pista y verificados estrictamente dentro del polígono redondeado.

## Estilos y capas en `src/ground.ts` (`installGround(map)`)

Sigue el patrón de `src/green.ts`: promesa memoizada en el mapa (idempotente en llamadas repetidas y en `style ready`/`load`), una sola escucha de `styledata` con `queueMicrotask` y manejo seguro durante transiciones de estilo, URLs **relativas** (`data/suelos.geojson`, `textures/ground_asphalt.png`, `textures/ground_paving.png`, `textures/ground_rubber.png`) y `fetch(url)` **sin `force-cache`**. No se editan `map.ts`, `main.ts`, `style.ts` ni `index.html`: el coordinador conecta `installGround(map)`.

- **Orden de capas**: todo el grupo `GROUND_LAYER_IDS` (12 capas contiguas) se inserta antes del primer ancla vial presente (`roads-path`, que en `style.ts` está inmediatamente después de `parks-outline`), con `ensureGroundLayerOrder` para reordenar si el estilo cambia. Así queda **por encima de parques (`parks-fill*`, `parks-outline`) y por debajo de todas las vialidades (`roads-*`) y de edificios (`buildings-3d`) y etiquetas**.
- **Parking**: relleno asfalto `#53565a` + patrón `ground_asphalt.png` desde z15; `ground-stall-lines` con `minzoom: 17`, color `#f2eee2`.
- **Square**: base piedra `#d6c6a6` + patrón de losas cálidas `ground_paving.png` desde z14 (`fill-pattern`).
- **Water**: azul verde natural `#4e9f98` + borde más claro `ground-water-edge` en `#9adad1` (luminancia mayor comprobada en test).
- **Pool**: turquesa `#38cfc2`.
- **Playground**: terracota de caucho suave `#ce7b5f` + patrón `ground_rubber.png` con puntos de colores desde z14.
- **Track**: rojo ladrillo `#b54f3a` (`fill`) + líneas de carril `track_lane` color crema `#f3ecdc` desde z15 (`line`).
- Texturas registradas con `pixelRatio: 2` (`GROUND_TEXTURE_PIXEL_RATIO`) para repetición nítida de 128 CSS px.

## Comandos de verificación

```sh
python3 -B pipeline/build_ground.py
pnpm test
pnpm exec tsc --noEmit
```
