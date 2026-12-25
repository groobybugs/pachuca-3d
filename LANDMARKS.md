# Hitos de Pachuca de Soto

Cinco sitios icónicos dentro del rectángulo piloto `[-98.795, 20.050, -98.710, 20.155]` (oeste, sur, este, norte, WGS84). Hay modelo 3D solo donde una publicación consultada da la altura. El resto queda como punto de interés.

Geometría original del proyecto local Pachuca 3D. Licencia CC-BY-4.0. No hay texturas de terceros ni nombres de autores inventados. Las medidas intermedias que no cita una fuente son esquema de silueta, no un levantamiento.

## Sitios

| id | modelo | center [lon, lat] | altura | fuente del punto |
| --- | --- | --- | --- | --- |
| reloj-monumental | si, lod0 y lod1 | -98.7318009, 20.1275717 | 40 m | OpenStreetMap |
| cristo-rey | si, lod0 y lod1 | -98.7214, 20.1304 | 33 m | Wikipedia |
| templo-san-francisco | no | -98.7311, 20.1211 | no publicada | Wikipedia |
| teatro-hidalgo | no | -98.73557778, 20.12305278 | no publicada | Wikipedia |
| palacio-municipal | no | -98.73, 20.12694444 | no publicada | Wikipedia |

El índice está en `public/landmarks/index.json`.

## Reloj Monumental

Torre neoclásica de cantera en la Plaza Independencia, inaugurada el 15 de septiembre de 1910. Cuatro caras hacia los puntos cardinales.

Medidas usadas como dato citado:

- Altura 40 m, de la base al punto más alto modelado. La página de México es Cultura dice: "Torre de estilo neoclásico, de 40 metros de altura." Esa URL es `height_source` del manifiesto.
- Planta 12.94 m x 12.94 m y cuatro niveles (entrada, balcón, esculturas, techo metálico). Wikipedia.
- Cuatro esculturas de mármol de Carrara, 3 m, una por costado. Wikipedia y la ficha de Turística Hidalgo.
- Cúpula de lámina de cobre. Wikipedia. El color del material `cobre` es la pátina verde habitual, no una altura distinta.

Corroboración de coordenadas: el pin de Wikipedia y el centro del way OSM 207202263 (`https://www.openstreetmap.org/way/207202263`) distan unos 17 m. El modelo usa el centro de la huella de OpenStreetMap. El tag OSM `ele=40` no se usa como altura: `ele` es elevación y Pachuca está cerca de 2400 m.

El esquema, no medido, reparte los 40 m en arco de acceso, cuerpo con columnas, relojes, estatuas y cúpula. Las columnas, el número de dovelas y la hora 10:10 de las manecillas no están contados en una fuente. Los paneles son `0 piedra`, `1 vidrio`, `2 cobre`, `3 marmol`, `4 metal`.

## Cristo Rey

La ficha de Wikipedia registra estatua de 23 m, base de 10 m y altura total de 33 m, en cantera, en el cerro de Santa Apolonia. El modelo mide 33 m: pedestal de 10 m y figura de 23 m. La planta del pedestal, la envergadura de los brazos y la pose son esquema. No se encontró una segunda página oficial que repitiera la cifra en esta pasada, ni un claim P2048 en Wikidata.

Coordenada: Wikipedia/Wikidata `20.1304, -98.7214`. La precisión declarada en Wikidata es gruesa. OSM solo tiene el nodo mirador 4755141421, a unos 104 m. El ancla del modelo es el pin de Wikipedia, no el mirador.

El GLB es una interpretación esquemática original del proyecto, no un levantamiento ni una reconstrucción métrica de la escultura. El pedestal de 10 m usa escalones y cornisa; la figura de 23 m tiene manto drapeado con pliegues verticales, hombros, mangas abiertas con manos, cuello, cabeza con volúmenes de cabello y barba. La planta del pedestal, la envergadura de los brazos (16.6 m en el esquema), los pliegues y el parecido facial son decisiones de modelado, no mediciones. No hay afirmaciones de exactitud de levantamiento.

