# Pachuca de Soto · Atlas Urbano 3D

Visor cartográfico urbano en español, móvil primero, 100 % local y sin tokens. Usa Vite, TypeScript, MapLibre GL con protocolo PMTiles y Three.js con GLTFLoader cargado de forma diferida.

## Puesta en marcha

Ejecuta estos comandos desde la raíz de este paquete (la carpeta que contiene este `README.md`):

```sh
pnpm install --frozen-lockfile
pnpm dev
```

El servidor de desarrollo abre en `http://127.0.0.1:4188` (puerto fijo con `strictPort`). `vite.config.ts` usa `base: './'`, por lo que la compilación puede servirse desde cualquier subruta estática.

Pruebas, verificación de tipos y compilación de producción:

```sh
pnpm test
pnpm build
pnpm preview
```

`pnpm build` ejecuta `tsc --noEmit && vite build` y genera `dist/`. `pnpm test` corre Vitest sobre `tests/`.

## Datos locales y rutas relativas

Todas las rutas siguientes son relativas a la raíz de este paquete (sin prefijo de carpeta adicional) y el visor las resuelve en tiempo de ejecución respecto a `index.html`:

| Ruta local | Contenido esperado |
| --- | --- |
| `public/data/city.pmtiles` | Archivo PMTiles vectorial. Capas fuente: `buildings` (`h` numérico en metros, `source` en `measured` \| `floors` \| `inegi` \| `google` \| `estimated`), `roads` (`name`, `class`), `parks`. |
| `public/data/info.json` | `{bbox:[w,s,e,n], counts:{buildings,roads,parks}, sources:[{name,url}], dem:null \| {minzoom,maxzoom}, attribution:string}`. |
| `public/data/dem/{z}/{x}/{y}` | Relieve local opcional Terrarium en WebP sin pérdida (256 px), usado solo si `dem` en `info.json` lo declara y la tesela de verificación existe. |
| `public/landmarks/index.json` | Arreglo `{id, name, center:[lon,lat], description, source, model, height_m}`. Define los lugares seleccionables y el centro inicial (prioriza el Reloj Monumental real del índice). |
| `public/landmarks/<id>/lod0.glb`, `lod1.glb`, `manifest.json` | Modelos glTF en metros, Y arriba, base en `y=0` cuando `model` es `true`. |

No se incluye ni se genera información sintética en `public/`. Si algún archivo falta o está mal formado, el mapa permanece operativo, muestra un aviso discreto con botón **Reintentar**, conserva una retícula geográfica matemática de referencia y reintenta en segundo plano de forma acotada mientras falten datos. El aviso desaparece al estar disponibles el PMTiles y el índice de lugares.

## Regenerar los datos

El orden importa: cada paso lee lo que escribió el anterior.

```text
build_heights.py, build_tiles.py, centro.py, build_traffic.py, build_furniture.py, build_courts.py, build_matches.py,
build_green.py, build_ground.py, compress_textures.py, build_surfaces.py, check_placement.py
```

`pipeline/check_placement.py` termina con error si un semáforo, parada, portería, partido o árbol queda sobre el asfalto o dentro de un edificio. Después de regenerar `city.pmtiles` hay que recargar la página: el navegador conserva el índice anterior.

## Sombra de la huella del Reloj (override documentado del build)

Para evitar un doble reloj superpuesto (extrusión vectorial más modelo GLB), este build conoce la huella PMTiles de **ID de elemento `81099`** en el centroide real **`[-98.7318009, 20.1275717]`**:

- Por defecto `buildings-3d` no filtra ese elemento: la huella se dibuja normalmente.
- Solo después de que `lod0.glb` del lugar correspondiente al Reloj (`model: true`, id o nombre que contiene `reloj`) termina de cargarse sin error, `map.ts` marca ese elemento con el estado `covered` y la huella deja de verse.
- Si el modelo del Reloj falla o deja de estar cargado, el estado se retira y la huella original vuelve a mostrarse.
- El mismo estado oculta los edificios que ya cubre una fachada texturizada (ver `CIUDAD.md`). Las constantes están en `src/style.ts` (`CLOCK_BUILDING_FEATURE_ID`, `CLOCK_BUILDING_CENTROID`, `CLOCK_BUILDING_FILTER`).

Este override depende del ID de elemento de este PMTiles en particular; si se regeneran las teselas con IDs distintos, debe actualizarse `CLOCK_BUILDING_FEATURE_ID`.

## Criterios cartográficos y de relieve

