# Vegetación 3D

Capa MapLibre `Vegetation3DLayer` (`id: 'vegetation-3d'`, `renderingMode: '3d'`) que dibuja árboles 3D procedurales en las posiciones reales de OpenStreetMap de toda la ciudad.

## Datos reales

- `public/data/plaza.geojson`: features con `properties.kind === 'tree'` de la plaza (127 puntos OSM verificados).
- `public/data/arboles.json`: array compacto `[lng, lat, crown_m, source]` con `source` en `node`, `row` o `wood` (árboles de la ciudad ya sin los 127 de la plaza). Se pide con `resolveLocalUrl('data/arboles.json')` y, si no existe o falla la respuesta, la capa sigue funcionando solo con `plaza.geojson`.
- Se leen `crown_m` y se deriva un tono determinista por posición/fuente; no se agregan árboles inventados ni posiciones sintéticas.

## Geometría procedural (`src/treeGeometry.ts`)

- 4 variantes de especie con tronco ramificado: laurel redonda (copa esférica), fresno alto (ornamental compacto), jacaranda ancha (copa ancha con acentos violeta sutiles) y ciprés esbelto (columna alta).
- LOD cercano: 5 a 7 blobs solapados de `IcosahedronGeometry` detalle 2, desplazamiento de ruido determinista, normales suaves que salen del centro de la copa y gradiente de verde profundo abajo a verde soleado arriba, con variación pequeña por blob. Como máximo 900 triángulos por árbol. Tronco `#8a6f55`.
- LOD económico (`buildTreeLodGeometry`): 60 a 90 triángulos, misma paleta y mismo gradiente, incluido el acento violeta de la jacaranda.
- Variación determinista por árbol derivada de su posición/OSM id: altura a partir de `crown_m`, rotación y tinte sutil.

## Render y escala a la ciudad (`src/vegetation.ts`)

- Rejilla espacial de celdas de 250 m construida una sola vez al cargar ambos orígenes de árboles.
- En cada cambio de cámara se consultan solo las celdas que intersectan `map.getBounds()` con padding de 250 m y que quedan dentro de ~900 m del centro del mapa; se dibujan como máximo 1200 árboles, ordenados por cercanía.
- Los buffers de instancias se rellenan únicamente cuando cambia el conjunto de celdas visibles; las capacidades de todos los `InstancedMesh` están preasignadas y no se crean objetos ni matrices por fotograma durante el movimiento de cámara.
- LOD: los 250 árboles más cercanos usan la geometría completa; el resto usa la versión económica. Máximo 13 draw calls: 4 variantes × (tronco + copa) cercanos, 4 mallas LOD y 1 sombra de contacto.
- Origen local flotante cercano al centro de cámara; las matrices se expresan respecto a ese origen y se rebasan cuando la cámara se aleja más de 1 km, evitando saltos de precisión lejos del Centro.
- Elevaciones: `map.queryTerrainElevation` se consulta solo para los árboles visibles, se cachea por árbol y se refresca en `idle`/`terrain`; las matrices se reescriben solo cuando el cambio supera 0.05 m.
- Sombra circular suave con alfa radial RGBA, `depthWrite: false`, `polygonOffset` y `toneMapped: false`.
- Carga diferida de Three: `vegetation.ts` usa importaciones solo de tipo e `import('three')` dentro de `ensureLoaded`; `treeGeometry.ts` recibe el namespace de Three, para que `three.module` quede en un chunk separado.
- Todos los `InstancedMesh` tienen `frustumCulled = false`. Iluminación equivalente a `district.ts` y renderer compartido con el `gl` de MapLibre.

## Visibilidad

- Visible cuando la capa está lista, el modo 3D está activo y `zoom >= 15.5`.
- La visibilidad no proyecta el origen a pantalla ni depende de proyectar un punto: sigue activa en acercamientos descentrados.
- Métodos `setMode3D(boolean)` e `isReady()` para el cableado en `main.ts` y `map.ts`.

## Pruebas

`tests/vegetation.test.ts` cubre:

- posiciones reales de los 127 árboles de `plaza.geojson` y parser del fixture compacto de ciudad;
- presupuesto de triángulos (cerca como máximo 900, lejos 60 a 90), normales unitarias finitas, salida determinista, luminancia de copa no menor a 0.10 y gradiente de color de las 4 variantes;
- sombra con alfa radial;
- matrices de instancia en metros locales, proyección local y rebase de origen a 1 km;
- constantes de rejilla (250 m), radio (900 m), tope (1200) y LOD cercano (250);
- visibilidad en zoom cercano descentrado y umbral de actualización de elevación.
