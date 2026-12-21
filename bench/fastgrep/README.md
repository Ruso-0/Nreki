# Experimentos de fast_grep

Ejecutar desde la raíz del checkout en Windows. Se necesita Node compatible con el proyecto y con `module.registerHooks` (se usó 24.22.1), Git, las dependencias instaladas y las gramáticas locales. El historial debe contener `d8a4f5f`. Compilar primero la rama que se quiere comparar.

```powershell
$env:NREKI_NATIVE = "0"
node node_modules/typescript/bin/tsc
node bench/fastgrep/prepare.mjs
node bench/fastgrep/measure.mjs both 30
node bench/fastgrep/schema.mjs
```

`prepare.mjs` usa un índice Git temporal. Exporta `d8a4f5f` en `.nreki/fgv2/reference` y `ac0d3a3` en `.nreki/fgv2/phase1`, añade las mismas gramáticas que el checkout, compila ambas referencias y copia `src`, `scripts` y `tests` de la primera en una raíz temporal independiente. No altera el árbol en uso. No modificar la raíz durante el ensayo. El script imprime su ruta. La versión JS va forzada en los ensayos de Fase 1 para simular una instalación sin addon. El laboratorio histórico prueba también el addon.

`measure.mjs` alterna procesos por versión. Cada observación fría es la primera regex después de reconciliar el índice mediante una consulta literal limitada. Una página en caché del sistema operativo puede estar caliente. En el último proceso de cada versión se miden 30 iteraciones secuenciales de cada consulta caliente. El orden de cada iteración es la regex de `handleFastGrep`, el literal `handleFastGrep` y la regex más selectiva de `fastGrepRegexOnFiles`. Se exige la atribución al símbolo TS y una respuesta estable. Cambiar el argumento de repeticiones sólo para diagnóstico.

`trace.mjs` instrumenta el JS compilado en memoria en esos procesos. Falla si no encuentra los puntos de medida. No se carga en NREKI de producción. Las muestras y los resúmenes se guardan bajo `.nreki/fgv2/`. Todos los tiempos se expresan en ms, con percentiles por rango más próximo. En `*.summary.json` cada pareja contiene p50 y p95. `read` incluye la preparación del lote, la prueba de los literales necesarios, metadatos y lectura. `scan` incluye el worker, el intercambio y la asignación de hits a símbolos. `otherSearch` es el resto de `engine.fastGrep`. Los literales se contabilizan íntegramente ahí. `token` suma las mediciones BPE del manejador y del middleware. `rest` incluye composición, enrutamiento, metadatos de sesión, transporte y gastos de instrumentación. `chars` cuenta unidades UTF-16 del primer bloque de texto.

El servidor mide el RSS del proceso con `process.memoryUsage.rss()` al enviar cada respuesta. Se espera la traza antes de la siguiente consulta. El primer valor previo corresponde a la última sonda de reconciliación. `rssDeltaBytes` es la diferencia por llamada y puede ser negativa por recolección de basura. `indexUsedBytes` mide las reservas del buscador, incluidas estimaciones para los objetos JS. `indexLimitBytes` corresponde al límite del motor. La referencia antigua carece de ambas métricas. El límite no incluye el servidor base ni el espacio temporal que necesita verificar una consulta. Para medir la sobrecarga de cada campo del esquema, `schema.mjs` compara el JSON serializado de la herramienta antes y después de omitir únicamente esa propiedad.

## G5 · TypeScript después del arreglo de Windows

Ejecutar en Windows con corriente y sin otros bancos, compilaciones ni suites en paralelo. Usar Node 24, las dependencias ya instaladas y las gramáticas locales. Los programas de preparación, creación de copias, medición MCP y comprobación del corpus reservan `.nreki/fgv2/MIDIENDO.lock` de forma exclusiva. Si la máquina pierde la alimentación externa, la medición se interrumpe. Un cerrojo que queda tras matar el proceso exige verificar antes quién lo creó. Los informes con nombres ya usados se conservan. Al repetir, cambiar las etiquetas `FG_RUN` y emplear las nuevas en la comparación.

