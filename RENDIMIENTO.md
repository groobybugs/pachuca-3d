# Rendimiento y presupuestos de carga

Presupuestos comprobados por `scripts/size-report.mjs`: **JS inicial <= 330 KiB gzip**, **cada GLB <= 250 KiB** y **datos de primera vista <= 1.2 MiB gzip** (excluye `lod1.glb` diferidos, chunks JS diferidos, `data/city.pmtiles` que se consulta por rangos y las teselas opcionales `data/dem/` del relieve). El script imprime tamaño crudo y gzip de cada activo de `dist/` y sale con código 1 si se excede algún presupuesto.

## Estado actual

| Medición | Valor | Presupuesto |
|---|---:|---:|
| JS inicial gzip | 326.3 KiB | 330 KiB |
| Datos de primera vista gzip (53 activos) | 816.9 KiB | 1228.8 KiB |
| GLB más pesado (`estadio-hidalgo/lod1.glb`) | 246.5 KiB | 250 KiB |

## Antes y después

Medición de la primera optimización, con menos capas que hoy.

### JavaScript inicial

| Medición | Antes (primera versión) | Después |
|---|---:|---:|
| JS inicial gzip | 504,755 B (492.9 KiB; un solo chunk `index`) | **311,134 B (303.8 KiB)** |
| Chunks iniciales | `index` 1,866.04 kB (gzip 506.14 kB) | `index` 76.51 kB / 26.25 kB gzip + `maplibre` 1,057.00 kB / 285.76 kB gzip |
| `three` | dentro del `index` inicial | chunk diferido separado: 688.85 kB / **177.69 kB gzip** |
| Otros diferidos | `GLTFLoader` 46.04 kB / 13.66 kB gzip; `finishes` 28.58 kB / 9.50 kB gzip | `GLTFLoader` 45.04 kB / 13.33 kB gzip; `finishes` 28.58 kB / 9.50 kB gzip; `districtGeometry` 16.66 kB / 7.22 kB gzip |
| `modulepreload` | ninguno | solo `maplibre`; **cero precargas para chunks diferidos** |

`vite.config.ts` separa `maplibre-gl` en su propio chunk y no precarga ninguno diferido. Las capas importan `three` solo como tipo y lo cargan con `import()`, así que no entra al JS inicial.

### Modelos GLB

| GLB | Antes crudo | Después crudo | % | Gzip antes | Gzip después | Presupuesto 250 KiB |
|---|---:|---:|---:|---:|---:|---:|
| `reloj-monumental/lod0.glb` | 297,000 B | **112,732 B** | **38.0 %** | 68,001 B | 54,409 B | OK |
| `reloj-monumental/lod1.glb` | 488,652 B | **161,860 B** | **33.1 %** | 89,811 B | 66,605 B | OK |
| `cristo-rey/lod0.glb` | 180,404 B | **64,504 B** | **35.8 %** | 64,759 B | 45,235 B | OK |
| `cristo-rey/lod1.glb` | 416,752 B | **110,116 B** | **26.4 %** | 119,039 B | 66,663 B | OK |

Todos quedan por debajo del **45 %** del tamaño anterior.

### Datos de primera vista

| Medición | Antes | Después |
|---|---:|---:|
| Total gzip primera vista (27 → 28 activos) | 1,057,447 B (1032.7 KiB) | **833,908 B (814.4 KiB)** |
| Presupuesto | 1,258,291 B (1.2 MiB) | **66.3 % del presupuesto** |

Los GLB `lod0` de ambos modelos suman 177,236 B crudos (102,863 B gzip) frente a 477,404 B crudos antes.

## Formato de los GLB

