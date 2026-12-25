# Estadio Hidalgo · modelo 3D

Modelo ligero, texturizado y orientado geográficamente de **Estadio Hidalgo** (Pachuca), construido solo con datos locales del repositorio y sin red.

## Archivos

- `geometry/generate_stadium.py`: genera `public/landmarks/estadio-hidalgo/lod0.glb`, `lod1.glb` y `meta.json`, y renderiza la vista previa en `../.qa/estadio.png` con Pillow + numpy.
- `geometry/validate_stadium.py`: valida tamaños, triángulos, `base_y = 0` en `meta.json` y cimentación en `y = -9`, límites XZ dentro de la huella, normales finitas unitarias, cuantización, texturas embebidas, `height_source`, `center` y `hide_ids`. Imprime `RESULT PASS`.
- `public/landmarks/estadio-hidalgo/meta.json`: metadatos, `hide_ids` y clases PBR (`panels`).

Regeneración y validación (desde `pachuca-estadio/`):

```sh
python3 -B geometry/generate_stadium.py
python3 -B geometry/validate_stadium.py
```

## Datos reales y fuentes

1. **Huella y origen**: OSM way `473611576` (`leisure=stadium`, `name=Estadio Hidalgo`, `sport=soccer`) en `pipeline/source/osm_lugares.json` (Overpass `out tags geom`, © OpenStreetMap contributors, ODbL 1.0, base `2026-12-25T02:54:49Z`). Way 473611576 tiene 23 vértices (22 únicos) y delimita el **predio completo** del estadio (polígono cerrado de ~510 × 343 m, ~113 335 m²), no solo el anillo de gradas. Sus etiquetas no incluyen `height` ni `building:levels`.
   - `center` = centroide de área del polígono (`shapely` centroid) en `[lng, lat]` ≈ `[-98.7561866, 20.1051717]`.
   - Origen local en `(0, 0)` = centroide de la huella. Ejes locales: **x este, y arriba, z sur**, cota de referencia del terreno **y = 0** (`base_y: 0` en `meta.json`; la cimentación baja hasta `y = -9.0 m`), orientación geográfica directa (**heading 0**, `heading_deg: 0`). La conversión lon/lat a metros usa la escala conforme de Mercator de MapLibre (`R*cos(lat0)`, igual que `qa/check_orientation.py`), de modo que coincide con la ubicación en el mapa.

2. **Bowl interior real**: en `public/data/city.pmtiles` (capa `buildings`, Overture Maps Foundation ODbL) el anillo principal del estadio es la geometría de feature id **`15850`** (dos mitades de grada que forman un anillo cerrado con un agujero interior). De su rectángulo mínimo orientado (`minimum_rotated_rectangle`) se miden en el modelo:
   - Centro de la abertura interior: `(-3.894, 1.080)` m respecto al centroide de la huella.
   - Azimut del eje largo de la cancha: **`7.58°`** en sentido horario desde el norte (el modelo aplica esa rotación interna dentro del marco heading 0).
   - Abertura interior medida: **74.51 m × 106.93 m**; envolvente exterior de grada medida: **140.50 m × 179.14 m**. De ahí se interpolan las gradas escalonadas y el anillo de fachada del estadio.

3. **`hide_ids`**: ids de feature (`feature.id` en MVT, enteros) de la capa `buildings` de `public/data/city.pmtiles` cuyo centroide cae dentro de la huella de la vía 473611576. Salida verificada (13 ids):
   `[15847, 15850, 15851, 15852, 15853, 15854, 15855, 15856, 15857, 15862, 15863, 15864, 15866]`
   Incluye los dos tramos de `15850`, los anexos de gradas (`15856`, `15862`) y pequeños edificios auxiliares del predio. Al mostrar el modelo real, el coordinador debe ocultar esos `feature.id` en `buildings-3d` (mismo mecanismo que `composeBuildings3dFilter` en `src/district.ts`, comparando con `['id']`).

## Qué es real y qué es representativo / estimado

