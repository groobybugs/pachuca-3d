# USOS · Fachadas para edificios públicos reales

Cerca de la cámara (capas `district-3d` y `city-chunks-3d`), escuelas, hospitales, centros comerciales/mercados, templos y edificios de gobierno/culturales usan fachadas propias en lugar de parecer casas.

## Datos reales (sin red)

- `pipeline/source/osm_lugares.json`: © OpenStreetMap contributors (ODbL 1.0), extracto Overpass local.
- `public/data/city.pmtiles`, capa `buildings` en z16: se usa `feature.id` (campo `id` del MVT). Los fragmentos de un mismo `id` entre teselas z16 se unen (`unary_union`) en lon/lat antes de evaluar centroides o contención.

### Generación

```sh
python3 -B pipeline/build_uses.py
```

Salida: `public/data/usos.json` con forma:

```json
{"school":[...],"health":[...],"retail":[...],"worship":[...],"civic":[...]}
```

Reglas de correspondencia:

- Etiquetas OSM incluidas (exactas):
  - `school`: `amenity=school`, `amenity=university`, `amenity=college`.
  - `health`: `amenity=hospital`.
  - `retail`: `amenity=marketplace`, `shop=mall`, `shop=supermarket`.
  - `worship`: `amenity=place_of_worship`.
  - `civic`: `amenity=theatre`, `amenity=library`, `amenity=townhall`.
- Feature poligonal (way cerrado con geometría inline en el extracto): toma **todos** los edificios cuyo **centroide** está dentro del polígono. Por eso un polígono grande de campus escolar/universitario incluye los edificios dentro del campus, tal como especifica la regla.
- Feature puntual (`node` con `lon`/`lat`): toma **solo el edificio que contiene el punto** (si varios lo contienen por solape, se elige el de menor área y desempate por id).
- Relaciones del extracto sin geometría de miembros (solo `bounds`): se omiten; **no se inventan polígonos ni posiciones** a partir de cajas envolventes.
- Prioridad para que un id no quede en dos grupos: `worship`, `health`, `civic`, `retail`, `school`.
- Cada lista se ordena de forma ascendente. El script imprime el conteo por grupo.

## Estilos de muro (índices 10 a 14 de `WALL_STYLES`)

Los índices 0 a 9 de `WALL_STYLES` no se reordenan ni cambian. Se añaden al final:

| Índice | Grupo | `style` | Aspecto (decorativo, representativo) |
| --- | --- | --- | --- |
| 10 | `school` | `school` | Muro blanco, banda inferior verde y ventana corrida ancha de aula |
| 11 | `health` | `health` | Muro blanco, banda celeste/azul claro y ventanas horizontales largas |
| 12 | `retail` | `retail` | Paneles gris claro, franja de color lisa (sin texto) y cristal de tienda grande a nivel de calle |
| 13 | `worship` | `worship` | Cantera pálida, ventanas altas de arco y contrafuertes de piedra |
| 14 | `civic` | `civic` | Cantera con columnas y ventanas altas |

Todo lo gráfico es **representativo y decorativo**: bandas, proporciones de vanos, columnas, contrafuertes y franjas no son mediciones por edificio. No hay texto, logotipos ni cruces rojas. Cada tesela de muro cubre un crujía de `3.3 m` × planta de `3.2 m` (convención existente `WALL_BAY_METERS`/`STOREY_METERS`), y la zona de muestreo del pretil (`u≈0.1`, `v≈0.84`) queda en muro liso.

## Asignación y render sin draw calls extra

- `chooseWallVariant({ ..., use })` acepta un índice de estilo de uso (`use`, 10..14). Si está presente y dentro de 10..14 (y `< wallCount`), devuelve ese índice.
- Para un edificio **normal** (`use` indefinido) el resultado es exactamente el de antes (`id % 8` vía `NEAR_WALLS_BY_FAR`, y pool sobrio limitado a 0..9 para >5 pisos). Los estilos 10..14 **nunca** se eligen para edificios normales, ni siquiera con `wallCount = 15`.
- `BuildGeometryOptions.useById` (mapa `id -> índice de estilo 10..14`, construido por `buildUseStyleMap(usos)`) conecta tanto `buildDistrictGeometry` (`district-3d`, en `src/district.ts`) como `buildGeometryData` en el worker de `city-chunks-3d` (`src/chunkWorker.ts`).
- Los muros siguen agrupados por bucket de estilo de muro (`wallBuckets`), y solo se emiten buckets no vacíos (`built.walls`). Por tanto **no se crea ningún draw call por edificio**: como mucho existen los buckets de los 5 estilos de uso presentes en la zona, con el mismo material compartido de `createFinishes`.

## Carga única de `usos.json` y cableado

- `loadUses(url?)` en `src/district.ts` sigue el patrón idempotente de `green.ts`: caché de promesa por URL (una sola descarga y parseo compartido), URL relativa `data/usos.json` (vía `resolveLocalUrl`), `fetch` sin `force-cache` y degradación a grupos vacíos si el archivo no está disponible.
- `CityChunksLayer` (`src/cityChunks.ts`) espera `loadUses()` junto al resto de su init y envía `usos` en el mensaje `init` del worker (`ChunkWorkerInitMessage.usos`). El worker construye `useById` una vez por `init`.
- `District3DLayer` (`src/district.ts`) carga `loadUses()` en su `ensureLoaded` y pasa `useById` a `buildDistrictGeometry`.
- No se editan `map.ts`, `main.ts`, `style.ts` ni `index.html`. Ambas capas 3D ya instanciadas por el coordinador aplican los estilos automáticamente; también quedan exportadas las funciones puras (`parseUsesData`, `buildUseStyleMap`, `USE_WALL_STYLE_INDEX`) y `loadUses` por si el coordinador quiere precargarlas.

## Verificación

- `tests/uses.test.ts`: grupos ordenados y disjuntos, ids existentes en `city.pmtiles` (leyendo PMTiles local vía fuente en memoria, sin red), estilo por grupo en `chooseWallVariant` y en geometría agrupada, 5,000 ids normales sin cambios (con y sin `wallFinishes`, bajos y >5 pisos), texturas 10..14 generadas sin error y `loadUses` idempotente sin `force-cache`.
- `tests/finishes.test.ts`: actualizado a 15 estilos de muro; los tests existentes validan generación de todas las texturas y sus paletas.
