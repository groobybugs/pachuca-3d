# Lugares reales de Pachuca (OpenStreetMap)

Capa de puntos de interés por categoría con icono y etiqueta para el atlas, construida **sin red** a partir de
`pipeline/source/osm_lugares.json` (Overpass `out tags geom`, OpenStreetMap contributors, licencia ODbL 1.0,
base OSM `2026-12-25T02:54:49Z`).

## Archivos

- `pipeline/build_places.py` — generador reproducible:
  `python3 -B pipeline/build_places.py`
- `public/data/lugares.json` — GeoJSON `FeatureCollection` de puntos (439 lugares, ~15 KB gzip, límite 60 KB).
  Atribución: `© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API`, licencia `ODbL-1.0`,
  `timestamp_osm_base: 2026-12-25T02:54:49Z`, `counts` por categoría y `total`.
- `src/places.ts` — `installPlaces(map, options?)`, `setPlacesVisible(map, visible)` y definiciones de capas.
- `tests/places.test.ts` — pruebas de ids únicos, nombres presentes/exactos, iconos por categoría, coordenadas
  dentro del bbox urbano, fusión a 120 m, conteos por categoría, tamaño gzip, orden de capas y visibilidad.

El coordinador (`map.ts` / `main.ts`) conecta `installPlaces` y `setPlacesVisible`; este trabajo no los modifica.

## Mapeo de tags OSM a categorías

Cada elemento OSM recibe **una sola** categoría siguiendo este orden de prioridad (gana la primera que coincide):

| `cat` | Tags OSM aceptados | Lugares en `lugares.json` |
|---|---|---:|
| `mall` | `shop=mall`, `shop=department_store` | 34 |
| `supermarket` | `shop=supermarket` | 23 |
| `market` | `amenity=marketplace` | 17 |
| `hospital` | `amenity=hospital` | 25 |
| `school` | `amenity=school` | 121 |
| `university` | `amenity=university`, `amenity=college` | 28 |
| `theatre` | `amenity=theatre`, `amenity=cinema` | 12 |
| `museum` | `tourism=museum` | 10 |
| `church` | `amenity=place_of_worship` | 37 |
| `stadium` | `leisure=stadium` | 3 |
| `square` | `place=square`; también `leisure=park` con nombre que contiene `plaza`, `jardín`/`jardin` o `zócalo`/`zocalo` | 14 |
| `government` | `amenity=townhall`, `amenity=courthouse`, `office=government` | 3 |
| `station` | `amenity=bus_station`, `railway=station`, `railway=halt`, `public_transport=station` | 3 |
| `fuel` | `amenity=fuel` (incluye sin `name`) | 46 |
| `monument` | `historic=monument`, `historic=memorial` | 32 |
| `hotel` | `tourism=hotel` | 28 |
| `library` | `amenity=library` | 3 |
| **Total** | | **439** |

`EXTRA_PLACES` agrega por id de OSM cinco lugares conocidos que estas reglas no reconocen: Macromural Palmitas,
Torre de Posgrado, Fototeca Nacional, Cajas Reales y Antiguo Palacio de Gobierno.

Notas de fidelidad a los datos reales:

- **Nombres exactos**: se conserva el string `name` de OSM tal cual (sin recortar, abreviar ni inventar).
- **Anónimos**: se descartan todos los lugares sin `name` **excepto `fuel`**. En `fuel` sin `name` se usa
  `brand` u `operator` cuando el tag existe (valor real de OSM); si tampoco existe, `name` recibe la etiqueta
  genérica de categoría **`Gasolinera`** (sustantivo común representativo de la categoría, **no** un nombre propio
  inventado; documentado aquí como texto genérico).
- **Posiciones**:
  - `node`: coordenadas exactas del nodo OSM.
  - `way`: punto interior garantizado (`representative_point` de Shapely sobre el polígono cerrado, reparado con
    `make_valid` si hace falta). Si el `way` no es polígono cerrado válido, punto medio de la `LineString`
    (`interpolate(0.5, normalized=True)`). Como último recurso, centro de `bounds`.
  - `relation`: en esta extracción `out tags geom` las relaciones solo incluyen `bounds` (sin `members` ni
    `geometry` de miembros); por tanto su posición es el **centro del bounding box** (`bounds` centro). Es una
    aproximación interior documentada, no un centroide calculado de polígonos de miembros.
  - Coordenadas redondeadas a 6 decimales (~0.11 m) y filtradas al bbox urbano `PILOT_BBOX` /
    `public/data/info.json`: `[-98.795, 20.05, -98.71, 20.155]`. Elementos clasificados fuera de ese bbox se omiten
    (103 candidatos; p. ej. `Ovnibus Station` y `Plaza de toros - Vicente Segura` quedan al sur del límite).