- **Real (medido en datos locales)**:
  - Polígono de huella, posición del centroide, orientación geográfica (`heading 0`).
  - Centro, azimut (7.58°), dimensiones de abertura interior y envolvente exterior de gradas (Overture `15850` en `city.pmtiles`).
  - Lista `hide_ids` calculada directamente de `city.pmtiles`.
  - Cota de referencia del terreno en `y = 0` (`base_y: 0` en `meta.json`) y `y_max = height_m` exacto en ambos GLB tras de-cuantizar (el `y_min` del modelo es `-9.0 m` por la cimentación representativa descrita abajo).

- **Estimado**:
  - Altura: **26.0 m** (`height_m: 26.0`, `height_source: "estimated"`). Ninguna etiqueta de OSM da altura del estadio; 26 m corresponde a la arista superior exterior del techo (borde interior del techo a 21.0 m). No se presenta como medición publicada.

- **Representativo / decorativo (documentado, sin datos de relevamiento)**:
  - **Anillo de fachada exterior del estadio y cimentación de 9 m**: fachada de concreto con vanos verticales de 19.5 m de alto (`y = 0` a `y = 19.5 m`) en un anillo exterior corrido 1.5 m hacia fuera respecto a la envolvente medida de grada, rodeada por un anillo de cimentación de concreto que baja de `y = 0` a `y = -9.0 m` (`FOUNDATION_M = 9.0`, para no quedar flotando en el lado bajo de la ladera). No se modela muro perimetral de predio de 3 m ni losa exterior sobre el polígono OSM: las cotas XZ del modelo son las del propio estadio (`[-85.751, 77.962, -97.379, 99.54]` m) y quedan estrictamente dentro de la huella del predio (`overflow = 0.000 m < 1 m` en metros conformes de MapLibre y en Transversa de Mercator WGS84).
  - **Graderío escalonado con afición representativa**: 22 hileras en lod1 y 12 en lod0 con el mismo perfil exterior (primer escalón a 0.6 m, último a 13.2 m), subdividido angularmente en **secciones azules y blancas** (4 secciones blancas centradas en los puntos cardinales locales y secciones azules alrededor). Las clases `asientos_azul` y `asientos_blanco` usan texturas PNG indexadas de **128×64 px** con **≤ 32 colores** de paleta, semilla determinista (`random.Random(20261225)`) y mosaico horizontal continuo: **una hilera clara de espectadores por escalón** (cada cabeza con tonos de piel y cabello variados sobre camiseta, mayoritariamente azul o blanca del club —80 % de camisetas azul/blanco— y algunas rojas, amarillas o grises), con **~80 % de asientos ocupados** (13 de 16 por textura = 81.25 %), los asientos vacíos conservando el color del asiento y bandas limpias de color de asiento en los bordes de cada huella para que los escalones sigan leyéndose. **La multitud / aficionados es representativa y decorativa**: no corresponde a aforo medido, porcentaje real de ocupación en un partido concreto ni a personas reales. Los colores azul y blanco son los colores tradicionales del club/ciudad; la distribución exacta por sección es representativa. Sin letras, escudos, logos ni publicidad.
  - **Techo sobre las gradas con soportes delgados**: losa anular inclinada (canto 0.55 m) con óculo abierto sobre la cancha, alero exterior sobre la fachada y nervaduras/bordes perimetrales, apoyada en columnas de acero esbeltas (0.55 m) exteriores a la fachada y puntales inclinados (0.48 m) desde el descanso superior de grada. Textura de lámina acanalada. Geometría y apoyos representativos.
  - **Cancha**: franjas de corte de césped y marcado blanco estándar de fútbol (líneas de banda y fondo a 105 × 68 m, círculo central r=9.15 m, áreas de 16.5 m y 5.5 m, penaltis a 11 m, arcos de esquina y penalti) horneado en textura PNG embebida de 1024×1024, mapeada isotrópicamente sobre la abertura interior real. 105 × 68 m son dimensiones reglamentarias representativas; caben dentro de la abertura medida de 106.93 × 74.51 m. **Sin escudos, logos ni publicidad**.
  - **Porterías**: marcos de 7.32 m × 2.44 m (medida reglamentaria estándar) en `z_local_cancha = ±52.5 m` con barras de 0.16 m (espesor ligeramente engrosado para legibilidad a escala de mapa) y armazón trasero simple, sin malla texturizada con alpha.
  - **Cuatro lados cerrados**: la huella OSM y el anillo `15850` de Overture son anillos cerrados, por lo que se modelan cerrados (fachada continua de cuatro lados, graderío perimetral continuo y techo perimetral cerrado).
  - **Sin losa de piso exterior ni muro perimetral de predio**: la antigua losa de piso peatonal exterior y el muro perimetral del predio fueron retirados del generador para no tapar calles; en su lugar se añadió la cimentación perimetral de 9 m bajo la fachada (`y = -9.0` a `y = 0.0 m`). El material `piso` solo aparece en el descanso superior interior del graderío (`y = 13.2 m`) y en la tapa superior plana de la fachada (`y = 19.5 m`).

