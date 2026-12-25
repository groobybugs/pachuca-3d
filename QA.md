# QA visual y de rendimiento

Script automatizado sin dependencias nuevas: `qa/visual.mjs`. Controla el binario instalado `playwright-cli`
mediante `child_process` en una sesion propia llamada `qa-visual` (headless) y siempre cierra solo esa sesion.

## Uso

Desde `pachuca/`:

```sh
node qa/visual.mjs --url http://127.0.0.1:4199/ --out /tmp/qa-visual
```

Opciones:

- `--url URL`: URL de la app ya servida (obligatoria).
- `--out DIR`: directorio de salida (obligatorio; se crea si no existe).
- `--views FILE`: vistas JSON alternas (por defecto `qa/visual-views.json`, relativo a este script).
- `--timeout MS`: timeout por espera de carga/idle (por defecto 45000).

Salida:

- `DIR/report.json`: estado, aserciones, metricas de carga, benchmark, renderer WebGL y datos por vista.
- `DIR/index.html`: hoja de contactos con todos los PNG y el resumen de aserciones.
- `DIR/NN-<id>.png`: capturas de cada vista.
- Codigo de salida `0` si todas las aserciones pasan; `1` si alguna falla o hay un error fatal.

## Que verifica

1. Abre la app y espera con timeout a que exista `window.__atlas`, el mapa este en `idle` y la capa de distrito
   haya terminado de cargar (o haya fallado de forma explicita).
2. Recorre `qa/visual-views.json` (20 vistas): overview z14 y z15.5, Centro z17.8, Reloj desde 4 lados,
   4 vistas de calle z20.1-20.5 con pitch 70 descentradas y mirando hacia afuera de la plaza, arboles de la
   Plaza de la Constitucion / Independencia, Cristo Rey, movil 390x844, modo 2D y modo Alturas. Cada vista
   aplica proyeccion/modo, llama `map.jumpTo`, espera `idle` y guarda un PNG.
3. Aserciones por vista:
   - `window.__atlas.districtLayer.active === true` para toda vista 3D con zoom >= 16 a <= 400 m de
     `[-98.7318009, 20.1275717]` (regresion de edificios que desaparecian de cerca). La vista Alturas usa
     z15.9 porque ese modo desactiva deliberadamente la capa de distrito; 2D no es 3D.
   - Sin errores de consola nuevos durante la vista (`console.error`, `error`, `unhandledrejection`).
   - PNG no vacio: se decodifica con `zlib` y se exige variacion de luminancia y colores unicos suficientes.
   - Sin errores de consola durante la carga inicial.
4. Benchmark `camera sweep`: orbita la camara durante unos 4 s y reporta p50/p95 de frame time, tareas JS
   largas (> 50 ms), draw calls y triangulos por frame, y nombre del renderer WebGL. Si el renderer es
   SwiftShader se imprime un aviso claro de que el FPS no representa una GPU real y nunca se falla por FPS.
5. Metricas de carga: numero de peticiones, KB transferidos y tiempo hasta el primer `idle`.

## Esquema de `qa/visual-views.json`

Cada entrada define `id`, `title`, `description`, `center: [lon, lat]`, `zoom`, `pitch`, `bearing`,
`projection` (`"3d"` o `"2d"`), `mode` (`"fachadas"` o `"alturas"`) y opcionalmente
`viewport: { width, height }` para vistas moviles. El script restaura la vista de escritorio
1280x720 y el modo 3D Fachadas antes del benchmark.
