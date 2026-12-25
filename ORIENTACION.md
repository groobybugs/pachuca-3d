# Orientación real de los modelos landmark

Resultado verificado contra `public/data/city.pmtiles` (z16, fuentes Overture Maps / OSM) sin red:

| Landmark | `heading_deg` en `public/landmarks/index.json` | Estado | Evidencia |
| --- | --- | --- | --- |
| `reloj-monumental` | `24.34` (grados en sentido horario desde el norte) | Verificado | Huella id `81099`: MRR + histograma ponderado por longitud módulo 90 |
| `cristo-rey` | omitido (por defecto `0`) | **Desconocida (unknown)** | No hay huella del monumento en el punto del índice; las teselas no dicen hacia dónde mira |

Reproducción (desde `pachuca/`):

```sh
python3 -B qa/check_orientation.py
pnpm test
pnpm exec tsc --noEmit
```

`qa/check_orientation.py` escribe `qa/orientation-report.json` con todos los números crudos.

## Convención de ejes y signo

- Modelo GLB: **X este, Y arriba, Z sur** (mano derecha: `X × Y = Z`). Por tanto el norte del modelo en `heading_deg = 0` es `-Z`. El centro en planta del GLB del Reloj está en `(x=0, z=0)` (vértices simétricos `±7.08` en X y Z) y base `y=0`.
- Matriz local del renderer (`buildLandmarkLocalMatrix` en `src/models3d.ts`, función pura exportada):

  ```ts
  new Matrix4()
    .makeTranslation(tx, ty, tz)
    .scale(new Vector3(scale, -scale, scale))
    .multiply(new Matrix4().makeRotationX(Math.PI / 2))
    .multiply(new Matrix4().makeRotationY(-headingRad))
  ```

  donde `scale = coord.meterInMercatorCoordinateUnits()` y `(tx, ty, tz)` es `MercatorCoordinate.fromLngLat({lng, lat}, elevation)`.
- En MapLibre Mercator local, `+X` es este, `+Y` es **sur** y `+Z` es arriba. Tras `Rx(π/2)` y `S(s,-s,s)` (con `heading = 0`), un punto `(x, y, z)` del modelo cae en ENU `(este = x, norte = -z)`. Es decir, sin rotación el modelo ya queda alineado a norte/este con X este, Y arriba y Z sur.
- Para `heading_deg = h` (sentido horario visto desde arriba), el norte del modelo `-Z` debe quedar apuntando a ENU `(sin h, cos h)` (rumbo `h` grados horario desde el norte). Como `makeRotationY(a)` de Three.js lleva `-Z` a `-X` (oeste, o sea giro antihorario) para `a > 0`, se aplica **`makeRotationY(-headingRad)`** dentro del espacio del modelo, antes de `Rx(π/2)` y del escalado.
  - Comprobación con `h = 24.34°`: modelo `+X` (este original) queda a `-24.34°` CCW desde el este y modelo norte `-Z` queda a `65.66°` CCW desde el este (rumbo `24.34°` horario desde el norte). Coincide con las aristas medidas.
- **Luces fijas al mundo**: `HemisphereLight` y los dos `DirectionalLight` se añaden a la raíz de `scene` en `buildSceneFor`, nunca dentro de un nodo rotado del modelo. La rotación se aplica en la matriz local de colocación del modelo (usada en `camera.projectionMatrix`); las luces no rotan con el modelo.

## Reloj Monumental: mediciones independientes

Referencia local ENU en metros de terreno relativos a `landmark.center = [-98.7318009, 20.1275717]`, con escala local isotrópica de Mercator `R·cos(lat0)` en ambos ejes (`R = 6378137 m`).

> Gotcha detectado y evitado: multiplicar el northing Mercator `ln(tan(π/4+φ/2))` por `R` (sin `cos(lat0)`) mientras el este usa `R·cos(lat0)` estira norte-sur por `sec(lat0)` (~6.7% a latitud 20.13°) y deforma un cuadrado de 12.67 m en un rectángulo de ~12.67 × 13.5 m con ángulos corridos ~2°. Con escala isotrópica `R·cos(lat0)` el resultado coincide exactamente con `R·Δlat` y con la medición directa en píxeles.

