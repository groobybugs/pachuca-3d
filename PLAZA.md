# Plaza Independencia, arbolado OSM y conmutador Fachadas / Alturas

Componente de entorno urbano del atlas local de Pachuca. Funciona de forma autónoma sobre MapLibre (`controller.map`) sin importar módulos de otros workers.

## Datos abiertos y atribución

- **Fuente**: © OpenStreetMap contributors, licencia **ODbL 1.0**, consultados mediante Overpass API.
- Única petición de red empleada (GET con `curl -G`):

  ```sh
  curl -sS -G -A 'PachucaUrbanAtlas/1.0 (https://www.openstreetmap.org/copyright; local educational atlas)' \
    --data-urlencode 'data=[out:json][timeout:18];(node(around:320,20.1275717,-98.7318009)["natural"="tree"];way(around:90,20.1275717,-98.7318009)["highway"="pedestrian"];way(around:90,20.1275717,-98.7318009)["place"="square"];node(around:280,20.1275717,-98.7318009)["highway"="street_lamp"];);out geom;' \
    https://overpass-api.de/api/interpreter -o /tmp/overpass_plaza_raw.json
  ```

  Nota: Overpass respondió HTTP 406 a la cabecera por defecto de `curl`; con `User-Agent` identificativo y `Accept` respondió HTTP 200.
- **Resultado real verificado** (`public/data/plaza.geojson`):
  - **127 árboles** reales (`natural=tree`), posiciones exactas de nodos OSM. **Cero árboles inventados.**
  - **4 ways** `highway=pedestrian, area=yes` (`944437358`, `944437359`, `1531154070`, `1531154071`).
  - **0** `place=square` y **0** `highway=street_lamp` dentro de los radios consultados (no se dibujan lámparas ni plazas falsas).
- Atribución incluida en:
  - `public/data/plaza.geojson` (`attribution`, `license: "ODbL-1.0"` y `metadata`).
  - Fuente GeoJSON de MapLibre (`attribution` en `addSource`).
  - Panel «Fuentes» de la interfaz (`index.html` / `src/main.ts`).

## Generación offline (Pillow + Python)

Script: `pipeline/plaza.py` (sin descargas cuando recibe `--input` local).

```sh
python3 -B pipeline/plaza.py \
  --input /tmp/overpass_plaza_raw.json
```

Artefactos generados (todos offline a partir de `--input` local, sin red):
- `public/data/plaza.geojson` (WGS84 `[lon, lat]`, listo para fuente GeoJSON de MapLibre; SHA-256 invariante al regenerar texturas).
- `pipeline/textures/cantera_pavers.png`: cantera en una sola familia gris piedra cálida `#cfc6b6` (RGB 207, 198, 182), 256×256 RGBA sin costuras (seamless por módulo con offset de medio bloque en filas impares). Variación de tono (hue HSV) **< 4°** (medida real ~3.1°) y variación de luminancia **< 6 %** (p95–p5 / media ≈ 4.0 %, dispersión entre losas ≈ 4 %). Junta fina de 2 texels (1 CSS px) de bajo contraste. Se registra con `pixelRatio: 2`: losas de **32×16 texels → 16×8 CSS px** en zooms enteros (el doble de anchas y altas que las antiguas losas de ruido de 8×4 px), equivalentes a **~0.8–1.1 m** de superficie real en acercamiento z20–z20.5. Al tener losas grandes en pantalla (16×8 CSS px) y juntas suaves de 1 px sin alto contraste, **no produce moiré en z17**.
- `pipeline/textures/grass.png`: textura original de pasto de **256×256 px RGBA** (alpha 255), sin costuras, en verdes oliva apagados naturales del altiplano mexicano (media RGB ≈ 143, 162, 111, `#8fa26f`), con **franjas suaves de siega** (ondas sinusoidales de números de onda enteros (3, 2) sobre el toro de 256 px con deformación de fase orgánica) y **parches secos suaves** oliva-paja (mezcla máxima 60 % de `#a6a874`). Usa periodos de red coprimos (3, 5, 7, 11) para evitar retículas perceptibles al repetirse (*no obvious tiling*).
- `pipeline/textures/tree_canopy_0.png` … `tree_canopy_3.png`: copas frondosas multicolor en familias de verde natural (olivo, laurel/jade, salvia cálida, verde azulado), iluminación suave desde SO coherente con sol de tarde y sombra proyectada difusa hacia NE (usadas únicamente en vista 2D).

