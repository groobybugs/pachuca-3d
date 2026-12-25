# Aeropuerto en el suelo (`airportGround`)

Pista, plataforma, rodajes, helipads y señalética pintada del **Aeropuerto Nacional Ing. Juan Guillermo Villasana** (`MMPC`, Pachuca) sobre datos reales de OpenStreetMap.

- **Fuente única (offline):** `pipeline/source/osm_aeropuerto.json` (Overpass `out tags geom`, © OpenStreetMap contributors, ODbL 1.0).
- **Salida GeoJSON:** `public/data/aeropuerto.geojson` (solo `Polygon`, `properties` con únicamente `"kind"`, 6 decimales, **9,914 bytes gzip** < 25 KB).
- **Capa TS:** `src/airportGround.ts` (`installAirport(map)`), máximo 5 capas `fill` planas, sin texturas, sin `symbol`, sin `line`.
- **Pruebas:** `tests/airportGround.test.ts`.

## Construcción offline

```sh
python3 -B pipeline/build_airport.py
```

Todo se calcula en metros locales (`LON0 = -98.7825`, `LAT0 = 20.0765`, `KX = 111320·cos(LAT0)`, `KY = 110540`) y se convierte a lon/lat al final, redondeando a 6 decimales y reconstruyendo cada polígono desde los anillos ya redondeados para garantizar validez y contención.

## Qué sale del OSM real (posiciones y conteos medidos del archivo)

| kind | Origen real en `osm_aeropuerto.json` | Cantidad de features |
| --- | --- | --- |
| `field` | Way aeródromo `100215707` ("Aeropuerto Nacional Ing. Juan Guillermo Villasana") | 1 |
| `runway` | Way pista `100215688` (`ref=03/21`, `width=25`, `surface=asphalt`): línea central con buffer a **25 m** de ancho total (semiancho 12.5 m, extremos planos) | 1 |
| `apron` | Way `685597777` (`aeroway=apron`) | 1 |
| `taxiway` | Líneas centrales de todos los ways `aeroway=taxiway` con buffer a **7.5 m** de ancho total (3.75 m semiancho) y unión shapely (`unary_union`) | 1 (polígono conectado) |
| `pad` | 4 polígonos de helipad (`685586805`, `685586806`, `685586807`, `653267181`) + 2 nodos `6031605733`, `6031605734` convertidos en círculos de **14 m de diámetro** (radio 7 m, representativo para nodos puntuales). Se omite la helipad de azotea | 6 |
| `mark` | Señalética blanca de pista (detalle abajo), toda estrictamente dentro del polígono `runway` | 65 |
| `taxiline` | Líneas centrales amarillas de rodaje de **0.4 m** de ancho (semiancho 0.2 m), unidas con shapely | 1 |
| `padmark` | Anillo blanco (con hueco interior) y letra `H` por cada pad (2 por pad) | 12 |

### Datos de la fuente que conviene conocer

- **Largo de pista (`length=2200` vs línea central dibujada):** el way `100215688` trae etiqueta `length=2200`, pero sus 6 vértices dibujados miden **2307.03 m** en metros locales (2315.66 m geodésicos haversine), separación 4.86 % mayor que la etiqueta. Siguiendo el paso 1 literal (*centre line buffered to 25 m*), el polígono `runway` es el buffer de la línea central OSM real: su longitud medida por OBB es 2307.14 m, es decir **0.005 %** respecto a la línea central OSM (bien dentro del 2 %), y su ancho es 25.06 m tras el redondeo a 6 decimales. No se estiró ni recortó la geometría OSM para no mover umbrales reales.
- **Rodajes:** el archivo contiene **19** ways con `aeroway=taxiway` (18 principales más el conector corto `685588044`). Se procesan los 19 de la fuente real.
- **Helipads fuera del recinto y en azotea:** `653267181` está al SO fuera del polígono del aeródromo; es un helipad terrestre real del OSM y se incluye como `pad`. La way `824694248` ("Vía Dorada", `height=81`, azotea) se excluye. Total: 7 helipads en fuente (5 ways + 2 nodos) menos 1 de azotea = **6 `pad`**. Los nodos puntuales no traen diámetro medido, por eso 14 m de diámetro se documenta como dimensión representativa indicada en el brief.
- **Hangares y `holding_position`:** las 13 hangares OSM ya llegan como edificios 3D de las teselas de ciudad y no forman parte de los kinds pedidos; los 3 nodos `aeroway=holding_position` tampoco generan un kind propio (un goal, sin features extra).

## Señalética `mark` (dimensiones del brief vs representativas)

**Exactas según brief:**
- Línea central discontinua: **30 m de trazo, 20 m de hueco, 0.9 m de ancho**, centrada en el eje y simétrica respecto al punto medio de la pista (43 trazos, paso de 50 m verificado en tests).
- Dos líneas de borde continuas.

