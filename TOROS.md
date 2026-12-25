# Plaza de Toros Vicente Segura · modelo 3D

Modelo ligero, texturizado y orientado geográficamente de la plaza de toros **Plaza de Toros Vicente Segura** (en Pachuca; etiqueta OSM exacta `name="Plaza de toros - Vicente Segura"`), construido solo con datos locales del repositorio y **sin red**.

## Archivos

- `geometry/generate_bullring.py`: genera `public/landmarks/plaza-toros-vicente-segura/lod0.glb`, `lod1.glb` y `meta.json`, y renderiza la vista previa `../.qa/toros.png` leyendo de vuelta `lod1.glb` con un rasterizador z-buffer en numpy + Pillow. Imprime `RESULT PASS` y sale con código 0 solo si los tamaños, triángulos, cotas `y=-9` y `y=height_m` cumplen.
- `geometry/validate_bullring.py`: valida de forma independiente tamaños, triángulos, `base_y=0`, cimentación a `y=-9`, altura máxima, límites XZ respecto a la huella OSM (Mercator conforme y Transversa de Mercator WGS84), ajuste a la huella, normales unitarias finitas, cuantización `KHR_mesh_quantization`, texturas PNG embebidas pequeñas e indexadas (`mode='P'`), `_PANEL`/`panels`, `center`, `heading_deg`, `height_source`, `hide_ids`, `TOROS.md` y la imagen previa. Imprime `RESULT PASS` y sale con código 0.
- `public/landmarks/plaza-toros-vicente-segura/meta.json`: metadatos con los mismos campos que Estadio Hidalgo (`version`, `id`, `name`, `city_id`, `center`, `heading_deg`, `height_m`, `height_source`, `author`, `license`, `units`, `up`, `base_y`, `lod0`, `lod1`, `attributes`, `panels`, `hide_ids`, `osm_way_id`, `source`, `attribution`).

Regeneración y validación (desde `pachuca-toros/`):

```sh
python3 -B geometry/generate_bullring.py
python3 -B geometry/validate_bullring.py
```

Resultados verificados:

| Nivel | Tamaño (bytes) | Límite | Triángulos | Límite |
| --- | --- | --- | --- | --- |
| `lod0.glb` | 86 940 | < 100 000 | 2 468 | < 12 000 |
| `lod1.glb` | 217 248 | < 250 000 | 7 256 | < 12 000 |

## Datos reales y fuentes

1. **Huella y origen (`center`)**: OSM way `279586772` (`leisure=stadium`, `name=Plaza de toros - Vicente Segura`) en `pipeline/source/osm_lugares.json` (© OpenStreetMap contributors, ODbL 1.0). Tiene 23 coordenadas (22 vértices únicos, polígono cerrado), latitud `20.0650378..20.0658889`, longitud `-98.7808316..-98.7799261`. Su contorno local es casi circular: distancias radiales desde el centroide entre ~47.48 y ~47.54 m (diámetro ~95 m, área ~6 570 m²). No tiene etiquetas `height` ni `building:levels`.
   - `center` = **centroide de área** del polígono (`shapely` `centroid`): `[-98.7803791, 20.0654623]` (valor completo antes de redondear a 7 decimales: `-98.78037914863778, 20.065462273247736`).
   - Origen local `(0, 0)` = centroide de área. Ejes: **x este, y arriba, z sur**, base **`base_y = 0`**, **`heading_deg = 0`** (`heading 0`).
   - Conversión lon/lat a metros locales con **escala conforme de Mercator de MapLibre**: `s = R_EARTH * cos(lat0)`, `x = s*(mx - mx0)`, `z = -s*(my - my0)`, `my = ln(tan(pi/4 + lat_rad/2))` (idéntica fórmula que `generate_stadium.py`).