`prepare.mjs --g5` compila en directorios separados la base `26c5973`, la referencia compatible con rangos `405d177` y la entrega previa de 1b `90b9f22`. Las tres incluyen `ade52a4`. El brazo `candidate` usa el `dist` recién compilado de la rama actual. Lanzar la preparación original sin `--g5` si todavía falta el corpus de equivalencia de 534 archivos. Las llamadas de MCP necesitan también el corpus privado de consultas ya extraído.

```powershell
$env:NREKI_NATIVE = $null
$env:FG_EDIT = $null
$env:FG_AGENT = "Astra"
node node_modules/typescript/bin/tsc
node bench/fastgrep/prepare.mjs --g5
# Crear la copia una sola vez. Se puede reutilizar una copia pública con la misma huella.
node bench/fastgrep/fixtures.mjs public
node --test bench/fastgrep/candidate-fixture.test.mjs bench/fastgrep/compare-candidate.test.mjs
node bench/fastgrep/recall.mjs --g5
node bench/fastgrep/mcp-corpus.mjs --g5
node bench/fastgrep/mcp-corpus.mjs --g5 --legacy

$env:FG_ACCESS = "fresh"
$env:FG_RUN = "g5a"
node bench/fastgrep/candidate.mjs public base,candidate 15
$env:FG_RUN = "g5b"
node bench/fastgrep/candidate.mjs public candidate,base 15
node bench/fastgrep/compare-candidate.mjs g5a,g5b candidate public

$env:FG_ACCESS = "stale"
$env:FG_RUN = "g5stress"
node bench/fastgrep/candidate.mjs public base,candidate 3 cold
node bench/fastgrep/compare-candidate.mjs g5stress candidate public
```

La primera vez, la base firma una semilla específica de esa ruta y huella. Cada arranque obtiene un perfil nuevo con la misma copia de `g5-trust.key`, sin claves de API, con red bloqueada y modo semántico apagado. Se verifican la firma a través de la apertura normal del servidor, el número de archivos, la ausencia de cuarentena y de nuevos análisis sintácticos. Conservar juntos la clave local y la semilla. No publicar claves, consultas, perfiles ni registros privados.

Antes de cada arranque medido se verifica el contenido, se copia la semilla y se fija el último acceso de todos los archivos, preservando `mtime`. El estado `fresh` usa la hora actual. El estrés `stale` retrocede tres horas. La primera ronda fría de cada proceso se registra en `firstRound` y queda fuera de las muestras estables. Los CSV por PID registran CPU y `Process V2\IO Other Operations/sec` desde la conexión MCP. Las horas de cada consulta y del proceso son milisegundos desde la época Unix.

La comparación exige al menos 30 muestras estables por brazo y celda, agrupadas entre procesos. Usa rango más próximo para p50 y p95. Cada p50 de la candidata debe ser como máximo 1,10 veces el de la base. El p95, la primera ronda y el estrés se informan aparte. Los fallos o arranques incompletos impiden aprobar el bloque. Para cada tipo, E es el exceso de `listMs + readMs` de la primera ronda sobre la mediana fría estable de su proceso. S es el máximo de los tres excesos. Los informes anteriores a G5 conservan su definición histórica y se comparan por separado.

## Consultas privadas

Usar exclusivamente con transcripciones propias. Sin transcripciones todavía se pueden medir las consultas públicas y ejecutar las pruebas generadas. Mantener las salidas privadas en el directorio ignorado `.nreki/fgv2/`.

```powershell
node bench/fastgrep/extract.mjs
node bench/fastgrep/replay.mjs base
node bench/fastgrep/replay.mjs check
node bench/fastgrep/recall.mjs
node bench/fastgrep/mcp-corpus.mjs
node bench/fastgrep/mcp-corpus.mjs --legacy
```