### Manejo de coordenadas de tesela vectorial (y hacia abajo)

- Decodificación con `mapbox_vector_tile.decode(..., default_options={"y_coord_down": True})`: `px` crece al este (`0..4096`) y `py` crece **hacia abajo** desde el borde norte de la tesela (`0..4096`).
- Conversión a lon/lat: `fy = (tile_y + py/extent) / 2**z`, `lat = atan(sinh(π·(1 - 2·fy)))` (el `1 - 2·fy` voltea correctamente la `y` descendente a latitud norte ascendente).
- Ángulo CCW desde el este en coordenadas locales norte-arriba: `atan2(dNorte, dEste)`, que equivale a `atan2(-dpy, dpx)` en píxeles crudos MVT. Verificación cruzada directa segmento a segmento sobre el anillo crudo: diferencia máxima `2.03e-7°` (`pixel_y_down_crosscheck_max_angle_diff_deg`).
- Edificio `id = 81099`: 1 sola aparición cruda en las 3×3 teselas vecinas (sin recorte en bordes de tesela), propiedades `{"h": 25.0, "source": "measured"}`.

### 1. Rectángulo mínimo rotado (minimum rotated rectangle)

- Lados: **4 × `12.6679 m`** (cuadrado exacto dentro de precisión de tesela; área MRR `160.477 m²`, área de la huella `140.734 m²`).
- Ángulos de aristas CCW desde el este: **`155.6589°`, `65.6589°`, `-24.3411°`, `-114.3411°`** (es decir `-24.34°` y `65.66°`).
- Desfase respecto a ejes cardinales: los lados del cuadrado están girados **`24.3411°` en sentido horario** respecto a los ejes E–W y N–S. Un cuadrado alineado a norte rotado `heading_deg` horario tiene sus aristas a `-heading_deg` y `90 - heading_deg` CCW desde el este, por lo que `heading_deg = 24.3411°` → **`24.34`** redondeado a 2 decimales.
- Esquinas MRR medidas (E, N en m respecto al centro del modelo):
  `(3.2204, -8.3702)`, `(-8.3214, -3.1489)`, `(-3.1001, 8.3930)`, `(8.4417, 3.1717)`.

### 2. Histograma de dirección de aristas ponderado por longitud (módulo 90)

- El anillo exterior tiene **45 segmentos** y perímetro `47.906 m`: solo **4 tramos largos de muro** (`6.33–6.46 m`) y el resto (`~0.3–1.1 m`, incluidos diagonales a `45°`) corresponden a **ornamentos de esquina** (molduras, contrafuertes, chaflanes).
- Por eso los ángulos no se promedian por vértice: se ponderan por **longitud de segmento** y se pliegan módulo `90°`.
- Histograma de 1° en `[0, 90)`: bin pico **`[65, 66]°`**, que concentra el **53.4%** del perímetro (`25.59 m`); refinamiento por media ponderada dentro de `±3°` del pico: **`65.2248°` módulo 90** → desfase horario equivalente **`heading = 24.7752°` (`24.78°`)**.
- Media circular sobre `4θ` (también módulo 90, incluida en el reporte) y resultado de solo aristas largas confirman la misma familia angular.
- Los dos métodos independientes (MRR `24.34°` e histograma `24.78°`) difieren solo **`0.44°`**. Ambos colocan las esquinas del plan del modelo dentro de `0.6 m` de las esquinas medidas.

### 3. Centroide de huella vs centro del modelo

- El GLB está centrado en `(0, 0)` en planta y el layer lo traslada a `landmark.center` en Mercator. Por tanto el centro del modelo en el mapa es exactamente `landmark.center` en `heading_deg` cualquiera (la rotación es alrededor del eje vertical que pasa por el centro del modelo).
- Centroide de la huella `81099` respecto a `landmark.center`: **este `+0.0285 m`, norte `+0.0012 m`**, distancia **`0.0286 m`** (~3 cm).
- Conclusión: no se cambia `center`; el anclaje actual ya coincide con el centroide de la huella.

