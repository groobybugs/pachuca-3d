# Centro de Pachuca: distrito real extraido de `city.pmtiles`

Este documento describe el distrito peatonal del Reloj Monumental de Pachuca generado sin red, sin datos sinteticos y sin sustitutos. La fuente local es `public/data/city.pmtiles` (teselas vectoriales z12-z16, capas `buildings`, `roads` y `parks`).

## Archivos

| Archivo | Contenido |
| --- | --- |
| `pipeline/centro.py` | Extraccion, fusion por ID, proyeccion local, plaza esquematica, escritura de JSON y QA independiente. |
| `public/data/centro.json` | Salida compacta y determinista: `origin`, `buildings`, `plaza`, `trees`. |
| `qa/centro-report.json` | Reporte de conteos, errores de centro contra la fuente, invariantes y cobertura. |
| `CENTRO.md` | Este documento. |

## Contrato de `public/data/centro.json`

```json
{
  "origin": [-98.7318009, 20.1275717],
  "buildings": [
    {"id": 79635, "h": 3.0, "source": "estimated", "rings": [[[east, north]]]}
  ],
  "plaza": [[east, north]],
  "trees": []
}
```

- `origin`: centroide real del Reloj Monumental (OSM way `207202263`, tomado de `DATA.md`).
- `buildings[].id`: ID entero de la fuente PMTiles, unico y ordenado ascendente.
- `buildings[].h`: altura en metros, conservada tal como viene en la tesela.
- `buildings[].source`: `measured`, `floors` o `estimated`, conservado de la fuente. `measured` significa altura explicita reportada por la fuente, no levantamiento de campo.
- `buildings[].rings`: primer anillo exterior y luego huecos, en metros locales `[este, norte]`, sin repetir el ultimo punto.
- `plaza`: un solo anillo exterior, en las mismas unidades, sin repetir el ultimo punto.
- `trees`: `[]` (ver seccion de arboles).

## Proyeccion local

Cada coordenada se decodifica de la tesela MVT a longitud/latitud y luego se proyecta con radio terrestre `6371008.8 m`, relativa al origen y escalada por `cos(lat0)`:

```text
este   = R * rad(lon - lon0) * cos(lat0)
norte  = R * (ln(tan(pi/4 + lat/2)) - ln(tan(pi/4 + lat0/2))) * cos(lat0)
```

con `R = 6371008.8`, `lon0 = -98.7318009`, `lat0 = 20.1275717`. El resultado son metros locales aproximados de terreno, con Y hacia el norte. Las coordenadas se redondean a 2 decimales para compactar el JSON.

## Extraccion y fusion de edificios

1. Se cubren 410 m de radio de terreno alrededor del origen, margen sobre el radio de corte de 310 m. Eso selecciona 6 teselas z16: `(14793,29025)`, `(14793,29026)`, `(14794,29025)`, `(14794,29026)`, `(14795,29025)`, `(14795,29026)`.
2. Se decodifican 4,652 instancias de `buildings` (4,470 IDs unicos) desde `city.pmtiles` con `pmtiles.reader`, `gzip` y `mapbox_vector_tile`.
3. Cada ID se fusiona entre costuras de teselas con `shapely.ops.unary_union` en metros locales. 45 edificios tocaban mas de una tesela; sus partes aisladas pueden tener el centro desplazado hasta 35.83 m, por eso no se usa una tesela aislada.
4. Se conserva el edificio si el centroide de la geometria fusionada cae a 310 m o menos del origen. Quedan **644 edificios**.
5. Se excluye el ID **81099** (Reloj Monumental), presente en la fuente con centro local `(0.029, 0.001)` m. Ningun otro edificio se descarta dentro del radio.
6. Se conservan `h` y `source`; si dos teselas repiten un ID, sus propiedades deben coincidir. Se validan anillos, poligonos, IDs, alturas y fuentes antes de escribir.

Resultado: 644 edificios, 45 fusionados entre costuras, alturas de 2.0 a 30.0 m (mediana 3.0 m). Fuentes: 247 `measured`, 1 `floors`, 396 `estimated`. Huella total media 301.5 m2; mediana 211.4 m2.

## Plaza: esquema defendible, no levantamiento

La plaza es **esquematica**. No se inventa un poligono catastral ni precision de campo. Se deriva de la geometria real decodificada de banquetas y cruces peatonales:

- Se toman los vertices de vias `footway` y `pedestrian` decodificadas a 25 m o menos del origen (16 vertices).
- Se calcula su envolvente convexa: 7 vertices, area 1007.14 m2.
- Contiene el origen y la huella completa del Reloj; no se traslapa con ningun edificio (area de interseccion 0.0 m2). El edificio mas cercano queda a 2.404 m y la linea central de una vialidad mayor circundante a 18.912 m.
- El resultado es estable para umbrales de 24 a 28 m.

Anillo resultante en metros locales:

```json
[[3.87,-22.48],[-5.23,-17.72],[-19.79,-9.87],[-6.63,17.71],[6.11,22.89],[12.83,19.67],[17.45,6.23]]
```

La plaza representa el nucleo peatonal central dentro de las vialidades que rodean al Reloj (Allende, Bravo, Zaragoza y Matamoros). No sustituye un plano de espacio publico ni debe citarse como limite oficial.

## Arboles

`trees` es `[]`. Las capas vectoriales locales de `city.pmtiles` son solo `buildings`, `roads` y `parks`; no existe capa de arboles ni cache local de nodos OSM `natural=tree`. No se generaron arboles ficticios ni se consulto la red.

## QA independiente y cobertura

`qa/centro-report.json` contiene un QA que vuelve a leer `centro.json` y vuelve a decodificar `city.pmtiles`:

- Fusiona las huellas fuente en metros EPSG:3857 y calcula el centroide fuente; recalcula el centroide del JSON con la formula shoelace en Python puro. Los errores de centro son de redondeo: maximo **0.0061 m**, mediana **0.0027 m**, percentil 95 **0.0047 m** (peor ID 81142).
- Conteo y IDs: 644 contra 644, coincidencia total. Cero discrepancias de `h`/`source`.
- Area: el error relativo maximo frente a la fuente escalada por `cos^2(lat0)` es 0.26%, por redondeo a 2 decimales.
- Invariantes: todos pasan. Centroide maximo a 309.72 m; coordenada absoluta maxima 327.01 m, dentro de la cobertura de 410 m. Sin anillos cerrados duplicados, sin IDs duplicados, sin interseccion plaza-edificios.
- Cobertura: no faltan edificios dentro de 310 m salvo el Reloj excluido intencionalmente. La cuantizacion z16 y la simplificacion de tesela limitan el detalle fino; las alturas son atributos de fuente, no mediciones de campo.

## Reproducir

Desde `pachuca/`, con las dependencias locales ya instaladas (`shapely`, `mapbox-vector-tile`, `pmtiles`, `mercantile`):

```sh
python3 -B pipeline/centro.py
```

La ejecucion imprime `PASS` y sale con codigo 0. No usa red, servidores, navegadores ni rutas personales; es determinista y reescribe solo `public/data/centro.json` y `qa/centro-report.json`.

## Atribucion

Edificios: Overture Maps Foundation y contribuidores de OpenStreetMap (ODbL 1.0). Vialidades y parques: contribuidores de OpenStreetMap (ODbL 1.0). Ver `public/data/info.json` y `DATA.md`.