- `extract.mjs` sin argumentos lee `~/.claude/projects` y `~/.codex/sessions`. Para usar directorios concretos se pasan en ese orden. Se puede omitir uno con `-`. El archivo `queries.jsonl` contiene los argumentos de las consultas y `stats.json` contiene agregados por origen. Se cuentan llamadas estructuradas. Se excluyen menciones del nombre, instrucciones, parches y programas que envuelven las llamadas. Si cambia la raíz o el corpus, regenerar la referencia.
- `replay.mjs` compara los bytes JSON de contenido y estado de error de `handleFastGrep`. Conserva las rutas y filtra `project_root`, que sólo entiende el servidor. Repite también las búsquedas acotadas quitando `path` y `glob` para alcanzar el motor aunque falte la ruta. La referencia privada `replay-base.jsonl` contiene extractos de código.
- `recall.mjs` usa el lector de la referencia, omite límites de respuesta y verifica con el worker original cada archivo descartado por el filtro nuevo, tanto con `m` como con `im`. Los candidatos pasan al mismo verificador por construcción. El programa comunica patrones inválidos y falla si queda algún descarte sin verificar.
- `mcp-corpus.mjs` compara los bytes JSON de los objetos de respuesta del SDK con `ac0d3a3` para todas las consultas, incluidas aquellas que solicitan rangos. `--legacy` ejecuta una segunda comparación con `d8a4f5f` para las solicitudes compatibles con ese servidor e informa las excluidas. `--reference <directorio>` permite elegir otro servidor ya compilado. Incluye errores, avisos, parámetros de raíz y respuestas de texto. Ambos servidores reciben la misma ruta en un directorio temporal propio con historial inicial vacío. El proyecto se fija con `NREKI_PROJECT_ROOT`. No se consultan los repos privados mencionados en las sesiones. Tras las consultas se verifica `symbol_ranges:true`. Los tiempos del corpus corresponden a una pasada por versión.
- `results/` sólo contiene agregados o medidas de las consultas públicas. No añadir consultas, códigos devueltos, claves, ubicaciones locales ni resultados de herramientas privados al repositorio.

## Pruebas

```powershell
$env:NREKI_NATIVE = "0"
node node_modules/typescript/bin/tsc --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.test.json
node node_modules/vitest/vitest.mjs run tests/regex-prefilter.test.ts tests/regex-worker-persistent.test.ts tests/regex-fresh.test.ts tests/fastgrep-coverage.test.ts tests/fastgrep-ranges.test.ts tests/token-count-reuse.test.ts
node node_modules/vitest/vitest.mjs run
```

En la máquina de revisión se probó también el programa privado de H1. Escribe una carpeta temporal junto al archivo `.mts`. Copiar el mismo programa a la unidad C permite probar ambos volúmenes de forma independiente.

```powershell
$probe = Join-Path $env:TEMP ("fgv2-racy-" + [guid]::NewGuid() + ".mts")
Copy-Item -LiteralPath .nreki/revision-claude/racy.mts -Destination $probe
node node_modules/tsx/dist/cli.mjs $probe 2000 0
node node_modules/tsx/dist/cli.mjs .nreki/revision-claude/racy.mts 2000 0
```

## Laboratorio anterior

Se guarda en `lab/` con el código, lockfile y resultados originales. Usa transformaciones que esperan exactamente el JS anterior. Ejecutar `node bench/fastgrep/lab/medir.mjs D:\ruta\al\checkout-base` desde esta rama, con un checkout independiente en `d8a4f5f` que tenga sus propias dependencias, `dist` y gramáticas. Para medir el addon usar `npm.cmd run build:native` en ese checkout. El ensayo Rust necesita Cargo y su caché de dependencias porque compila en modo offline. Ese laboratorio usa 21 llamadas MCP por serie y literales obligatorios elegidos manualmente. Su lectura de una instantánea fija no implementa las garantías de frescura de Fase 1.

El directorio de trabajo privado y los proyectos creados en la carpeta temporal son regenerables. Los experimentos no instalan software, no publican y no envían consultas al exterior.