### 4. Lado de huella vs tamaño en planta del modelo

- Lado MRR de la huella: **`12.6679 m`**.
- Plan publicado del modelo (`PLAN = 12.94` en el generador, usado en el test): **`12.94 m`** (`±6.47 m`). Diferencia total `-0.272 m` (`2.1%`), equivalente a `-0.136 m` por cara — menor que el ancho de una arista/moldura a resolución z16.
- Zócalo del GLB a `y < 0.5 m`: `13.20 m`; envolvente máxima del GLB (`min/max` de vértices X y Z): **`14.16 m`** (`±7.08 m`), que incluye cornisas y elementos salientes en altura. Las esquinas de referencia del test usan el plan estructural `12.94 m` (`±6.47 m`), no el voladizo máximo.

### 5. Ajuste numérico de esquinas (test `tests/orientation.test.ts`)

Con semilado del modelo `6.47 m`, usando `buildLandmarkLocalMatrix` (la misma función que llama `render()`):

| `heading_deg` | Error máximo (distancia de cada esquina medida a la esquina transformada más cercana) | ¿< 0.6 m? |
| --- | --- | --- |
| `24.34` (elegido, MRR) | `0.2529 m` | Sí |
| `24.78` (histograma independiente) | `0.265 m` | Sí |
| `0` (alineado al norte, comportamiento anterior) | `3.88 m` | No (el "twist" reportado era real) |
| `-24.34` (signo opuesto) | `6.4515 m` | No |

Además el test ejercita traslación Mercator no nula y `scale` real, verifica que el centro del modelo permanece en el eje vertical del centroide, y prueba que `heading_deg` inválido (`NaN`, `Infinity`, texto, `null`, fuera de `[-360, 360]`) se descarta en `parseLandmarks`.

### 6. Contexto: calles cercanas y bordes de la plaza

- La capa `parks` de z16 **no contiene polígono de la Plaza Independencia** (el polígono de parque con nombre más cercano es `Plaza de la Constitución` a `155.97 m`). El contexto de plaza se obtiene de la capa `roads` con clases `pedestrian` y `footway` alrededor de la torre.
- Segmentos peatonales/peatonales-pavimento de `≥ 8 m` a menos de `55 m` del centro (orientación de línea módulo 180 en `[-90, 90)` CCW desde el este):
  - Familia E–W: 19 segmentos (`404.8 m` acumulados), media **`-26.57°` CCW desde el este** (equivalente a giro horario `26.57°` desde el este cardenal).
  - Familia N–S (ortogonal): 23 segmentos (`641.8 m` acumulados), media **`63.29°` CCW desde el este** (equivalente a `26.71°` horario desde el norte).
  - Los caminos/plazuelas peatonales alrededor de la torre están por tanto girados ~`26.6°` respecto a cardinales: misma dirección general que la huella (`24.34°`), con ~`2.3°` de diferencia media (la plaza histórica no es un rectángulo perfecto).
- Calles vehiculares cercanas (fuera de footway/pedestrian):
  - `Calle Ignacio José de Allende` (tertiary, distancia mínima `33.37 m`): segmento largo de `69.6 m` a `-26.15°` CCW desde el este (muy próximo al `-24.34°` de la torre).
  - Trazo de Tuzobús (busway, distancia mínima `31.36 m`): segmento local de `49.1 m` a `-26.27°` CCW desde el este (y otro de `115.9 m` a `-15.87°`).
  - Otros lados corren con rumbos distintos: `Calle Mariano Matamoros` (`34.02 m`, segmento de `130.2 m` a `-15.94°`), `Calle Juan C. Doria` (`42.88 m`, `67 m` a `-15.78°`), `Calle Melchor Ocampo` (`41.42 m`, `-10.3°` / `-11.83°`).
  - Contexto: la trama alrededor de la plaza es irregular; los bordes peatonales inmediatos a la plaza y la calle colindante (`Allende`) corroboran una orientación general ~`24°–27°` horario respecto a cardinales, y la huella del edificio da la medida precisa del inmueble (`24.34°`).