## Empaquetado, atributos y tamaños

- glTF 2.0 binario, un nodo raíz con `translation`/`scale` y un mesh con una primitiva por panel (`mode: 4`, índices `uint16`).
- `KHR_mesh_quantization` en `extensionsUsed` y `extensionsRequired`:
  - `POSITION`: `int16` normalizado, reescalado por `scale` y trasladado por `translation` del nodo (coincide con los mínimos/máximos globales exactos).
  - `NORMAL`: `int8` normalizado, normales unitarias (error tras transformar < 0.03).
  - `TEXCOORD_0`: `uint16` normalizado, UV en `[0, 1]`.
  - `_PANEL`: `uint8` escalar sin normalizar; vértices separados por primitiva/material en las fronteras de clase. Clases `0..7`: `concreto`, `fachada`, `asientos_azul`, `asientos_blanco`, `techo`, `acero`, `cesped`, `piso` (conservadas idénticas en `meta.json`, lod0 y lod1).
  - Sin `COLOR_0` (el color proviene de las texturas PBR embebidas `baseColorFactor = [1,1,1,1]`); `attributes` en `meta.json` es `["NORMAL", "_PANEL"]` como exige el estándar de landmarks.
- Texturas procedurales PNG embebidas en `bufferView` (`mimeType: image/png`, sin URIs externas), tamaños potencia de dos, sampler `REPEAT` y `KHR_mesh_quantization` verificado tras escribir. Texturas 100 % generadas por código: no requieren licencia externa; licencia del modelo `CC-BY-4.0`. Atribución de datos: © OpenStreetMap contributors (ODbL 1.0) y Overture Maps Foundation (ODbL).

## Integración (la conecta el coordinador)

No se modifican `map.ts`, `main.ts`, `style.ts` ni `index.html`, ni se añaden archivos TypeScript. Para conectar el modelo siguiendo el patrón de `src/green.ts` / `src/models3d.ts`:

1. Usar `center` de `meta.json` (`[-98.7561866, 20.1051717]`) como coordenada de anclaje y **`heading_deg = 0`** (el modelo ya está geográficamente orientado). El visor añade la elevación del terreno una sola vez (`y` local con base en `0`).
2. URLs relativas mediante `resolveLocalUrl('landmarks/estadio-hidalgo/lod0.glb')` y `.../lod1.glb` (igual que `models3d.ts` resuelve `data/city.pmtiles`), **sin** añadir opciones `cache: 'force-cache'` en los fetches del pipeline. Para acceso PMTiles o fetch condicional usar ETag/If-Modified-Since estándar, no forzar caché.
3. Registro idempotente: comprobar existencia previa (`map.getLayer(id)` / mapa de ids cargados o `if (protocolRegistered) return` como `pmtilesRegistered` en `map.ts`) antes de añadir fuente/capa; la función de instalación puede llamarse más de una vez sin duplicar capas ni listeners. Al desmontar, retirar capa y listeners de forma simétrica.
4. Orden de capas: el modelo es una capa 3D sobre el terreno; insertar el modelo en `landmarks-3d` (o su grupo de landmarks) respetando el orden existente, por encima de rellenos de suelo/`green-grass-fill` y vialidades locales, y aplicar `hide_ids` sobre `buildings-3d` (`filter: ['!', ['in', ['id'], ['literal', meta.hide_ids]]]` combinado con el filtro existente mediante `all`, sin pisar los ids ocultos del Reloj ni del distrito) mientras el modelo esté visible. No usar `force-cache` ni modificar `style.ts` desde este entregable.