## Por qué el pavimento de la plaza es físicamente justificable

1. **Áreas peatonales (`kind: "pedestrian"`)**: polígonos OSM reales. Para polígonos con área ≥ 120 m² se calcula con Shapely una banda de borde perimetral real de **2.6 m** (`buffer(-2.6)`), un campo interior de pavimento cantera texturizado y una fileta interior (*inlay*) de **0.45 m** en cantera arcillosa tenue. Los anchos son métricos (expresión `interpolate` exponencial base 2 con `zoom` como entrada directa), por lo que miden lo mismo en z16–z19 y en cualquier zoom.
2. **Primer plano de Plaza Independencia (`kind: "plaza"`)**: las vías `highway=pedestrian` OSM cubren los andadores al sur/suroeste del Reloj, no toda la plaza. Para el entorno inmediato del Reloj (OSM way `207202263`, islote del monumento) se calculó la superficie libre real alrededor del reloj:
   - Se descuentan corredores viales vehiculares reales (incluye `busway` del Tuzobús y calles Doria, Bravo, Allende, Zaragoza) con semiancho conservador de 7.5 m desde el eje (calles coloniales estrechas quedan completamente fuera del pavimento).
   - Se descuentan huellas de edificios Overture/OSM locales con 1.2 m de margen.
   - Se toma el componente conexo que contiene el entorno inmediato del Reloj, limitado a 62 m, y se reserva el anillo del islote del Reloj (buffer mitrado de 1.6 m sobre el rombo real del monumento) como hueco para no tapar su basamento/jardín.
   - El script incluye aserción `overlap_veh < 1.0` m² y el resultado se guarda **estático** en `public/data/plaza.geojson` (en runtime no se lee nada de `/tmp` ni archivos externos).
   - Capas de relleno se ordenan automáticamente (`ensurePlazaLayerOrder`) **por encima** de calles/`roads-path` (para que líneas discontinuas peatonales no rayen el cantera) y **por debajo** de extrusiones, etiquetas y capas 3D.

## Pasto en parques reales (`parks-fill`)

- **Solo polígonos reales**: las capas de pasto usan exclusivamente `source: 'city'`, `'source-layer': 'parks'` (polígonos reales del PMTiles). Nunca se inventan áreas verdes ni polígonos extra.
- **Color plano base (`parks-fill-flat`)**: conserva el color plano `#b6cd9f` (`PARKS_FLAT_COLOR`) y la curva de opacidad original en todo el rango de zoom (debajo de `parks-fill`).
- **Textura (`parks-fill`)**: `fill-pattern: 'park-grass'` (`GRASS_IMAGE`), `minzoom: 15`. Su `fill-opacity` interpola linealmente de `0` en z15 a `1` en z16.2, produciendo una **transición suave desde el color plano** subyacente (sin huecos hacia el fondo papel) hasta pasto texturizado completo en z ≥ 16.2.
- **Escala visual estable de z16 a z20**: la imagen se registra con `pixelRatio: 1` (`GRASS_TEXTURE_PIXEL_RATIO = 1`), por lo que el patrón se dibuja a escala de pantalla de ~256 CSS px por repetición. Las manchas suaves (~30–80 CSS px), franjas de siega (~50–70 CSS px) y la textura fina de brizna (~2–4 CSS px) conservan un tamaño aparente de césped natural y legible desde z16 hasta z20, sin micro-moiré ni manchas gigantes.
- **Borde ligeramente más oscuro**: `parks-outline` dibuja línea continua `#768f61` (`PARKS_EDGE_COLOR`, `line-join: round`, grosor interpolado 0.8→1.2 CSS px, opacidad 0.8), más oscura tanto que el color plano como que la media del pasto.
- **Registro robusto de imágenes**: `installPlazaEnvironment` carga `grass.png` (URL recibida en `grassTextureUrl` o derivada de `paverTextureUrl`) y llama `map.addImage('park-grass', ..., { pixelRatio: 1 })`; escucha `styleimagemissing` y repone imágenes ausentes en `styledata`, de modo que el patrón funciona aunque `parks-fill` se monte antes o después que la carga de texturas.

