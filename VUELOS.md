# Vuelos: aviones y helicópteros (`flights-3d`)

> **Es una recreación, no tráfico aéreo en vivo.** No hay matrículas, horarios, aerolíneas ni posiciones reales. Lo real es el terreno de juego: pista, calle de rodaje, puestos y helipuertos de OpenStreetMap.

## Qué se ve

- **4 aviones** (monomotor, bimotor, jet ligero, monomotor) en circuito continuo sobre la pista 03/21 del Aeropuerto Juan Guillermo Villasana: ruedan por la calle de rodaje real (vía OSM 685579293), esperan en su punto, despegan, vuelan el circuito por el este a 300 m y aterrizan. Nunca hay dos en la pista.
- **4 avionetas** estacionadas en los puestos dibujados en OSM.
- **3 helicópteros** entre 6 helipuertos reales, incluida la azotea de Vía Dorada (81 m). Cruzan 180 m por encima de la plataforma más alta.

El aeropuerto es de aviación general (vuelos privados, taxi aéreo, ambulancia aérea), por eso no hay aviones de aerolínea.

## Archivos

| Archivo | Contenido |
| --- | --- |
| `pipeline/build_flights.py` | Genera `public/data/vuelos.json` (1 KB) desde `pipeline/source/osm_aeropuerto.json` y revisa el margen sobre el relieve (mínimo 169 m) |
| `src/flightMath.ts` | Circuito y rutas, sin `three` |
| `src/aircraftGeometry.ts` | Cinco modelos propios de menos de 450 triángulos |
| `src/flights.ts` | Capa: 8 llamadas de dibujo en total |
| `tests/flights.test.ts` | Rodaje, pista libre, alturas, helipuertos, modelos |

## Rendimiento

- Visible desde zoom 14. Solo pide cuadros si alguna aeronave en movimiento está a la vista; si no, revisa cada 0.7 s sin dibujar.
- Respeta el botón **Vida** y `prefers-reduced-motion`.
- De lejos las aeronaves en vuelo se agrandan hasta 3.2 veces para que se distingan; en tierra siempre van a tamaño real.

Atribución: © OpenStreetMap contributors (ODbL 1.0).
