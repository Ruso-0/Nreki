# F1 · context rápido · 21 de diciembre de 2026

## Objetivo y estado

Acelerar `context` con la misma salida que 14.3.0. Los cuatro pasos están en `perf/context-ram`, sobre el control aprobado `bench/linea-base` (`b2d7184`). Queda la revisión independiente antes de integrar. La fase no incluye cambios de Turno-0 ni experimentos de costo.

## Decisiones

- Reutilizar los conteos por contenido, normalización y tokenizador dentro del presupuesto de búsqueda.
- Plegar solo ASCII para buscar sobre textos verificados de fast_grep. Mantener SQL como respaldo al faltar cobertura, coherencia o memoria.
- Precalentar después de conectar y restaurar el índice léxico pequeño solo al validar firma, identidad y estado del corpus. La primera apertura sin una instantánea válida reconstruye el índice.
- Revisar las aristas de los archivos editados y conservar la reconstrucción completa para cambios estructurales. Tras 30 ediciones en TypeScript el candidato incluyó el grafo en todas las primeras respuestas y coincidió con el control completo.

## Cómo verificar

1. Compilar el candidato y revisar los tipos de las pruebas. Correr Vitest en modo normal y con `NREKI_NATIVE=0`.
2. Usar los datos y las precauciones de `bench/plan/RESULTADOS.md`. Reproducir las 836 peticiones con recibos fijos y comparar contra la referencia C. Aislar la búsqueda parcial de TypeScript si cambia el plazo.
3. Con el control ya compilado, alimentación externa y exclusión de otras mediciones, ejecutar `node bench/plan/latencia.mjs f1 completo <id> <ruta-del-control> 30 6` y `node bench/plan/edicion.mjs 30`. Comparar cada par dentro de su corrida. Revisar también las omisiones de grafo, el RSS y la caída a SQL.
4. Consultar el informe local `astra-7-informe.md` para los resultados, el entorno y los comandos de reproducción. No versionar las copias de los corpus ni las respuestas.