## Árboles: símbolos solo para vista 2D, sin suprimir etiquetas

- Otro módulo dibuja **árboles 3D reales** en los mismos puntos OSM (`district` 3D). Por eso las capas `plaza-trees-0..3` de símbolos son **exclusivamente para la vista 2D** y vienen **ocultas por defecto** (`layout.visibility: 'none'`).
- API pública en `src/plaza.ts`:
  ```ts
  export function setTreeSymbolsVisible(map: maplibregl.Map, visible: boolean): void
  ```
  Ajusta `layout.visibility` a `'visible'` o `'none'` en los 4 `TREE_LAYER_IDS` (omite capas aún inexistentes y no toca ninguna otra capa). `src/main.ts` la sincroniza con el modo 3D/2D real del controlador (`sync3dButton(s.is3d)` en `onStatus`, clic del botón 3D y sincronización tras `installPlazaEnvironment`): **ocultas en 3D (`visible = false`) y visibles en 2D (`visible = true`)**.
- Los 4 tonos de copa son sprites RGBA de **160×160 px** con copa de **112 px** y margen exterior de 6 px con alpha=0. `icon-size` sigue siendo métrico exacto (`crown_m` metros Mercator locales en z16–z19 mediante interpolación exponencial base 2).
- **En 2D aparecen los 127 árboles**:
  - `icon-allow-overlap: true`: ningún árbol se oculta por colisión con otro símbolo; los 127 puntos OSM reales se dibujan completos.
  - `icon-ignore-placement: true`: las cajas de las copas se insertan únicamente en el `ignoredGrid` de MapLibre y **nunca en el índice de colisión principal**, por lo que **las copas jamás suprimen ni ocultan etiquetas** de calles, parques o lugares (verificado en `placement.ts` y `collision_index.ts` de MapLibre v5).
  - `icon-padding: 0`, sin `text-field`, y capas ordenadas visualmente **debajo** de todas las capas de etiquetas (`landmarks-*`, `roads-label-*`, `parks-label`) mediante `ensurePlazaLayerOrder`, de modo que incluso si una etiqueta coincide en pantalla, el texto se dibuja por encima.
  - Entrada suave de `icon-opacity` entre z15 y z15.8.

## Estilo general y luz de tarde

En `src/style.ts` (manteniendo todos los contratos y tests previos):
- Luz cálida de tarde: `color: '#ffe7c4'`, `intensity: 0.58`, `position: [1.5, 215, 52]` (azimut SO ~215°, sol más bajo que antes para sombras y volumen más legibles). Papel cálido `#f1eadc`.
- Parques: color plano base `#b6cd9f` bajo z15 con crossfade a textura `grass.png` en z15–z16.2 y borde `#768f61` (ver sección anterior). Calles marfil sobre carcasas piedra cálida y carcasa local `roads-local-casing` con grosor por `interpolate`.
- `buildings-3d` en `cityLayerDefinitions()` conserva `BUILDING_HEIGHT_COLOR` con `HEIGHT_COLORS` original (`measured`, `floors`, `estimated`, `unknown`), sin `filter` ni `fill-extrusion-base` (tests previos intactos).

## Conmutador «Fachadas» / «Alturas»