2. **`hide_ids` desde `city.pmtiles` (capa `buildings`)**:
   - `hide_ids` se calcula como los `feature.id` (enteros MVT) de la capa `buildings` de `public/data/city.pmtiles` **cuyo centroide cae dentro del polígono del way 279586772**. Tanto el generador como el validador recorren todos los niveles de zoom realmente presentes en el archivo (`minzoom=12` a `maxzoom=16`), decodifican MVT con `y_coord_down=True`, reconstruyen polígonos WGS84, unen partes por `fid` y deduplican por `(fid, centroide redondeado a 7 decimales)`.
   - Resultado real: **`hide_ids = []`** (lista vacía).
   - **Por qué es real y no un error**: `city.pmtiles` se construyó recortado al bbox piloto `[-98.795, 20.080, -98.710, 20.155]` (ver `DATA.md` y metadata `bounds` del PMTiles: `minlat = 20.080`). La plaza de toros está a `lat 20.0650..20.0659`, es decir, **~1.6 km al sur del límite sur de `city.pmtiles`** (lo mismo que documenta `LUGARES.md` al excluir `Plaza de toros - Vicente Segura` del bbox urbano). En `z12` y `z13` sí existen tiles que cubren las coordenadas del polígono y contienen la capa `buildings`, pero todos sus edificios están recortados al norte de `20.080`; en `z14`–`z16` no hay tiles almacenados para esa zona. Por tanto no existe ningún edificio en `city.pmtiles` con centroide dentro de la huella, y el modelo tampoco puede tomar un anillo interior Overture (a diferencia del estadio con feature `15850`): el contorno exterior real es el polígono OSM y el interior se dimensiona proporcionalmente al radio medido del contorno, documentado abajo como representativo.
   - Consecuencia en el mapa: al no haber extrusiones `buildings` de `city.pmtiles` dentro de la huella, no hay edificios 3D que ocultar ahí; el coordinador no necesita cambiar el filtro de `buildings-3d` para este modelo (si en el futuro `hide_ids` fuera no vacío, aplicar exclusión por `['id']` combinada con `all` sin borrar exclusiones previas).

## Qué es real, qué es estimado y qué es representativo

- **Real (medido en datos locales)**:
  - Polígono de contorno del way `279586772`, su centroide de área (`center`), `name` exacto de OSM y `heading_deg = 0`.
  - Anillo exterior de fachada, cimentación y cornisa siguen el radio exacto del polígono OSM desde el centroide (`ray_radius(theta)`) menos un retranqueo interior de `0.6 m` (`FACADE_SETBACK_M = 0.6`). Todos los vértices quedan estrictamente dentro del polígono OSM (desbordamiento de cotas XZ = `0.0 m`, menor que 1 m tanto en Mercator conforme como en WGS84 tmerc), y las envolventes XZ del modelo (`~[-47.08, 47.10]` en x, `[-47.35, 47.11]` en z respecto al centroide exacto) reproducen las cotas de la huella (`~[-47.31, 47.37]`, `[-47.49, 47.25]`) dentro de ~0.3 m.
  - `hide_ids` calculado directamente de la capa `buildings` de `city.pmtiles` (`[]`).
  - Cimentación de **9 m bajo `y=0`** (`y` de `-9.0` a `0.0` en el muro exterior, igual que el estadio) para que nunca se abra un hueco visual en laderas; `y_min = -9.0` exacto en lod0 y lod1.

- **Estimado (`height_source: "estimated"`)**:
  - **Altura**: la altura **no está en los datos** (ni en etiquetas de OSM way 279586772 ni en `city.pmtiles`). Se modela con `height_m = 16.5` y **`height_source = "estimated"`**. `16.5 m` es la cota superior exterior del anillo de techo (`y_max = 16.5` exacto tras de-cuantizar en ambos niveles); el borde interior del techo queda a `15.0 m`, la cornisa de fachada a `13.4..14.0 m`. **No es una medición publicada ni un dato de catastro/DEM**.

