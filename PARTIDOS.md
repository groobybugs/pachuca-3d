# Partidos en vivo sobre canchas reales (Pachuca)

Capa 3D de partidos simulados y deterministas sobre canchas reales de OpenStreetMap, construida
sin red a partir de `pipeline/source/osm_verde.json` (ODbL, OpenStreetMap contributors) y del
contorno del Estadio Hidalgo (way `473611576`) en `pipeline/source/osm_lugares.json`.

## Archivos

- `pipeline/build_matches.py` — generador offline reproducible:
  `python3 -B pipeline/build_matches.py`.
- `public/data/partidos.json` — lista compacta JSON.
- `src/matchMath.ts` — simulación pura determinista (sin DOM ni three.js) y utilidades geométricas.
- `src/matches.ts` — `Matches3DLayer(map, MercatorCoordinate)` (`CustomLayerInterface` de MapLibre).
- `tests/matches.test.ts` — pruebas Vitest de datos, tamaños por equipo, contención, determinismo,
  presupuesto gráfico y pausa de `triggerRepaint`.

## Formato de `partidos.json`

Arreglo de tuplas compactas:

```
[sport, lng, lat, length_m, width_m, heading]
[sport, lng, lat, length_m, width_m, heading, "stadium"]   // solo la cancha dentro del Estadio Hidalgo
```

- `sport`: uno de `soccer`, `futsal`, `basketball`, `tennis`, `volleyball`. Canchas sin `sport`
  u otros deportes (`baseball`, `skateboard`, etc.) no generan partido.
- `length_m`, `width_m`: lados del rectángulo mínimo rotado (mínimo `minimum_rotated_rectangle`
  de Shapely proyectado localmente en metros), con `length_m >= width_m`. Solo se conservan
  polígonos cuyo **fill** `area / area(rect) > 0.8`.
- `heading`: rumbo brújula en grados (horario desde el Norte, `[0, 180)`) del eje largo (`length_m`).
- Flag `"stadium"`: séptimo elemento presente únicamente en la cancha cuyo polígono está cubierto
  por la huella del Estadio Hidalgo (`103732616`, fútbol ~106.8 × 74.4 m).
- Total generado: 182 canchas (79 basketball, 63 soccer, 33 tennis, 6 futsal, 1 volleyball), 1 con `"stadium"`.

## Simulación (`src/matchMath.ts`)

- `MatchSimulation(pitch, seed?)`: pasos con `step(dt)` (`dt` en segundos, acotado a `0..0.1`), RNG
  mulberry32 determinista y cero asignaciones de heap por paso. Coordenadas locales `(x, y)` en metros
  respecto al centro de la cancha: `x` a lo largo de `length`, `y` a lo largo de `width`.
- Tamaños por equipo (`team` = `0` o `1`; el árbitro tiene `team = -1` e `isReferee = true`):
  - Soccer: 11 por lado si `length_m >= 80`, 7 si `45 <= length_m < 80`, 5 si `< 45`, más 1 árbitro.
  - Futsal: 5 por lado más 1 árbitro.
  - Basketball: 5 por lado (dribbling y arcos de tiro parabólicos a 3.05 m, rebotes e inbound).
  - Tennis: 2 por lado (dobles, saques, vuelos con altura de red garantizada y rebote/rally).
  - Volleyball: 6 por lado (saque, recepción/bump, acomodo/set, remate/spike por encima de red y puntos).
- Nadie sale de la cancha: `enforceBounds()` limita estrictamente `|x| <= L/2` y `|y| <= W/2`
  (con margen), y en tenis/voleibol cada jugador permanece en su mitad sin cruzar la red.
- Balón visible con altura `z` y vuelos parabólicos; goles con saque de centro (kickoff restart),
  atajadas de portero, pases, disparos y recuperaciones.
- Utilidades puras: `parsePartidosData`, `teamSizeForSport`, `soccerTeamSize`,
  `selectNearestPitches`, `selectNearestIndicesInto` (sin asignaciones),
  `distanceMetersBetween`, `lngLatToLocalMetersInto`, `writePartMatrix`,
  `shouldRenderMatches`, `shouldAnimateMatches`.

## Capa 3D (`src/matches.ts`)

- `new Matches3DLayer(map, maplibregl.MercatorCoordinate)`, métodos `onAdd`, `onRemove`,
  `setMode3D(boolean)`, `setPlaying(boolean)`, `isPlaying()`, `setDetailEnabled()`,
  `handleCameraChange()`, `handleIdle()`, `handleTerrainChange()`, `retryIfFailed()`,
  `tick(nowMs)`, `render()`, `dispose()`, `isReady()`, `getRenderState()`.
- Carga diferida de `three` (`import('three')`) y `data/partidos.json`; no edita `map.ts` (el
  coordinador registra la capa y llama `setMode3D`).
- Visible solo en modo 3D con `zoom >= 17` y únicamente las **3 canchas más cercanas al centro de
  cámara dentro de 600 m** (`MATCHES_MIN_ZOOM = 17`, `MATCHES_MAX_DIST_M = 600`).
- Presupuesto gráfico: **5 `InstancedMesh` = máximo 5 draw calls** (playera, short, cabeza, 2 piernas
  por jugador en una sola malla, y balón), todos con `frustumCulled = false`.
  - Playera ~1.75 m de altura total (geometría llega exactamente a `y = 1.75`), colores de playera por
    equipo genéricos (rojo vs azul, árbitro amarillo — sin clubes, escudos ni nombres), shorts y tonos
    de piel por instancia, piernas con oscilación de carrera.
  - Triángulos por jugador: playera 12 + short 12 + cabeza octaédrica 8 + 2 piernas × 12 = **56 < 60**.
- Rendimiento: simulación limitada a **30 pasos/s** (`FRAME_INTERVAL_MS`), matrices y buffers
  reutilizados, sin asignaciones por cuadro, y `map.triggerRepaint()` solo se encadena cuando se
  puede animar. Nunca solicita repaint si: no hay cancha en rango (o zoom < 17 / modo 2D), pestaña
  oculta (`document.hidden`), vida pausada (`playing = false` vía evento `atlas-life` con `detail`
  booleano o `setPlaying(false)`) o `prefers-reduced-motion: reduce`.

## Nada encima de nada

`pipeline/clearance.py` lee edificios y asfalto de `city.pmtiles` tal como se dibujan. Sin partido en 72 canchas donde un edificio o una calle ocupa más de 3 %. `pipeline/check_placement.py` falla si algo queda dentro de un edificio o sobre el asfalto; `tests/placement.test.ts` repite la revisión contra las calles.