**Representativas (maquetación estándar tipo OACI, no medidas en OSM; documentadas, no presentadas como medición):**
- Líneas de borde de 0.9 m de ancho centradas a `|t| = 10.6 m` (borde exterior a 11.05 m, a 1.45 m del borde de pista de 12.5 m).
- Barras de umbral: 6 barras por cabecera (3 por lado del eje), de 1.8 m de ancho por 30 m de largo, desde 6 m hasta 36 m del extremo de pista, ocupando `|t|` en `[1.8, 9.6]` m.
- Numerales `03` y `21` en bloque sobre retícula de 3×5 celdas de 1.7 m (glifo de 5.1 × 8.5 m, hueco entre dígitos 3.6 m, ancho total del par 13.8 m), centro a 52.25 m de la cabecera (ocupan `s` en `[48.0, 56.5]` m). Cada dígito es una unión de celdas rectangular simple; `'0'` tiene un anillo interior rectangular válido. Los polígonos resultantes no se solapan entre sí.
- Bloques de `aiming point`: pares de rectángulos de 40 × 4.5 m a 300 m de cada cabecera, con borde interior a 3.0 m del eje (`|t|` en `[3.0, 7.5]` m), sin tocar trazos centrales.

### Dirección de lectura de `03` y `21`

El extremo SO (`P0`, primer vértice del way `100215688`) corresponde a la cabecera **03** y el NE a la **21** (rumbo verdadero aproximado 33.9°, coherente con `ref=03/21`).

- Para aterrizar en **03** el piloto vuela hacia el NE (`d = +u`): la parte superior de los dígitos apunta a lo largo de `d` (hacia el interior de pista) y el avance izquierda → derecha sigue `right = (d_y, -d_x)` (la mano derecha del piloto). Así `'0'` queda a la izquierda del piloto y `'3'` a la derecha.
- Para aterrizar en **21** el piloto vuela hacia el SO (`d = -u`): la parte superior de los dígitos apunta a lo largo de `-u` (hacia el interior de pista desde el umbral NE) y el avance izquierda → derecha sigue `right` correspondiente, de modo que `'2'` queda a la izquierda del piloto y `'1'` a la derecha.

El test verifica esto de forma independiente muestreando una grilla de puntos contra el mapa de bits esperado de `03` y `21`: rotar 180°, reflejar o intercambiar dígitos haría fallar el test. Todos los `mark` se recortan además contra `runway_redondeado.buffer(-0.15)` y se comprueba que cada vértice quede en el interior estricto de `runway`.

## Capas en `src/airportGround.ts` (colores planos representativos)

Los colores son planos y decorativos (no mediciones de material):

| Capa | Kinds | `minzoom` | `fill-color` |
| --- | --- | --- | --- |
| `airport-field-fill` | `field` | 11 | `#8c987e` (verde grisáceo de campo de aviación) |
| `airport-apron-taxiway-fill` | `apron`, `taxiway`, `pad` | 11 | `#7f8287` (gris medio de pavimento/plataforma) |
| `airport-runway-fill` | `runway` | 11 | `#5f6267` (gris asfalto más oscuro, pista legible a z13.5) |
| `airport-taxiline-fill` | `taxiline` | 14 | `#e8c326` (amarillo de eje de rodaje) |
| `airport-mark-fill` | `mark`, `padmark` | 14 | `#f5f5f2` (blanco de marcas y H/anillos) |

Las superficies se ven desde z11 (por tanto a z13.5); las marcas finas entran en z14 según el `minzoom` explícito pedido para markings.

## Orden e idempotencia (handoff al coordinador)

- Patrón idéntico a `src/ground.ts` y `src/green.ts`: promesa cacheada en el mapa (`p1 === p2`), un solo `addSource` y un solo `addLayer` por capa, `fetch` a URL relativa `'data/aeropuerto.geojson'` sin `force-cache`, reintento posible si falla la descarga, listener `styledata` único con `ensureAirportLayerOrder`.
- `ensureAirportLayerOrder(map)` coloca las 5 capas **contiguas y en orden canónico**, **inmediatamente encima de la última capa presente de `GROUND_LAYER_IDS`** de `src/ground.ts` (índice de la primera capa airport = índice de la última de ground + 1, sin ninguna capa `symbol` ni de otro tipo entre ambas, evitando el overflow del pool render-to-texture de MapLibre) y **por debajo de todas las capas de carreteras** (`roads-path`, etc.) y de `buildings-3d`.
- No se editaron `src/map.ts`, `src/main.ts`, `src/style.ts` ni `index.html`. Para conectarlo, el coordinador importa `installAirport` desde `./airportGround` y ejecuta `void installAirport(map)` después de `installGround(map)` (por ejemplo junto a la llamada de `installGreen` en `src/map.ts`).

## Verificación local

- `python` builder: `aeropuerto.geojson` 56,582 B crudos, **9,914 B gzip** (< 25 KB), todas las geometrías válidas en lon/lat y en metros locales.
- `pnpm exec tsc --noEmit`: exit 0.
- `pnpm test`: exit 0 (21 archivos, 227 tests; incluye los 10 tests nuevos de `tests/airportGround.test.ts`).