- **Representativo / decorativo (documentado; no hay levantamiento interior en los datos)**:
  - Todas las cotas radiales y verticales interiores son proporciones representativas derivadas del radio medio medido del contorno de fachada (`r_fac_mean ≈ 46.585 m` tras el retranqueo de 0.6 m):
    - **Fachada exterior con arcos reales 3D**: muro arquitectónico de piedra cálida (`piedra`) con vanos de arco de medio punto reales (geometría de jamba, intradós y alfiz, no solo textura): 28 arcos en lod1 (4 segmentos de intradós por arco) y 20 arcos en lod0 (3 segmentos), centros de vano en `b * 360/n_bays` (incluye puntos cardinales). Altura de imposta de arco `y_spring = 7.3 m`, altura del paramento de arcos `13.4 m`, cornisa `13.4..14.0 m` con vuelo `0.55 m` sobre la línea de fachada. Espesor del muro de arquería `0.85 m` (representativo). Muro interior de descanso y desagüe interior en `concreto`/`piso`. Proporción de vano sobre crujía `0.52`.
    - **Gradas circulares escalonadas (`gradas`)**: 20 hileras en lod1 y 8 en lod0 con el mismo perfil exterior: radio interior `r_grad_in ≈ 23.198 m` (altura de primera huella `y_first = 1.2 m`, contrahuella desde `y=0`), radio exterior de última hilada `r_grad_top ≈ 43.485 m` (altura de última huella `y_top_gradas = 10.8 m`). Descanso superior (`piso`) entre `r_grad_top` y el muro interior de fachada (`r_fac_in ≈ r_fac_out - 1.6 m`). Contrahuellas en `concreto`.
    - **Texturas de aficionados como en asientos (small indexed PNG)**: paneles `asientos_rojo` (panel 2) y `asientos_crema` (panel 3), PNG de `64×64` en modo paleta (`P`, 32 colores máx.), con fila de respaldos/asientos por huella (`v`) y siluetas pequeñas de aficionados (cabeza y hombros en paleta variada) dibujadas en una fracción de los 8 asientos de cada teja. Distribución por sectores: 4 sectores crema centrados en los puntos cardinales locales y rojo en los demás (patrón de 16 sectores como en el estadio). **Colores y ocupación de asientos/aficionados son decorativos y representativos**, no datos de aforo ni de secciones reales.
    - **Arena de arena con dos círculos pintados**: disco circular plano a `y=0` de radio `r_arena ≈ 22.128 m` (`r_fac_mean * 0.475`, representativo), panel `arena` (`6`), PNG indexado `256×256` con fondo de arena dorada y **dos círculos blancos pintados concéntricos** a radios `0.36` y `0.68` del radio de arena (textura UV isotrópica `u = 0.5 + x/(2*r_arena)`, `v = 0.5 + z/(2*r_arena)` sobre todo el cuadrado `[0,1]²`). Posición y radios de círculos representativos; no se leen de ningún levantamiento.
    - **Barrera roja de madera (`barrera_roja`)**: anillo de madera pintada de rojo (panel `5`, textura `barrera_roja` de tablones verticales rojos, `64×64` indexado) en el borde de la arena, altura `1.65 m`, espesor `0.22 m`, con cara interior, exterior y tapa superior. **Callejón** peatonal de ancho `0.85 m` entre la barrera y las gradas pavimentado en `piso` a `y=0`. Dimensiones representativas estándar de plaza de toros.
    - **Cuatro burladeros**: cuatro estructuras en L de madera roja (`barrera_roja`, paneles de `3.6 m` de largo × `0.18 m` de grueso × `1.58 m` de alto más retorno de `1.5 m` hacia la barrera) colocadas justo dentro de la arena a radio `r_arena - 2.5 m` y en los ángulos locales `45°, 135°, 225°, 315°` (medidos desde +X este hacia +Z sur). Cantidad y posición representativas (ninguna coordenada de burladero está en OSM).
    - **Puerta de toros (`bull gate`)**: portal en el punto cardenal **norte local (`-Z`, ángulo `-90°`)** con vano en la barrera de anchura total ~`3.4 m`, dos pilastras de `concreto` de `2.95 m` de alto, hojas de puerta de madera roja de `2.42 m` de alto y dintel de madera roja hasta `2.90 m`. Queda alineado por construcción con uno de los vanos de arco de la fachada exterior (por ser `n_bays` múltiplo de 4 y centrar vanos en múltiplos de `360/n_bays`). Posición azimutal **representativa** (el contorno OSM es simétrico y no indica orientación de toriles).
    - **Anillo de techo delgado solo sobre las hileras superiores**: losa anular inclinada de lámina/teja terracota (`techo`, panel `4`, `64×64` indexado) de espesor `0.35 m`, que arranca en `r_roof_in ≈ 37.399 m` —solo sobre el ~30 % exterior de las gradas (hileras superiores), dejando un gran óculo abierto sobre las gradas bajas, barrera y arena— hasta `r_fac_out + 0.45 m` (dentro del filo de la cornisa `+0.55 m`, sin salirse de la huella OSM). Cara superior de `15.0 m` (interior) a `16.5 m` (exterior, `HEIGHT_M`), sofito 0.35 m por debajo. Apoyos representativos: columnas exteriores esbeltas (`0.34 m`) desde la cornisa (`y=14.0 m`) al sofito exterior y puntales inclinados (`0.26 m`) desde el descanso superior de grada (`y=10.8 m`) al sofito interior.
  - **Sin letreros, logos ni patrocinadores**: ningún texto, escudo, marca ni publicidad aparece en la geometría ni en las texturas. Los nombres de materiales son clases PBR internas (`meta.json`), no rótulos visibles.

