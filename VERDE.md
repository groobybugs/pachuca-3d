# Verde urbano de Pachuca (OpenStreetMap)

Capa de áreas verdes y arbolado representativo para el atlas, construida sin red a partir de
`pipeline/source/osm_verde.json` (Overpass, ODbL, OpenStreetMap contributors, base
`2026-12-25T02:32:40Z`), del layer `parks`/`buildings`/`roads` de `public/data/city.pmtiles`
y de los 127 árboles levantados en `public/data/plaza.geojson`.

## Archivos generados

- `public/data/verde.geojson` — polígonos de áreas verdes (`FeatureCollection`, ODbL 1.0).
- `public/data/arboles.json` — lista compacta `[lng, lat, crown_m, source]` para la capa 3D.
- `pipeline/textures/wood.png`, `pipeline/textures/pitch.png`, `pipeline/textures/scrub.png` —
  texturas originales 256×256 px sin costuras, dibujadas con Pillow + ruido periódico.
  `pipeline/textures/grass.png` ya existía y solo se lee para el patrón de pasto/jardín.
- `pipeline/build_green.py` — generador reproducible (`python3 -B pipeline/build_green.py`).
- `src/green.ts` — `installGreen(map)` idempotente (source `green-environment`, imágenes y capas).
- `tests/green.test.ts` — pruebas de validez, conteos, exclusiones de árboles y orden de capas.

## Polígonos de áreas verdes

Clasificación de tags OSM:

| kind | tags OSM | polígonos conservados |
|---|---|---:|
| `grass` | `natural=grassland`, `landuse=grass`, `landuse=recreation_ground`, `leisure=golf_course`, `leisure=park` | 62 |
| `garden` | `leisure=garden` | 975 |
| `woods` | `natural=wood`, `landuse=forest` | 262 |
| `scrub` | `natural=scrub` | 77 |
| `pitch` | `leisure=pitch` (+ `sport` cuando está etiquetado) | 255 |
| `cemetery` | `landuse=cemetery` | 3 |
| **Total** | | **1634** |

Procesamiento: solo `way` cerrados; reparación `make_valid` cuando hace falta; descarte de
polígonos fuera del bbox de la ciudad (`-98.795,20.05,-98.71,20.155`); simplificación
`~0.5 m` con Shapely (`preserve_topology=True`); coordenadas redondeadas a 6 decimales y
revalidación posterior al redondeo (1 polígono descartado por invalidez tras redondear).
Tamaño final: ~109 KiB gzip, por debajo del objetivo de 200 KB.

Duplicados y solapes con `parks` de `city.pmtiles`: el layer de parques ya pinta verde base.
Los polígonos genéricos (`grass`, `garden`, `woods`, `scrub`) con cobertura `>= 85 %` dentro
de la unión de parques se omitieron como duplicados (198 descartados). Los campos deportivos
(`pitch`) y cementerios se conservan siempre, incluso dentro de parques; los solapes parciales
se mantienen para que el relleno texturizado cubra el tinte base del parque. Propiedades:
`kind`, `sport` solo cuando el tag existe, `osm_id`. Deportes presentes en `pitch`: basketball
97, soccer 58, sin sport 42, tennis 40, skateboard 4, futsal 4, baseball 3, padel 3,
beachvolleyball 1, volleyball 1, badminton 1, chess 1.

## Arbolado 3D: situación real y puntos representativos

`arboles.json` contiene **4149** entradas `[lng, lat, crown_m, source]` (máximo 6000):

| source | cantidad | significado |
|---|---:|---|
| `node` | 495 | árboles mapeados individualmente en OSM (`natural=tree`). |
| `row` | 1525 | puntos representativos espaciados ~8 m a lo largo de `natural=tree_row` (142 filas OSM). No son árboles individuales levantados. |
| `wood` | 2129 | dispersión sembrada determinísticamente dentro de polígonos `natural=wood`/`landuse=forest`, densidad moderada y espaciado mínimo. No son árboles individuales levantados. |

Los puntos `row` y `wood` son **representantes gráficos**, no árboles inventariados; la
bandera `source` los distingue de los `node` reales. `crown_m` es un diámetro de copa
determinista de estilo (aprox. 4.6–9.5 m), no una medición de campo.

Exclusiones aplicadas a todas las fuentes: a menos de 2 m de los 127 árboles de
`plaza.geojson`, dentro de huellas de edificios de `city.pmtiles`, sobre vialidades
(ancho medio por clase: calle local ~2.4 m, terciaria ~3.2 m, primaria ~5 m, sendas ~0.9 m)
y fuera del bbox urbano. Los troncos que caían sobre el asfalto dibujado se mueven 2.5 m como máximo al hueco libre más cercano; sin hueco, se omiten (`pipeline/clearance.py`).

## Texturas y capas (`src/green.ts`)

- **Pasto** (`green-grass-*`): verde natural cálido `#aac591`, patrón `grass.png` desde z15.
- **Jardín** (`green-garden-*`): `#b1c58d`, patrón `grass.png` desde z15.
- **Matorral** (`green-scrub-*`): `#b5b98b`, patrón `scrub.png` desde z15.
- **Cementerio** (`green-cemetery-*`): `#a0b096`, velo suave de `scrub.png` desde z15.
- **Bosque** (`green-woods-*`): `#88a374`, patrón `wood.png` desde z15.
- **Canchas** (`leisure=pitch`): fútbol/futsal en verde `#82aa70` con rayas de corte de pasto
  (`pitch.png` desde z15); basketball, baseball, ajedrez y canchas polivalentes sin sport en
  terracota cálida `#c58a65`; tenis, pádel, voleibol y demás deportes de cancha en azul
  apagado `#8ea9bb`.
- Líneas de borde sutiles (`green-edge`, `green-pitch-edge`) con opacidad creciente por zoom.

Debajo de z15 se muestran rellenos planos suaves; desde z15 se superponen los patrones.
`installGreen(map)` carga `data/verde.geojson` y las cuatro texturas una sola vez (promesa
idempotente), agrega el source con atribución ODbL y mantiene todas las capas verdes por
debajo de `roads-casing`/`buildings-3d` y por encima de `parks-fill`/`parks-outline`,
siempre debajo de las etiquetas (`parks-label`, `roads-label-*`, `landmarks-*`).

## Verificación

```sh
python3 -B pipeline/build_green.py
pnpm test
pnpm exec tsc --noEmit
```

Las pruebas validan polígonos cerrados/válidos a 6 decimales, conteos reportados, gzip bajo
200 KB, arbolado máximo 6000, exclusión de 2 m respecto a plaza, ausencia de árboles en
edificios/vialidades de `city.pmtiles`, puntos `wood` estrictamente dentro de bosques OSM,
capas y colores, orden bajo calles/edificios/etiquetas, idempotencia de `installGreen` y
texturas PNG 256×256.

Atribución: © OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API.
