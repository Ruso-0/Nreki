# Índice plano y latencia de context · 22 de diciembre de 2026

## Cierre del encargo 9

La rama `perf/indice-plano` parte de `52538b7` para este cierre y contiene a `master` (`764c167`). Queda la auditoría de Claude antes de la integración local. No se fusionó ni se publicó nada.

| Cambio | Resultado |
|---|---|
| H1 · `2cd92e6` | En cada proyecto restauró 6 de 6 con dos sesiones. Se conservan la base y el índice del otro proceso cuando la fusión da los mismos archivos, huellas y esquema y no hay vectores. |
| H2 · `b49e622` | Restauró 3 de 3 en cada proyecto tras cambios en frío. En Sweegene la primera consulta a los diez segundos dio 135 ms p50. Preguntando al conectar, la primera respuesta tardó 500 ms y la primera completa 1.790 ms p50. |
| H3 · `4d457a7` | La clasificación por ruta se acota a los archivos vigentes de la raíz. Frente a F1, el tiempo tras editar cayó un 74,9 % al rotar archivos y un 73,2 % al repetir el mismo. |
| H4 · Este commit | Una inserción durante la restauración queda disponible para buscar. Quitar solo el último `stale()` de `restoreKeywords` hace fallar la prueba. |

Para distinguir dos imágenes con el mismo tamaño y fecha en NTFS, el sello conserva el identificador del archivo como `bigint`. La sesión que cede la escritura a otra conserva en RAM el uso, los metadatos de sesión y las fechas refrescadas. Si cierra antes de guardar un cambio propio, esas actualizaciones locales se pierden. Al recibir una consulta, la revisión puede comenzar aunque la restauración siga en curso. La huella de todas las filas se mantiene íntegra para convivir con la 14.3.0.

Pasaron los dos compiladores, las 66 pruebas enfocadas en modo normal y las 29 con `NREKI_NATIVE=0`, los cinco casos de convivencia con 14.3.0 y las 266 carreras. Las ocho semillas dieron 53.424 comparaciones sin diferencias. Las 836 referencias coincidieron con C, incluidas 835 respuestas completas y una parcial común. Ambas suites terminaron con código 0. En modo normal pasaron 2.995 pruebas y se omitieron 8. Con `NREKI_NATIVE=0` pasaron 2.989 y se omitieron 14.

El informe privado está al comienzo de `D:\Nreki\.nreki\revision-claude\astra-9-informe.md`. Las salidas están en `D:\Nreki\.nreki\plan\f1e\cierre9\final`, `ref-cierre9-final` y `cierre9-final-suite-*`. Para reproducir, usar los comandos del encargo de cierre tras compilar en este árbol y con una carpeta temporal nueva. Los bancos de velocidad usaron la afinidad predeterminada. Las referencias y las suites se ejecutaron en los núcleos de rendimiento.

## Entrega anterior · E, A, B y C

La segunda entrega del encargo 9 reduce la latencia de `context` al conectar y tras una edición. El trabajo está en `perf/indice-plano`, en `D:\Nreki-f1e`. El paso 0 quedó en `perf/context-ram` como `fc08e1d`, solo pruebas sobre `9ddd5be`. Quitar por separado los dos controles de revisión produce los dos fallos previstos. No se integró en master ni se publicó nada.

| Pieza | Revisión | Resultado medido frente a F1 |
|---|---|---|
| E | `1b55eb9`, `ee8a4b1`, `cbadf49`, `7678468` | 496 pares reales iguales. Sweegene con términos redujo el tiempo total un 79,3 % y el p95 un 89,4 %. NREKI sin términos redujo el total un 63,8 %. |
| A | `80cf332` | Con una instantánea válida, primera pregunta a los diez segundos en 186 ms p50 en NREKI y 305 ms en Sweegene. El tramo más largo de publicación midió 18,33 ms. |
| B | `c0b67d0` y `a01e5c0` | La tabla por sí sola redujo la latencia tras editar un 48,8 %. Con la reutilización del orden de archivos fueron un 72,2 % en edición y un 49,7 % en símbolo. |
| C | `52538b7` | En 60 ediciones no hubo picos aislados superiores a 100 MiB en el candidato. F1 tuvo cuatro. Las cuatro bases reabiertas superaron `quick_check`. |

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

Queda la auditoría de Claude. El primer arranque sin instantánea en repositorios muy grandes puede ser lento. El máximo de memoria durante `export()` y la sensibilidad del grafo a la carga no quedan resueltos. D, la integración, la publicación, el A/B de costo y cualquier cambio del plan maestro quedan fuera del encargo.