## Empaquetado, atributos y texturas

- glTF 2.0 binario, un nodo raíz con `translation`/`scale` y un mesh con una primitiva por panel (`mode: 4`, índices `uint16`), idéntica estructura que `generate_stadium.py`.
- `KHR_mesh_quantization` en `extensionsUsed` y `extensionsRequired`:
  - `POSITION`: `int16` normalizado (`5122`), reconstruido con `translation` y `scale` del nodo.
  - `NORMAL`: `int8` normalizado (`5120`), unitarias (error `< 0.03` tras transformar por la inversa de `scale`).
  - `TEXCOORD_0`: `uint16` normalizado (`5123`), todas las UV dentro de `[0, 1]` (repetición por grupos `u_group` como en el estadio).
  - `_PANEL`: `uint8` escalar sin normalizar (`5121`), separado por primitiva/material. Atributos de `meta.json`: `["NORMAL", "_PANEL"]`. Sin `COLOR_0`.
- Clases `panels` conservadas idénticas en `meta.json`, `lod0.glb` y `lod1.glb` (las 8 usadas en ambos niveles):
  `0: concreto`, `1: piedra`, `2: asientos_rojo`, `3: asientos_crema`, `4: techo`, `5: barrera_roja`, `6: arena`, `7: piso`.
- Materiales glTF metallic-roughness (`baseColorFactor = [1,1,1,1]`, `baseColorTexture` embebida en `bufferView` con `mimeType: image/png`, `metallicFactor`/`roughnessFactor` de la tabla PBR, sampler `REPEAT` con filtros lineales/mipmap).
- **Todas las texturas son PNG pequeños indexados** (modo Pillow `P` tras `quantize(colors=32, dither=NONE)`, chunk `PLTE`, sin alpha ni URIs externas), dimensiones potencia de dos (`64×64` o `256×256`). Peso total de los 8 PNG embebidos: **9 344 bytes** (~9.1 KiB) por GLB. Texturas 100 % procedurales generadas por código: licencia del modelo `CC-BY-4.0`. Atribución de datos: © OpenStreetMap contributors (ODbL 1.0) y Overture Maps Foundation (ODbL) para la capa `buildings` de `city.pmtiles`.

## Integración (siguiendo el patrón de `src/green.ts`; la conecta el coordinador)

Este entregable **no crea ni edita archivos TypeScript** y **no modifica** `map.ts`, `main.ts`, `style.ts` ni `index.html` (ni `src/models3d.ts` / `src/mapUtils.ts`). Deja especificado el contrato de instalación para que el coordinador exporte/conecte funciones siguiendo el patrón de `src/green.ts` (`installGreen`) y `src/models3d.ts` (`Landmarks3DLayer`):

1. **Anclaje y matriz local**:
   - `center = meta.center` (`[-98.7803791, 20.0654623]`), `heading_deg = 0`, escala en metros locales con `units: 'm'`, `up: 'Y'`, `base_y: 0`. Usar la misma matriz de `buildLandmarkLocalMatrix` de `src/models3d.ts` (`makeTranslation` en `MercatorCoordinate.fromLngLat(center, elevation)`, `scale(s, -s, s)` y `Rx(pi/2)`), de modo que +X quede al este, +Y arriba y -Z al norte. El visor añade la elevación del terreno **una sola vez**.
   - Semihuella del modelo ≈ `47.1 m` (diámetro exterior ~`94.2 m`); con la cimentación a `y = -9 m` el modelo cubre pendientes locales. Si el coordinador usa el modo de asentamiento en el punto más alto de la huella (`MODEL_SPAN_M` en `src/models3d.ts`), puede asignar `'plaza-toros-vicente-segura': 47.2` en su propio cableado.
   - Si se integra vía registro existente de landmarks, basta añadir en su `landmarks/index.json` una ficha con `id: "plaza-toros-vicente-segura"`, `name: meta.name`, `center: meta.center`, `height_m: meta.height_m`, `heading_deg: 0`, `model: true`, `source`, `description` y dejar que `Landmarks3DLayer` cargue `lod0`/`lod1`; `Landmarks3DLayer` ya construye la URL relativa `landmarks/plaza-toros-vicente-segura/lod0.glb` mediante `resolveLocalUrl(...)` sin `force-cache`.