## Ambigüedad del cuadrado módulo 90 grados

Una planta cuadrada es **invariante bajo giros de múltiplos de `90°`**. Por ello, con la única huella cuadrada:

- `heading_deg = 24.34`, `114.34`, `204.34` o `294.34` producen **exactamente las mismas 4 esquinas** sobre la huella medida y pasan el criterio de `0.6 m`.
- Además el modelo del Reloj repite simétricamente aros, columnas y **cuatro caras de reloj** cada `90°` alrededor del eje vertical, por lo que ni la huella ni la geometría repetitiva del GLB pueden identificar cuál cara física histórica es cuál.

Convención adoptada y alcance honesto: se usa el menor ángulo no negativo desde el norte (`24.34°`, dentro de `[0, 90)`). Bajo esa convención los rumbos (azimut horario desde el norte) a los que apuntan las caras/normales del modelo son **`24.34°, 114.34°, 204.34°, 294.34°`** (sectores NNE, ESE, SSW, WNW), **no** `0°, 90°, 180°, 270°`. Lo que los datos prueban es la alineación de los muros con la plaza; lo que no prueban es qué cuadrante cardinal correspondería a una cara específica si se relaja la convención de menor rotación.

## Descripción corregida y alcance de archivos

- `public/landmarks/index.json` ya no afirma que las caras apunten a los puntos cardinales. Describe lo medido: planta de huella de `12.67 m` por lado, giro de `24.34°` en sentido horario respecto a los ejes cardinales según la huella `81099`, rotación del modelo de `24.34°` desde el norte, y los datos históricos/altura publicada ya citados.
- `heading_deg` vive únicamente en el índice `public/landmarks/index.json` (contrato del renderer). No se añade a `public/landmarks/reloj-monumental/manifest.json` porque `spec/landmark.schema.json` declara `"additionalProperties": false` y `geometry/validate_landmarks.py` exige el conjunto exacto de claves del manifiesto.

## Cristo Rey (`[-98.7214, 20.1304]`)

- Se buscaron huellas de la capa `buildings` en un radio de `200 m` alrededor del centro del índice `[-98.7214, 20.1304]`: hay **18 huellas**, pero **ninguna contiene ni está junto al punto** (`footprint_at_or_containing_index_point: false`). La frontera de la más cercana dista **`37.18 m`**.
- Huella más cercana (reportada solo como contexto, **no identificada como Cristo Rey**):
  - `id = 81936`, propiedades `{"h": 3.0, "source": "estimated"}`, área `19.59 m²`.
  - Distancia mínima del punto de consulta a la huella: `37.18 m`; desplazamiento del centroide respecto al punto del índice: **este `-37.47 m`, norte `-12.85 m`** (distancia de centroide `39.62 m`, al oeste-suroeste).
  - Tamaño MRR: `3.73 m × 5.26 m`; orientación MRR (ángulos CCW desde el este): `34.11°, 124.11°, -55.89°, -145.89°`.
  - Segunda más cercana: `id = 81937` a `44.6 m` (`10.23 × 19.04 m`, también `h=3.0`, `source='estimated'`, orientación `-13.47°` / `76.53°` CCW desde el este).
- Estas huellas son construcciones pequeñas estimadas de viviendas/servicios del entorno, no una base monumental identificable en el punto dado. Además la dirección hacia la que mira una estatua sobre pedestal no se deduce de un rectángulo envolvente sin evidencia específica.
- **Decisión**: `heading_deg` no se fija para `cristo-rey` (queda omitido en `index.json`, por tanto **`0` por defecto**) y su orientación se declara **`unknown` (desconocida)** en `qa/orientation-report.json` y aquí. No se inventa centro corregido ni rumbo.
