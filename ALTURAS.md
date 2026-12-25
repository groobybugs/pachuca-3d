# Alturas de edificios

De 129 146 edificios, 113 866 (88 %) tienen altura de alguna fuente. Los otros 15 280, casi todos cuartos y bodegas chicas, se dibujan a 3 m y así lo dice la leyenda.

| `source` | Origen | Edificios |
|---|---|---:|
| `inegi` | Superficie menos terreno, modelos de 1.5 m de INEGI | 95 143 |
| `google` | Open Buildings 2.5D Temporal, año 2023 | 8 866 |
| `measured` | Etiqueta de altura en OpenStreetMap u Overture | 9 688 |
| `floors` | Número de pisos por 3 m | 169 |
| `estimated` | Sin dato, 3 m | 15 280 |

## Fuentes

- **INEGI**, Modelo Digital de Elevación tipo superficie y tipo terreno, 1.5 m, hojas F14D81 (B4, C3, C4, E2, E4, F1 a F4), edición 2025. Se obtuvo por fotogrametría de imágenes de satélite de 2017; no es LiDAR ni levantamiento en campo. Uso libre con crédito: https://www.inegi.org.mx/inegi/terminos.html. Las alturas son cálculo de este proyecto, no de INEGI.
- **Google Open Buildings 2.5D Temporal**, 2023, derivado de Sentinel-2. Resolución efectiva cercana a 4 m; Google reporta error medio de 1.5 m, evaluado fuera de América Latina. Licencia CC BY 4.0 u ODbL 1.0: https://sites.research.google/gr/open-buildings/temporal/.

## Regla

1. La etiqueta de OSM u Overture manda. Solo se corrige si queda muy por debajo (más de 4 m y más de 50 %) de dos mediciones que coinciden entre sí: 85 casos. Una etiqueta más alta se respeta, porque el edificio puede ser más nuevo que las imágenes.
2. INEGI: percentil 75 de los pixeles dentro de la huella, desde 2.2 m. La mediana queda corta porque el modelo suaviza las orillas de los techos.
3. Google, si INEGI no ve edificio (construido después de 2017) o si INEGI lo rebasa por más de 5 m en una huella menor de 300 m²: suele ser un árbol. Solo donde su presencia de edificio es de 0.5 o más.
4. Sin nada de lo anterior, 3 m.

Las medidas se redondean a 0.5 m. Las huellas se alinean con el modelo por celdas de 500 m (3 m como máximo) solo para leer la altura; su posición en el mapa no cambia.

## Comprobación

- INEGI contra Google, 78 522 edificios: diferencia media de 1.3 m.
- INEGI contra etiquetas de OSM, 9 730 edificios: sesgo de 0.0 m y diferencia media de 1.9 m.
- Torre de Posgrado: 87 m según Google, 94 m en OSM.

## Regenerar

```sh
python pipeline/build_heights.py   # descarga cerca de 900 MB la primera vez
python pipeline/build_tiles.py
python pipeline/centro.py
```