- **Duplicados**: se ordenan candidatos de forma determinista (`node` primero, luego `way`, luego `relation`, y
  `osm_id` ascendente) y se fusionan elementos con **mismo `name` y `cat` dentro de 120 m** (distancia haversine
  al representante ya conservado). Las gasolineras sin `name` real que usan la etiqueta genérica `Gasolinera`
  **no** se fusionan entre sí (evita unir estaciones distintas por compartir sustantivo común). Se fusionaron 7
  duplicados reales.
- **`rank` (representativo, no medido)**: entero único `1..N` asignado tras ordenar por prioridad cartográfica
  de categoría (`CATEGORY_PRIORITY`: hospitales, centros comerciales, estadios, plazas y museos primero, etc.),
  nombre y `osm_id`. Es un **orden de prioridad de etiquetado** para `symbol-sort-key` y colisión, **no** una
  medición ni relevancia estadística de OSM. `id` (`properties.id` y `Feature.id`) combina tipo y `osm_id` real
  (`n…`, `w…`, `r…`), por lo que es único.

## Iconos y etiquetas en el mapa (`src/places.ts`)

- **Iconos canvas 2D originales**: insignia circular (anillo blanco, sombra suave y relleno) con glifo geométrico
  blanco por categoría, dibujado con primitivas Canvas2D (`arc`, `ellipse`, `moveTo`/`lineTo`, `rect`) — **sin
  emojis, sin archivos externos, sin imágenes remotas**. Cada categoría tiene **un color propio** y armonioso
  (`PLACE_CATEGORY_COLORS`, saturación y luminosidad medias para convivir con la paleta cálida del atlas).
  Los glifos son **pictogramas representativos de categoría**, no reproducciones de logotipos reales.
  Se generan en `<canvas>` de **56×56 px** (28×28 lógicos a **2× pixel ratio**) y se registran con
  `map.addImage(id, bitmap, { pixelRatio: 2 })` bajo `place-icon-<cat>`. Solo se llaman si `!map.hasImage(id)`.
- **Capas symbol con colisión y prioridad por `rank`**: dos capas comparten fuente `lugares-places`
  (`PLACES_SOURCE`), iconos y etiquetas para cumplir los umbrales de zoom (el filtro de MapLibre no admite
  `['zoom']`):
  - `places-secondary` (`PLACES_SECONDARY_LAYER`): `minzoom: 16`, las 12 categorías restantes.
  - `places-major` (`PLACES_MAJOR_LAYER`): `minzoom: 14`, `mall`, `stadium`, `square`, `hospital`, `museum`.
    Se inserta **encima** de `places-secondary` para ganar colisión frente a las demás desde zoom 16.
  - Ambas: `symbol-sort-key: ['get', 'rank']` (menor `rank` se coloca primero), `icon-allow-overlap: false`,
    `text-allow-overlap: false`, `icon-ignore-placement: false`, `text-ignore-placement: false`.
  - Etiqueta bajo el icono: `text-field: ['get', 'name']`, `font: ['Manrope Regular']` (renderizado local TinySDF,
    sin `glyphs` externos, igual que `roads-label-*`), `text-anchor: 'top'`, `text-offset: [0, 1.35]`,
    `text-halo-color: '#ffffff'` (halo blanco, grosor 2 px).
- **Prioridad bajo etiquetas de landmarks**: ancla `beforeId` en `landmarks-halo` (o `landmarks-label` /
  `landmarks-dot` como respaldo), de modo que todas las capas de lugares quedan **debajo** de `landmarks-halo`,
  `landmarks-dot` y `landmarks-label` tanto en orden de dibujo como en prioridad de colisión, y por encima de
  `roads-label-*` cuando los anchors existen. `ensurePlacesLayerOrder(map)` mantiene el grupo contiguo.
- **Patrón de `src/green.ts`**:
  - Idempotente mediante promesa cacheada en el mapa (`__placesInstallPromise`); si falla la carga, limpia la
    promesa para permitir reintento. Segunda llamada no vuelve a hacer `fetch` ni duplica fuente, imágenes o capas.
  - URL relativa por defecto `'data/lugares.json'` (personalizable con `installPlaces(map, { geojsonUrl })`) y
    `fetch(geojsonUrl)` sin `force-cache`.
  - Listener `styledata` con microtarea (una vez por mapa) que re-asegura orden de capas dentro de `try/catch`
    durante transiciones de estilo.
- **Visibilidad**: `setPlacesVisible(map, visible)` guarda el estado en el mapa y aplica
  `layout.visibility = visible ? 'visible' : 'none'` a todas las capas de lugares presentes. Si se llama antes
  de `installPlaces` (o antes de resolver su `fetch`), las capas se crean ya respetando ese estado.