2. **URLs relativas sin `force-cache`**:
   - Toda carga de `meta.json`, `lod0.glb` y `lod1.glb` usa rutas relativas resueltas con `resolveLocalUrl('landmarks/plaza-toros-vicente-segura/...')` (importado desde `./data`, igual que `src/green.ts` / `src/courts.ts` / `src/models3d.ts`), y `fetch(url)` **sin** opción `cache: 'force-cache'` (igual que `loadDrawable` y `installGreen` en `src/green.ts`, que hacen `fetch(url)` simple y verifican `res.ok`). Si se accede por PMTiles/fetch condicional, usar ETag/`If-Modified-Since` estándar, nunca `force-cache`.

3. **Idempotencia estilo `src/green.ts`**:
   - Patrón `INSTALL_FLAG` (`const INSTALL_FLAG = '__torosVicenteSeguraPromise'`, más `ORDER_FLAG = '__torosVicenteSeguraOrderListener'`):
     ```ts
     export function installBullringVicenteSegura(
       map: maplibregl.Map,
       options: { metaUrl?: string; lod0Url?: string; lod1Url?: string } = {},
     ): Promise<void> {
       const existing = (map as unknown as Record<string, unknown>)[INSTALL_FLAG] as Promise<void> | undefined;
       if (existing) return existing;
       const promise = (async () => {
         // fetch(resolveLocalUrl(options.metaUrl ?? 'landmarks/plaza-toros-vicente-segura/meta.json'))
         // y GLBs con fetch(resolveLocalUrl(...)) sin cache:'force-cache'
         // guardas: if (!map.getLayer(id)) map.addLayer(layer, anchor) / if (!map.getSource(id)) ...
       })().catch((err) => {
         delete (map as unknown as Record<string, unknown>)[INSTALL_FLAG];
         throw err;
       });
       (map as unknown as Record<string, unknown>)[INSTALL_FLAG] = promise;
       return promise;
     }
     ```
   - Exportar también la función pura de definiciones/orden (p. ej. `bullringLayerIds()` / `ensureBullringLayerOrder(map)` o devolver el `CustomLayerInterface` para que `Landmarks3DLayer` lo registre una sola vez) y una función simétrica de desmontaje (`removeBullringVicenteSegura(map)`) que retire solo sus propias capas, fuentes, listeners `styledata` y borre las banderas en `map`, dejando el resto del mapa intacto. Si el coordinador prefiere montarlo dentro de `Landmarks3DLayer` existente (id de capa `'landmarks-3d'`), no crear una segunda capa custom: reutilizar ese único `Landmarks3DLayer` (su `setLandmarks` ya es idempotente por `id` de landmark).

4. **Orden de capas**:
   - Colocar el modelo 3D en el grupo de landmarks 3D existente (`landmarks-3d`) o, si se monta como capa independiente, inmediatamente antes/después de `landmarks-3d` respetando los landmarks ya presentes (`estadio-hidalgo`, `reloj-monumental`, `cristo-rey`), por encima de rellenos de suelo y parques (`green-grass-fill`, `parks`, `ground-*`) y de vialidades, y **por debajo** de halos/etiquetas de landmarks (`landmarks-halo`, `landmarks-label`, `parks-label`, `roads-label-major`) y de la UI/labels de lugares.
   - Reaplicar el orden en `styledata` de forma idempotente con un solo listener (bandera `ORDER_FLAG`), protegido con `try/catch` y comprobando `map.getSource(...)` / `map.getLayer(...)` por si hay `setStyle` en curso, con re-agendamiento en `queueMicrotask` y bandera `scheduled` exactamente como `ensureGreenLayerOrder` + listener de `src/green.ts`. Nunca llamar a `map.setStyle` ni mover capas ajenas.
   - `buildings-3d` (extrusión de `city.pmtiles`): como `meta.hide_ids` es `[]`, no aplicar filtro adicional (y en general combinar con `all` cualquier lista no vacía sin reemplazar los `excludedIds` ya presentes en `map.ts`).