- Vértices idénticos soldados en geometría indexada: `cristo-rey lod0` 3,828 -> 1,160 vértices; `lod1` 9,888 -> 2,682; `reloj-monumental lod0` 6,690 -> 2,866; `lod1` 11,604 -> 4,652. Índices `uint16` (todos los conteos son < 65,536).
- `extensionsUsed`/`extensionsRequired`: `KHR_mesh_quantization`.
- `POSITION`: `SHORT` normalizado int16 con traslación/escala del nodo para conservar exactamente los límites originales (`y=0..40` y `y=0..33`). Error máximo de posición frente a los GLB originales: **0.302 mm** (< 1 cm).
- `NORMAL`: `BYTE` normalizado int8. `COLOR_0`: `UNSIGNED_BYTE` normalizado uint8. `_PANEL`: `UNSIGNED_BYTE` escalar sin normalizar, preservado por vértice.
- `TEXCOORD_0`: el escritor usa `UNSIGNED_SHORT` normalizado cuando todo el rango UV cae en `[0, 1]`; estos dos modelos usan texturas con repetición y UV fuera de `[0, 1]`, por lo que mantienen `FLOAT` (VEC2) para no alterar el muestreo. El validador acepta ambas formas.
- Alineación de 4 bytes en todas las vistas del buffer BIN y en los chunks JSON/BIN.

## Comandos y comprobaciones

```sh
cd pachuca
python3 geometry/generate_landmarks.py --clock-only
python3 geometry/generate_landmarks.py --cristo-only
python3 geometry/validate_landmarks.py
node scripts/verify-glb.mjs /tmp/pachuca-old-landmarks
pnpm test
pnpm exec vite build --outDir /tmp/size-dist
node scripts/size-report.mjs /tmp/size-dist
```

- `validate_landmarks.py` decodifica los accesores normalizados, aplica traslación/rotación/escala (matriz o TRS) y la inversa transpuesta a las normales, comprueba `KHR_mesh_quantization`, límites, texturas, UV, colores, AO, siluetas, normales y presupuestos del 45 %.
- `scripts/verify-glb.mjs` parsea los GLB nuevos y los originales con el `GLTFLoader` real de three 0.170 en Node (solo sustituye la decodificación de imágenes de textura) y compara los triángulos ya transformados al espacio de mundo. Resultado: 4/4 GLB con error máximo de 0.250–0.302 mm.
- `scripts/size-report.mjs` reporta cada activo crudo y gzip, sigue los `import` estáticos desde el HTML de entrada para identificar el JS inicial y verifica que ningún `modulepreload` apunte a un chunk diferido.

## Estado actual

| Medición | Valor | Presupuesto |
|---|---:|---:|
| JS inicial gzip | 326.3 KiB | 330 KiB |
| Datos de primera vista gzip | 816.9 KiB | 1228.8 KiB |
| GLB más pesado (`estadio-hidalgo/lod1`) | 246.5 KiB | 250 KiB |

- **Carga diferida**: bloques de ciudad y capas adicionales (canchas, partidos, mobiliario, parques, vuelos) entran con `import()` después del mapa.
- **Verde y suelos** en `superficies.pmtiles`: se baja solo lo visible.
- **Relieve** en WebP sin pérdida con escalón de 0.25 a 1 m según el zoom: de 6.5 a 1.9 MB.
- **Texturas** en WebP (`pipeline/compress_textures.py`): de 241 a 76 KB. Los PNG originales quedan en `pipeline/textures/`.
- **Reposo**: con Vida apagada y cámara quieta, 0 cuadros por segundo. Las cotas que faltan se piden otra vez al llegar relieve (evento `terrain`), no en cada `idle`.
- **JSON compartidos** (`sharedJson` en `src/data.ts`): cada archivo se pide y se interpreta una sola vez.
- **Animación** a unos 30 cuadros por segundo con un solo temporizador compartido (`requestAnimationRepaint`), y solo si algo animado está a la vista.

## Primera visita (2026-12-25)

Pantalla de celular, procesador frenado 4 veces y red simulada con HTTP/2. Mediana de 3 corridas alternadas, antes y después:

| Medición | 4G normal (9 Mbps, 85 ms) | 4G lento (1.6 Mbps, 150 ms) |
|---|---:|---:|
| Centro con fachadas | 2.9 a 2.3 s | 8.2 a 6.1 s |
| Primeros 4 bloques con fachadas | 19.3 a 4.0 s | 27.7 a 9.5 s |
| Datos bajados | 2708 a 1865 KB | 2825 a 1892 KB |