## Sin modelo

- Templo y exconvento de San Francisco: la ficha deja vacías `altura_torre` y `altura_nave`.
- Teatro Hidalgo Bartolomé de Medina: la ficha publica 453 localidades y deja `altura` vacía.
- Palacio Municipal (Casa Rule): la ficha publica 1307 m2 y no una altura.

Sin altura publicada no hay GLB. No se estimó una altura de pisos.

## Geometría

- glTF 2.0 binario, metros, +X este, +Y arriba, -Z norte.
- Transformación de nodo identidad. La base queda en y=0. El punto más alto coincide con `height_m`.
- Cada primitiva trae `NORMAL` unitario y `_PANEL` escalar entero sin signo, sin normalizar.
- Materiales metallic-roughness embebidos. Sin texturas externas. Reloj incorpora cinco texturas PNG procedurales originales: cantera clara en sillares de 1.10 m por hilada de 0.64 m, banda lisa para columnas/cornisas, pátina verde de cobre, mármol y bronce oscuro. La carátula opaca marfil tiene aro casi negro, números romanos gruesos I a XII y manecillas a las 10:10 en las cuatro caras.
- El Reloj trae `TEXCOORD_0` y `COLOR_0`. La cantera repite 3.3 m por 3.2 m (tres bloques y cinco hiladas), con v=0 abajo; columnas, cornisas, arco y zócalo usan la banda lisa sin juntas. El cobre repite cada 6 m. RepeatWrapping y colores reales en texturas; color de vértice casi blanco para iluminación y oclusión. Cobre `metallicFactor=0.05`, carátula `0`, bronce `0.15` para lectura sin mapa de entorno.
- Las texturas se generan con biblioteca estándar (PNG zlib), sin Pillow ni recursos externos. `--clock-only` escribe únicamente los dos GLB del Reloj y `--cristo-only` escribe únicamente los dos GLB de Cristo Rey. El modo completo regenera ambos modelos, índice y manifiestos. Las estatuas del Reloj son siluetas drapeadas esquemáticas, sin brazos abiertos.
- Cristo Rey incorpora una textura PNG procedural original de cantera clara con juntas sutiles de sillares de 1.2 m (mosaico de 4.8 m, cuatro bloques por lado), `TEXCOORD_0`, `COLOR_0` con oclusión ambiental horneada en vértices, normales suavizadas en la figura y `metallicFactor=0` para lectura sin mapa de entorno. La malla tiene componentes cerrados con normales consistentes; lod0 y lod1 comparten el mismo eje, centro y altura total de 33 m.

## Regenerar

Desde `pachuca/` (raíz final del proyecto):

```sh
python3 geometry/generate_landmarks.py
python3 geometry/validate_landmarks.py
```

Para regenerar solo el Reloj sin tocar índice, manifiestos ni otros modelos:

```sh
python3 geometry/generate_landmarks.py --clock-only
python3 geometry/validate_landmarks.py
```

Para regenerar solo Cristo Rey, escribiendo únicamente sus dos GLB sin tocar Reloj, índice, manifiestos ni vistas previas:

```sh
python3 geometry/generate_landmarks.py --cristo-only
python3 geometry/validate_landmarks.py
```

Solo biblioteca estándar. No usa npm.

## English

Five iconic sites in the pilot bbox. GLB models exist only for the Reloj Monumental (cited 40 m, plan 12.94 m, 3 m statues, copper roof) and Cristo Rey (Wikipedia infobox: 23 m statue, 10 m base, 33 m total). San Francisco, Teatro Hidalgo and the municipal palace have published coordinates but no reliable building height, so they are POIs. Intermediate proportions are schematic. Cristo Rey is an original schematic interpretation with sculpted draped robe folds, open arms and hands, head with hair and beard volumes, stepped stone pedestal with cornice, pale procedural cantera texture with subtle 1.2 m block joints, baked vertex AO and `metallicFactor=0`; it makes no survey-accuracy claims. `--cristo-only` writes only the two Cristo Rey GLBs. Credit is the generic project team. License CC-BY-4.0.
