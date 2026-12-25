# Fachadas y azoteas lejanas

Módulo opcional `src/farFacades.ts` para que los edificios lejanos de `buildings-3d` no se vean planos sin reemplazar la capa cercana ni editar `map.ts` o `style.ts`.

## Texturas

`pipeline/far_textures.py` genera 12 PNG originales de 64x64 px sin costuras en `pipeline/textures/`:

- 8 muros: marfil, arena, terracota, rosa pálido, amarillo suave, azul pálido, salvia y block gris, con ventanas pequeñas y 1 o 2 puertas de contraste suave.
- 4 techos: concreto, impermeabilizante rojo, zinc y membrana clara.

Regeneración (menos de 80 KB en total):

```sh
python3 -B pipeline/far_textures.py
```

## API exportada

- `installFarFacades(map): Promise<void>`: carga las imágenes faltantes, asigna a `buildings-3d` un `fill-extrusion-pattern` con `match` sobre `['%', ['id'], 8]` y crea `buildings-roofs` (`fill-extrusion`, fuente `city`, `source-layer` `buildings`, `minzoom` 14) con base igual a la altura de `buildings-3d`, altura `+ 0.25` m y patrón `['%', ['id'], 4]`. Las azoteas usan solo texturas de techo para que nunca aparezcan ventanas arriba. Es idempotente y deduplica llamadas concurrentes sobre el mismo mapa.
- `setFarFacadesMode(map, mode)`: con `'heights'` quita el patrón (`undefined`) y oculta `buildings-roofs`; con `'facades'` restaura ambos.
- `syncRoofFilter(map)`: copia el filtro actual de `buildings-3d` a `buildings-roofs` solo cuando cambia, para que el filtro de edificios cercanos siga siendo el mismo en ambas capas.

## Cableado sugerido para el coordinador

Tras crear el estilo y `buildings-3d`, llamar `await installFarFacades(map)` y `syncRoofFilter(map)`. Después, cuando cambie el filtro de cercanía en `buildings-3d`, llamar `syncRoofFilter(map)`. Al activar el modo de alturas planas usar `setFarFacadesMode(map, 'heights')` y volver con `'facades'`.