Esa medición contaba solo los bloques ya pedidos. Con la cámara quieta se pedían 4 de 11 y los demás esperaban a que alguien moviera el mapa. Ahora cada bloque que termina pide el siguiente: los 11 quedan listos a los 4.4 s en 4G normal y a los 11.9 s en 4G lento, y con el tráfico por zonas se bajan entre 20 y 63 KB menos que antes.

Qué lo logró:

- **Lecturas en paralelo** (`src/archive.ts`): Chrome atiende en fila los rangos de una misma URL. Con una dirección por pedazo, 16 lecturas bajaron de 700 a 160 ms en el sitio público, y el mapa y el trabajador comparten la copia guardada.
- **Un vecino en vez de dos** al fusionar edificios entre teselas: resultado idéntico en las 347 teselas de z16.
- **Altura del suelo** (`cacheTerrainZoom`): MapLibre recalculaba las teselas visibles en cada consulta y eso era el 45 % del procesador al cargar. Diferencia contra el original: 0 en 2400 puntos.
- **Asentado de edificios** con más trabajo por cuadro cuando la cámara está quieta.
- **Three.js** solo con las piezas que se usan (`src/threeLite.ts`): de 689 a 532 KB.
- **Centro pedido al arrancar**, en paralelo con el mapa. Los hitos a más de 2.5 km y las copas planas de 2D se bajan cuando hacen falta.

## Acercar y alejar (2026-12-25)

Misma pantalla y mismo freno de procesador, yendo y viniendo entre z14 y z17.6 con una animación de 0.9 s:

| Medición | Antes | Después |
|---|---:|---:|
| Vista completa al acercar, desde que empieza el zoom | 2.0 s | 1.0 s |
| Cuadros de más de 50 ms al acercar | 13 a 19 | 3 a 11 |
| Trabajo de dibujo al acercar | 2.4 s | 1.9 s |

- **Los bloques texturizados se guardan** al salir de la vista o alejarse. Antes se destruían bajo z16 y se rehacían al volver (ver `CIUDAD.md`).
- **Estado por edificio en vez de `setFilter`**: MapLibre ya no rehace ni olvida sus teselas en cada zoom.
- **Un bloque entra o sale por cuadro**. Se probó con 3 y con todos a la vez: la vista termina igual, porque manda la animación de 0.9 s, y los tirones crecen.
- **Cruce de teselas con el relieve** (`cacheTerrainCoords`): MapLibre lo repetía en cada cuadro para cada fuente.
- **Ciclo de repintado bajo z16**: la lista de edificios ocultos era un arreglo nuevo en cada consulta y volvía a aplicar el filtro cada 0.7 s sin que nada cambiara.
- **Tráfico por zonas** (ver `VIDA.md`): la primera vista baja 9.7 KB en vez de 221 KB.
- **Bloques fuera de la cámara**: Three.js los descarta con una esfera por bloque (`fitBounds` en `src/cityChunks.ts`). En la vista inicial, de 862 mil a 354 mil triángulos y de 184 a 69 llamadas de dibujo. Con la cámara baja y cerca, de 828 mil a 226 mil.
- **Tráfico oculto en reposo**: en 2D o bajo z16.2 pedía un cuadro tras otro para vehículos que no se dibujan. Con la cámara quieta, de 4 o 5 cuadros cada 3 s a 0.
- **Cotas del Centro**: sus 644 edificios se consultan al mover la cámara o al llegar relieve, no en cada reposo.

## Alineación de las capas propias

`placeLocalFrame` (`src/mapUtils.ts`) es la única forma correcta de colocar metros locales en el mapa. `meterInMercatorCoordinateUnits()` de MapLibre usa otro radio terrestre (6 371 008.8 m) y sirve para alturas; en horizontal corría edificios, árboles y coches 0.11 % de su distancia al origen, hasta 7 m en las orillas. `tests/localFrame.test.ts` lo vigila en las cuatro esquinas.

Mientras baja el relieve fino, MapLibre responde alturas del burdo. `src/map.ts` reenvía el evento `terrain` al llegar cada tesela para que todas las capas se vuelvan a asentar.