- **Paleta**: papel crema, terracota y salvia, con luz cálida direccional (`light` en estilo).
- **Leyenda de altura**: `measured` se presenta como **Altura registrada** (`#bf6748`), `floors` como **Según número de pisos** (`#ecd7b4`), `inegi` como **Medida en imágenes de INEGI (2017)** (`#dc9a63`), `google` como **Medida por satélite, Google (2023)** (`#86a3b3`) y `estimated` como **Sin dato, dibujado a 3 m** (`#b7bfa6`). Detalle en `ALTURAS.md`. La leyenda incluye además áreas verdes y los conteos reales de `info.json`.
- **Jerarquía vial**: carcasa con `interpolate` de zoom de nivel superior y rellenos por grupo (`major`, `secondary`, `local`, `path`), nombres de vía a lo largo de la línea y etiquetas de parques.
- **Glifos locales**: no se consulta ningún servidor de glifos (`glyphs` ausente en el estilo). MapLibre genera SDF localmente con TinySDF usando los alias tipográficos `Manrope Regular` y `Source Serif Semibold` definidos en `src/styles.css` sobre las fuentes variables empaquetadas por Fontsource.
- **Relieve Terrarium**: fuente `raster-dem` con codificación `terrarium`, exageración 1, `minzoom` y `maxzoom` del contrato. Un protocolo propio `pachuca-dem://` limita las peticiones al rango de zoom declarado y a teselas que intersectan el `bbox` (fuera de esa ventana sirve una tesela neutra plana a la cota de referencia para no provocar 404 ni cortes). Antes de activar el relieve se comprueba una tesela real; si no existe, el botón de relieve informa su estado sin disparar solicitudes fallidas masivas.
- **Elevación sin duplicar**: las extrusiones dejan `fill-extrusion-base` en su valor base (MapLibre suma la cota del DEM una sola vez). Los modelos colocan su origen en `MercatorCoordinate.fromLngLat(centro, cota)` donde `cota` proviene de `queryTerrainElevation` cuando el terreno está activo y es `0` cuando no lo está; dentro del glTF la base permanece en `y=0`.

## Arquitectura y rendimiento

- **Render bajo demanda**: con **Vida** encendida y tráfico, partidos o vuelos a la vista, el mapa se anima a unos 30 cuadros por segundo. Con **Vida** apagada y la cámara quieta no se pinta ningún cuadro.
- **DPR y detalle móvil**: relación de píxeles limitada a 1.5 en pantallas pequeñas y 2 en escritorio (`map.setPixelRatio`).
- **Three.js diferido**: `three` y `GLTFLoader` se importan con `import()` únicamente si hay lugares con `model: true`. Los chunks de Three y GLTFLoader quedan separados en la compilación.
- **Modelos 3D georeferenciados**: capa personalizada `landmarks-3d` que dibuja con `options.defaultProjectionData.mainMatrix` y matriz local de escala `(scale, -scale, scale)` tras rotación de ejes glTF a MapLibre. `lod0.glb` se carga primero (con guarda contra reintentos infinitos en elementos fallidos); `lod1.glb` se carga bajo demanda al acercarse (`z >= 17.2`, o `z >= 16.4` en el lugar seleccionado) dentro del encuadre.
- **Interfaz**: marca tipográfica, leyenda plegable, buscador de lugares por nombre o tipo (los 8 destacados y los de `lugares.json`), tarjeta de detalle con enlace `https` de fuente, controles de brújula/norte, zoom, 2D/3D, relieve y volver al centro, y pie de atribución con enlaces de `info.json`. Textos insertados con `textContent` y enlaces externos filtrados por protocolo seguro.

## Licencias

- **Código**: MIT (`LICENSE`).
- **Modelos 3D propios** (`public/landmarks/`): CC BY 4.0, crédito a groobybugs.
- **Datos** (`public/data/`, `pipeline/source/`): derivados de OpenStreetMap y Overture Maps, bajo ODbL 1.0. © OpenStreetMap contributors.
- **Alturas de edificios**: cálculo de este proyecto. Fuente: INEGI, Modelos Digitales de Elevación tipo superficie y terreno 1.5 m, 2025 (términos de libre uso); Google Open Buildings 2.5D Temporal, 2023 (ODbL 1.0).
- **Relieve**: Copernicus DEM GLO-30, © DLR e.V. 2010-2014 y © Airbus Defence and Space GmbH 2014-2018, provisto bajo COPERNICUS por la Unión Europea y ESA.

Proyecto independiente, sin aval de INEGI ni de las demás fuentes. Tráfico, partidos y vuelos son simulación; las fachadas son una recreación.