- Ubicado **arriba** del botón plegable de la leyenda (`#legend-card`), por lo que permanece visible aunque la leyenda esté cerrada en pantallas estrechas (`< 860 px` o `< 640 px`).
- Por defecto **`Fachadas`** (`aria-pressed="true"`), rótulo **`Centro · recreación`** y nota explícita de que las fachadas son una recreación estilizada no levantada en campo.
- En **`Alturas`**: rótulo `Alturas · no levantadas en campo`, leyenda original de altura visible y `buildings-3d` con `BUILDING_HEIGHT_COLOR` (mapa original `HEIGHT_COLORS`) y el filtro original de `map.ts` (incluida la exclusión condicional de `81099`).
- En **`Fachadas`**:
  - `buildings-3d` tiñe edificios lejanos con una mezcla contenida de **marfil, arena clara, durazno pálido y gris suave**, con **ladrillo tenue solo ocasionalmente (1 de 12 ranuras, `#d6a99a` = base `faded-terracotta`)** mediante `BUILDING_FACADE_FAR_COLOR` (determinista por `id % 12`).
  - La luminancia de estos 12 colores está alineada con la paleta de muros `WALL_STYLES` de `src/finishes.ts` (media YIQ dentro de ±12 % de la media de muros, todas dentro del rango lumínico de la paleta; sin naranjas saturados ni azules ajenos).
  - **Propiedad del filtro `buildings-3d`**: pertenece **exclusivamente a `src/map.ts`** (`composeBuildings3dFilter`, que compone huellas cubiertas del distrito 3D y la exclusión del Reloj `81099`). `buildingFilterForMode` fue **eliminado** de `src/style.ts` y `src/main.ts` solo sincroniza `fill-extrusion-color` (nunca llama `setFilter` sobre `buildings-3d`).
- **Contrato de evento para el distrito 3D**:
  ```ts
  window.dispatchEvent(new CustomEvent('atlas-detail', { detail: boolean }));
  // detail === true  -> Fachadas
  // detail === false -> Alturas
  ```
  Se emite en cada cambio del conmutador, al iniciar la app (valor inicial `true`) y en `load` del mapa (por si el oyente del distrito se monta después). También queda reflejado en `document.documentElement.dataset.atlasDetail` (`"fachadas"` | `"alturas"`).

## Pruebas

`tests/plaza.test.ts` verifica (54 tests en total en toda la suite con `pnpm test`):
- Conteo real de 127 árboles únicos dentro del radio consultado y 4 IDs exactos de ways peatonales.
- Atribución ODbL y cierre válido de anillos GeoJSON.
- `cantera_pavers.png`: RGBA 256×256 opaco, media ≈ `#cfc6b6`, spread de hue < 4°, variación tonal < 6 % (p95–p5 y CV), juntas finas más oscuras en retícula a soga de 32×16 texels y continuidad sin costuras.
- `grass.png` y parques: RGBA 256×256 seamless, verdes oliva apagados (G > R > B, G medio < 180), parches secos presentes, `parks-fill` con `fill-pattern` solo en `source-layer: 'parks'`, `minzoom >= 15`, `fill-opacity` interpolado 0→1 desde z15, base plana `parks-fill-flat` debajo y `parks-outline` más oscuro.
- Sprites de copa 160×160 con marco exterior alpha=0 y centro opaco.
- `validateStyleMin` oficial de `@maplibre/maplibre-gl-style-spec` sobre estilo base + capas ciudad + capas de plaza sin ningún error.
- Exactitud métrica de `icon-size` en z16, 16.5, 17, 18, 18.25 y 19; símbolos de árbol con `visibility: 'none'` por defecto, `icon-allow-overlap: true` e `icon-ignore-placement: true`, y comportamiento de `setTreeSymbolsVisible` (incluyendo capas ausentes).
- Preservación de `HEIGHT_COLORS`, mezcla `BUILDING_FACADE_FAR_COLOR` con luminancia cercana a `WALL_STYLES` y ladrillo ocasional (≤ 2 de 12), eliminación de `buildingFilterForMode` y ausencia de `setFilter('buildings-3d', …)` en `main.ts`, y contrato `CustomEvent('atlas-detail', { detail })`.
