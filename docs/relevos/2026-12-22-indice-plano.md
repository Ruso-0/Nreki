# Índice plano y latencia de context · 22 de diciembre de 2026

## Objetivo y estado

La segunda entrega del encargo 9 reduce la latencia de `context` al conectar y tras una edición. El trabajo está en `perf/indice-plano`, en `D:\Nreki-f1e`. El paso 0 quedó en `perf/context-ram` como `fc08e1d`, solo pruebas sobre `9ddd5be`. Quitar por separado los dos controles de revisión produce los dos fallos previstos. No se integró en master ni se publicó nada.

| Pieza | Revisión | Resultado medido frente a F1 |
|---|---|---|
| E | `1b55eb9`, `ee8a4b1`, `cbadf49`, `7678468` | 496 pares reales iguales. Sweegene con términos redujo el tiempo total un 79,3 % y el p95 un 89,4 %. NREKI sin términos redujo el total un 63,8 %. |
| A | `80cf332` | Con una instantánea válida, primera pregunta a los diez segundos en 186 ms p50 en NREKI y 305 ms en Sweegene. El tramo más largo de publicación midió 18,33 ms. |
| B | `c0b67d0` y `a01e5c0` | La tabla por sí sola redujo la latencia tras editar un 48,8 %. Con la reutilización del orden de archivos fueron un 72,2 % en edición y un 49,7 % en símbolo. |
| C | Este commit | En 60 ediciones no hubo picos aislados superiores a 100 MiB en el candidato. F1 tuvo cuatro. Las cuatro bases reabiertas superaron `quick_check`. |

## Decisiones

- E difiere el conteo de archivos para estadísticas, vacía los conteos al leerlos o cerrar y avisa de términos no buscados al agotar el plazo. Se delegan en SQL hasta 64 filas con NUL. Con más filas se vuelve al recorrido SQL.
- A valida la firma, la raíz, las versiones y una huella de las filas binarias antes de restaurar. La base compacta se combina con las altas y bajas posteriores. La selección acotada conserva la prioridad de los empates y los permisos. Al conectar se intenta restaurar en todos los tamaños admitidos. Si falta la instantánea en más de 65.536 filas, la primera consulta léxica asume el coste de construcción.
- B comparte las lecturas de importación dentro de la pregunta. El resumen reutilizable se valida con el contenido actual y se limita a 8 MiB estimados. La optimización adicional del orden comprueba ambas secuencias de archivos y conserva los filtros actuales.
- C solicita la liberación del búfer propio de SQLite tras el último uso síncrono. La imagen completa sigue existiendo durante la exportación.
- La duración del grafo de TypeScript cambió según la carga y el tipo de núcleo. Para controlar esta variación en la comparación con las referencias se usaron los núcleos de rendimiento en los procesos de prueba. No se alteraron los plazos. Los bancos de latencia de E y A usaron la afinidad predeterminada. Los de B y C y las suites de cierre se limitaron a los procesadores lógicos de rendimiento en esta máquina.

## Cómo verificar

El informe privado `D:\Nreki\.nreki\revision-claude\astra-9-informe.md` detalla los comandos por pieza y las desviaciones. Los adaptadores y las salidas están en `D:\Nreki\.nreki\plan\f1e`. Las preguntas privadas, las referencias y las bases quedan fuera de Git. En el cierre se verificaron las 836 respuestas frente a C, incluida una respuesta parcial común. En 267 archivos hubo 2.982 pruebas aprobadas y 8 omitidas en modo normal, y 2.976 aprobadas y 14 omitidas con `NREKI_NATIVE=0`. Ambas suites terminaron con código 0.

```powershell
Set-Location D:\Nreki-f1e
$env:NREKI_SEMANTIC = 'off'
$env:NREKI_TRUST_DIR = 'D:\Nreki\.nreki\plan\f1e\trust'
Remove-Item Env:NREKI_VOYAGE_API_KEY,Env:VOYAGE_API_KEY,Env:NREKI_NATIVE -ErrorAction SilentlyContinue
node node_modules/typescript/bin/tsc
node node_modules/typescript/bin/tsc -p tsconfig.test.json
node node_modules/vitest/vitest.mjs run
$env:NREKI_NATIVE = '0'
node node_modules/vitest/vitest.mjs run
```

## Pendientes

Queda la revisión del dueño. El primer arranque sin instantánea en repositorios muy grandes puede ser lento. El máximo de memoria durante `export()` y la sensibilidad del grafo a la carga no quedan resueltos. D, la integración, la publicación, el A/B de costo y cualquier cambio del plan maestro quedan fuera del encargo.
