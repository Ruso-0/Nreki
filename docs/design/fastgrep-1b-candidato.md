# Candidato fast_grep 1b · 20 de diciembre de 2026

La Parte A se detuvo al volver a fallar una regex de TypeScript.

Se verificaron 18 de 27 comparaciones de p50 en el banco aislado.

NREKI y Nova cumplen el límite del 10 %. TypeScript queda sin acreditar.

La rama conserva el código de producción de `746a5b3`. Solo cambiaron el banco y la documentación.

Recomiendo no fusionar. No se abrió la Parte B.

## Respuestas a la revisión

- **Q1. Orden.** Faltaron tiempos antes de avanzar en el encargo anterior. En esta entrega el paso A1 precede a las correcciones. La matriz incompleta impide aprobar la candidata.
- **Q2. Validación.** Los resultados anteriores de la rama de Fase 2 no validan esta punta. Se compiló el código y se verificó el banco. No se ejecutó la batería de cierre tras la parada.
- **Q3. Watcher.** La candidata usa el watcher de 1b. El banco registra la escritura y llama a `indexFile(..., {verifyContent:true})` con el watcher activo. Comprueba la marca específica en la salida de grep y en el texto del resultado de menciones de `context`. La indexación explícita impide usar esto como prueba de que el watcher solo entrega todas las escrituras. Esa prueba sigue pendiente.
- **Q4. TypeScript.** En `pair3b`, la primera regex fría de 1b dio error en 17802,28 ms tras examinar 33536 de 42334 archivos. La traza acota el problema a la preparación de los lotes. No prueba que `pathsSpelledOtherwise` o `tombstoneByPath` causaran el fallo. Abajo figuran los tiempos y el perfil.
- **Q5. Literal.** No se reprodujo el +56 % histórico. Con 30 muestras por versión, el literal caliente de NREKI pasó de 6,46 a 6,74 ms (+4,29 %). La búsqueda pasó de 3,95 a 4,06 ms, lectura y examen de 3,82 a 3,90 ms y conteo de tokens de 0,25 a 0,17 ms. El código de búsqueda literal en `src/engine.ts` coincide entre revisiones. La causa exacta de la diferencia histórica queda sin verificar.

## Criterios

**Medido** identifica resultados obtenidos aquí con los comandos de esta página. Las cifras de las tablas son mediciones locales. Los porcentajes y factores se derivan de las muestras sin redondear. **Pendiente** identifica trabajo y metas sin verificar.

| Parte y criterio | Comando o comprobación | Estado | Revisión |
|---|---|---|---|
| A · Compilación de los servidores | `node node_modules/typescript/bin/tsc` y `node bench/fastgrep/prepare.mjs` | Medido, compilación correcta, ambos con `rust-napi` | `d8a4f5f`, `746a5b3` |
| A · Aislamiento | `node bench/fastgrep/candidate.mjs nreki base,phase1b 1` y trazas `pair3*` | Medido, estado semántico apagado y 0 intentos de red registrados | Banco `56d6028` |
| A · NREKI y Nova | `node bench/fastgrep/compare-candidate.mjs pair3a,pair3b phase1b nreki,nova` | Medido, 18/18 celdas con al menos 30 muestras y p50 dentro del límite. Ningún recorte u omisión auxiliar en context | `d8a4f5f` → `746a5b3` |
| A · TypeScript | `node bench/fastgrep/candidate.mjs public phase1b,base 18`, segundo bloque | Falló al comenzar el bloque. 0/9 celdas acreditadas | `746a5b3`, banco `56d6028` |
| A · Objetivo aproximado de 8× en regex | Mismas series MCP. Referencia histórica distinta con `node bench/fastgrep/measure.mjs both 30` | Medido en caliente con addon, 3,55× NREKI, 3,17× Nova y 1,24× TypeScript provisional. 8× sin demostrar. La prueba histórica fuerza JS y queda pendiente | `d8a4f5f` → `746a5b3` |
| A · Suite predeterminada y JS | `node node_modules/vitest/vitest.mjs run`, repetir con `NREKI_NATIVE=0` | Pendiente por parada | Sin validación de punta |
| A · Tipos de pruebas y lint | `node node_modules/typescript/bin/tsc -p tsconfig.test.json` y `node node_modules/typescript/bin/tsc --noEmit` | Pendiente | Sin validación de punta |
| A · Equivalencia y pérdidas | `node bench/fastgrep/mcp-corpus.mjs` y `node bench/fastgrep/recall.mjs` | Pendientes las metas 372/372 y 0 pérdidas | Sin validación de punta |
| A · Reescritura ambigua | `node node_modules/tsx/dist/cli.mjs .nreki/revision-claude/racy.mts 2000 0`, también con la misma prueba en C | Pendiente en C y D | Sin validación de punta |
| A · H1–H7 y cambios sin publicar | `git diff 746a5b3..HEAD -- src tests CHANGELOG.md package.json` | Se mantienen las correcciones y la entrada Unreleased de origen. Sin cambios de versión. Verificación de cierre pendiente | `746a5b3` |
| B · Reproducción en 4096 archivos, Nova y TypeScript | `bench/fastgrep/watch-probe.mjs` desde la rama de Fase 2 | Pendiente por la condición A | `master` en `abf346b` |
| B · Tormenta de escrituras, CPU, arranque y batería | Sin ejecutar | No se creó la rama. Ninguna cifra de escrituras perdidas acreditada | Sin commit |

## Método y reproducción

Banco `56d6028` en Windows con Node v24.22.1 e Intel Core i7-13620H. El binario local es el mismo en las dos exportaciones, sin forzar el backend ni cambiar el presupuesto de grep. Se trabajó en batería durante la serie aislada. Se observaron Antigravity IDE, Chrome, AnyDesk, ChatGPT y servicios de Windows. No se solaparon pruebas, compilación, otras mediciones ni otro proceso pesado observado. Se muestreó la carga antes y durante, sin telemetría continua del resto de procesos. Se usaron `Get-Process` con diferencias de CPU a tres segundos, `Get-CimInstance Win32_Battery` y `Get-WinEvent` para el evento 105 de Kernel-Power.

El banco inicial dejó que NREKI activara Voyage desde una clave guardada. Se interrumpió y sus cifras se descartaron. La versión `56d6028` usa un perfil aislado sin credenciales y bloquea las salidas de red de Node antes de cargar el servidor. Usar esa versión o posterior. El detalle del incidente se conserva localmente, fuera de Git.

Se reutilizaron copias privadas bajo `.nreki/fgv2` y se comparó el SHA-256 de las rutas y bytes antes de cada proceso. Cada versión recibió la misma imagen inicial de SQLite por repositorio. La clave del perfil vacío cambia, por lo que la reconciliación puede reconstruir el índice. En TypeScript el perfil muestra el análisis e inserción de símbolos. No se ejecutó código de los repos de datos.

| Copia | Origen | Archivos | Bytes | Término |
|---|---|---|---|---|
| NREKI | `746a5b3` | 655 | 9008192 | `physicalLinePreview` |
| Nova | Árbol local con cambios sobre `d504a10929f5df2c152f44dd860f1e0e7502f38c` | 6310 | 12640938 | `unsupported_feature_summary` |
| TypeScript | `fa381208a351c8293d38ea796aed80374e92b87a` | 42334 | 106546482 | `resolveModuleNamesWorker` |

Las consultas fijas de `nreki_navigate` usan el término literal, el mismo término con el sufijo regex `[a-zA-Z0-9_]*` y la consulta de contexto `rename "<término>"`. Se exige que `context` pase por la búsqueda de menciones. Se distinguen la respuesta provisional, el recorte de presentación y la omisión de una etapa auxiliar. El tiempo principal es el viaje MCP completo. Se muestra aparte el intervalo desde el inicio de la escritura hasta la respuesta.

- **Frío** vacía las cachés de grep, la lista de textos y el worker inactivo antes de cada consulta. Se mantienen proceso, índice reconciliado, watcher y caché del sistema operativo. El arranque se cronometra aparte.
- **Caliente** usa las tres consultas previamente ejecutadas. Se rota el orden en cada repetición.
- **Edición** escribe un comentario nuevo en la copia, verifica el contenido al indexar y mide la siguiente llamada. El tiempo desde la escritura incluye esas dos etapas.
- **Etapas** muestra p50/p95 en ms. Búsqueda incluye lista, lectura, filtrado y verificación. Lectura incluye el examen literal y el escaneo nativo realizado al preparar los lotes. Worker y entrega recoge lo que transcurre dentro de `runRegexOverBatches` fuera del proveedor del lote. Las etapas se solapan y sus percentiles no se suman. La última columna cuenta respuestas recortadas y omisiones auxiliares.

Se agrupan las muestras individuales de dos bloques en orden inverso y se usa rango más próximo. Para repetir, usar etiquetas nuevas. En un entorno nuevo, `node bench/fastgrep/fixtures.mjs` prepara copias desde los árboles locales. Aquí se usaron las existentes. Rehacer Nova con otro árbol de trabajo cambia el corpus.

```powershell
node node_modules/typescript/bin/tsc
node bench/fastgrep/prepare.mjs
$env:FG_EDIT = 'external'
foreach ($repo in 'nreki','nova','public') {
    $n = 15
    if ($repo -eq 'public') {
        $n = 18
        $env:FG_CPU_PROF = '1'
    }
    foreach ($round in 'a','b') {
        $env:FG_RUN = 'pair3' + $round
        $pair = if ($round -eq 'a') { 'base,phase1b' } else { 'phase1b,base' }
        node bench/fastgrep/candidate.mjs $repo $pair $n
        if ($LASTEXITCODE) { throw 'Bloque incompleto' }
    }
}
```

Para analizar las muestras ya guardadas sin ejecutar servidores se usaron los siguientes comandos.

```powershell
node bench/fastgrep/compare-candidate.mjs pair3a,pair3b phase1b nreki,nova
$group = Get-Content .nreki/fgv2/pair3a-public-phase1b.json -Raw | ConvertFrom-Json
$group.summary
$failed = Get-Content .nreki/fgv2/pair3b-public-phase1b.json -Raw | ConvertFrom-Json
$failed.samples.cold_regex[0]
Get-Content .nreki/fgv2/pair3b-public-phase1b.jsonl -Tail 6
```

## Antes y después de NREKI y Nova

Medido con los dos bloques de `pair3`. Cada par expresa p50/p95 en ms. Las flechas van de `d8a4f5f` a `746a5b3`. Cada fila de arranque corresponde a un proceso. Los signos positivos indican aumentos de latencia.

| Repo | Estado | Consulta | n | Base | Evaluada | Δ p50 | Δ p95 |
|---|---|---|---|---|---|---|---|
| NREKI | Frío | literal | 30 | 81.34/95.24 | 82.19/101.91 | +1.05% | +7.00% |
| NREKI | Frío | regex | 30 | 99.58/265.45 | 80.99/256.32 | -18.67% | -3.44% |
| NREKI | Frío | context | 30 | 96.67/263.61 | 97.51/278.33 | +0.86% | +5.58% |
| NREKI | Caliente | literal | 30 | 6.46/10.43 | 6.74/10.36 | +4.29% | -0.72% |
| NREKI | Caliente | regex | 30 | 85.10/94.98 | 23.99/33.74 | -71.81% | -64.48% |
| NREKI | Caliente | context | 30 | 39.48/52.37 | 42.00/50.08 | +6.40% | -4.38% |
| NREKI | Edición | literal | 30 | 16.65/29.41 | 15.87/22.03 | -4.71% | -25.10% |
| NREKI | Edición | regex | 30 | 91.17/109.72 | 32.57/52.60 | -64.28% | -52.06% |
| NREKI | Edición | context | 30 | 49.42/60.21 | 47.20/59.14 | -4.49% | -1.77% |
| Nova | Frío | literal | 30 | 1073.80/1114.45 | 1038.91/1114.93 | -3.25% | +0.04% |
| Nova | Frío | regex | 30 | 1049.35/1233.46 | 1076.69/1307.60 | +2.61% | +6.01% |
| Nova | Frío | context | 30 | 547.93/1903.51 | 553.84/1817.36 | +1.08% | -4.53% |
| Nova | Caliente | literal | 30 | 8.24/12.78 | 8.97/13.61 | +8.85% | +6.50% |
| Nova | Caliente | regex | 30 | 585.44/614.36 | 184.44/196.92 | -68.50% | -67.95% |
| Nova | Caliente | context | 30 | 19.65/28.79 | 20.10/26.77 | +2.32% | -7.03% |
| Nova | Edición | literal | 30 | 41.51/47.11 | 43.14/70.40 | +3.93% | +49.43% |
| Nova | Edición | regex | 30 | 591.98/621.10 | 215.98/235.25 | -63.52% | -62.12% |
| Nova | Edición | context | 30 | 52.00/58.17 | 51.11/57.54 | -1.72% | -1.09% |

| Repo | Consulta | Escritura e índice | Desde escritura hasta respuesta |
|---|---|---|---|
| NREKI | literal | 79.53/93.68 → 82.21/97.33 | 97.98/117.10 → 97.05/117.78 |
| NREKI | regex | 84.57/96.82 → 86.91/100.47 | 176.56/208.31 → 121.87/144.31 |
| NREKI | context | 81.49/93.19 → 85.64/101.13 | 132.37/145.82 → 133.48/154.91 |
| Nova | literal | 43.24/53.07 → 44.35/57.71 | 85.21/96.23 → 87.76/117.30 |
| Nova | regex | 45.04/57.72 → 44.03/55.10 | 638.70/670.00 → 260.53/291.72 |
| Nova | context | 44.42/56.34 → 45.04/54.35 | 96.25/112.48 → 97.20/107.61 |

| Repo | Estado | Consulta | Búsqueda | Lista | Lectura y examen local | Worker y entrega | Tokens | Recorte/auxiliar omitido |
|---|---|---|---|---|---|---|---|---|
| NREKI | Frío | literal | 78.94/91.73 → 79.62/99.41 | 15.30/21.42 → 14.27/19.02 | 62.05/71.97 → 61.55/77.07 | 0.00/0.00 → 0.00/0.00 | 0.26/0.41 → 0.15/0.24 | 0/0 → 0/0 |
| NREKI | Frío | regex | 96.09/109.71 → 78.31/100.96 | 16.64/22.03 → 14.52/21.41 | 76.49/82.64 → 61.54/78.35 | 0.08/0.18 → 0.05/0.20 | 0.28/152.38 → 0.16/155.96 | 0/0 → 0/0 |
| NREKI | Frío | context | 59.27/90.52 → 59.85/69.51 | 0.00/0.00 → 0.00/0.00 | 57.09/88.71 → 57.91/67.49 | 0.00/0.00 → 0.00/0.00 | 20.72/27.00 → 19.84/26.44 | 0/0 → 0/0 |
| NREKI | Caliente | literal | 3.95/6.29 → 4.06/6.44 | 0.00/0.01 → 0.00/0.00 | 3.82/6.18 → 3.90/6.30 | 0.00/0.00 → 0.00/0.00 | 0.25/0.37 → 0.17/0.25 | 0/0 → 0/0 |
| NREKI | Caliente | regex | 82.35/92.02 → 21.19/30.34 | 0.00/0.01 → 0.00/0.01 | 79.63/89.60 → 20.72/29.84 | 0.07/0.10 → 0.02/0.02 | 0.28/0.43 → 0.16/0.24 | 0/0 → 0/0 |
| NREKI | Caliente | context | 4.16/5.58 → 4.14/5.79 | 0.00/0.00 → 0.00/0.00 | 4.07/5.49 → 4.06/5.65 | 0.00/0.00 → 0.00/0.00 | 21.12/30.20 → 23.31/30.15 | 0/0 → 0/0 |
| NREKI | Edición | literal | 9.46/13.23 → 9.69/13.57 | 0.00/0.00 → 0.00/0.00 | 7.37/9.93 → 7.90/10.83 | 0.00/0.00 → 0.00/0.00 | 0.30/0.46 → 0.18/0.27 | 0/0 → 0/0 |
| NREKI | Edición | regex | 84.82/102.81 → 25.80/39.73 | 0.00/0.00 → 0.00/0.00 | 82.72/99.47 → 23.28/35.99 | 0.07/0.10 → 0.02/0.04 | 0.32/0.39 → 0.19/0.38 | 0/0 → 0/0 |
| NREKI | Edición | context | 9.98/12.19 → 9.26/18.19 | 0.00/0.00 → 0.00/0.00 | 7.86/8.91 → 7.27/16.22 | 0.00/0.00 → 0.00/0.00 | 20.87/26.06 → 20.61/30.35 | 0/0 → 0/0 |
| Nova | Frío | literal | 1071.07/1112.26 → 1037.20/1112.00 | 475.05/530.91 → 465.91/520.86 | 558.33/606.67 → 543.26/577.85 | 0.00/0.00 → 0.00/0.00 | 0.24/0.41 → 0.14/0.20 | 0/0 → 0/0 |
| Nova | Frío | regex | 1047.53/1109.80 → 1074.69/1197.00 | 475.99/536.99 → 475.07/541.94 | 551.59/593.72 → 561.41/663.03 | 0.42/0.78 → 0.32/0.48 | 0.28/141.97 → 0.15/145.61 | 0/0 → 0/0 |
| Nova | Frío | context | 533.72/569.44 → 537.31/570.56 | 0.00/0.00 → 0.00/0.00 | 510.41/542.78 → 510.58/544.98 | 0.00/0.00 → 0.00/0.00 | 9.52/13.52 → 9.31/12.64 | 0/0 → 0/0 |
| Nova | Caliente | literal | 6.03/9.27 → 6.72/10.85 | 0.00/0.00 → 0.00/0.00 | 5.51/8.60 → 6.05/9.94 | 0.00/0.00 → 0.00/0.00 | 0.24/0.40 → 0.16/0.22 | 0/0 → 0/0 |
| Nova | Caliente | regex | 583.15/612.03 → 181.81/194.40 | 0.00/0.00 → 0.00/0.00 | 553.20/570.54 → 180.45/192.62 | 0.35/0.41 → 0.08/0.11 | 0.27/0.33 → 0.15/0.16 | 0/0 → 0/0 |
| Nova | Caliente | context | 4.65/6.81 → 4.52/6.42 | 0.00/0.00 → 0.00/0.00 | 4.11/6.31 → 4.05/5.97 | 0.00/0.00 → 0.00/0.00 | 10.46/16.00 → 11.55/15.03 | 0/0 → 0/0 |
| Nova | Edición | literal | 33.18/38.07 → 35.03/51.40 | 0.00/0.00 → 0.00/0.00 | 9.97/12.07 → 10.38/17.41 | 0.00/0.00 → 0.00/0.00 | 0.30/0.46 → 0.17/0.25 | 0/0 → 0/0 |
| Nova | Edición | regex | 584.69/610.65 → 207.97/227.37 | 0.00/0.00 → 0.00/0.00 | 559.93/584.47 → 183.27/203.49 | 0.37/0.39 → 0.08/0.10 | 0.32/0.46 → 0.18/0.27 | 0/0 → 0/0 |
| Nova | Edición | context | 33.13/38.47 → 32.62/37.40 | 0.00/0.00 → 0.00/0.00 | 8.63/10.49 → 8.71/11.69 | 0.00/0.00 → 0.00/0.00 | 9.66/12.78 → 9.30/12.03 | 0/0 → 0/0 |

| Repo | Revisión | Arranque | Watcher | Reconciliación |
|---|---|---|---|---|
| NREKI | d8a4f5f | 7898.89 | 291.68 | 6816.32 |
| NREKI | d8a4f5f | 7753.35 | 386.87 | 6679.33 |
| NREKI | 746a5b3 | 7865.21 | 376.33 | 6793.87 |
| NREKI | 746a5b3 | 7819.35 | 287.55 | 6728.58 |
| Nova | d8a4f5f | 17961.40 | 4775.82 | 12392.90 |
| Nova | d8a4f5f | 17878.34 | 4697.70 | 12427.86 |
| Nova | 746a5b3 | 18091.51 | 4784.84 | 12508.22 |
| Nova | 746a5b3 | 17736.43 | 4701.31 | 12249.10 |

## TypeScript · comparación incompleta

Solo el primer bloque produjo observaciones emparejadas. Con 18 muestras el p95 de rango más próximo coincide con el máximo. Las respuestas de contexto se muestran todas, incluidas las que omitieron el grafo por plazo. En frío hubo 17 completas por versión, en caliente 18 y tras editar 3 de la base y 4 de 1b. El conteo y la marca exacta de las ediciones se verificaron incluso cuando se omitió el grafo. Ninguna fila alcanza 30 respuestas por versión. El error del segundo bloque va aparte y no se sustituye por una latencia de éxito.

| Repo | Estado | Consulta | n | Base | Evaluada | Δ p50 | Δ p95 |
|---|---|---|---|---|---|---|---|
| TypeScript | Frío | literal | 18 | 4237.25/4331.70 | 4241.42/10186.86 | +0.10% | +135.17% |
| TypeScript | Frío | regex | 18 | 3847.75/5264.37 | 4180.11/5198.79 | +8.64% | -1.25% |
| TypeScript | Frío | context | 18 | 3047.49/7064.62 | 3007.50/12978.22 | -1.31% | +83.71% |
| TypeScript | Caliente | literal | 18 | 81.91/108.25 | 80.06/98.23 | -2.26% | -9.26% |
| TypeScript | Caliente | regex | 18 | 3040.44/3256.28 | 2443.72/2542.06 | -19.63% | -21.93% |
| TypeScript | Caliente | context | 18 | 351.81/391.29 | 349.70/396.82 | -0.60% | +1.41% |
| TypeScript | Edición | literal | 18 | 253.40/306.74 | 238.42/288.37 | -5.91% | -5.99% |
| TypeScript | Edición | regex | 18 | 3595.53/7291.50 | 3154.37/8265.51 | -12.27% | +13.36% |
| TypeScript | Edición | context | 18 | 2495.84/2561.63 | 2507.73/2616.66 | +0.48% | +2.15% |

| Repo | Consulta | Escritura e índice | Desde escritura hasta respuesta |
|---|---|---|---|
| TypeScript | literal | 71.29/101.58 → 75.95/93.25 | 332.44/375.11 → 316.39/358.76 |
| TypeScript | regex | 77.88/99.77 → 77.11/101.43 | 3686.18/7366.35 → 3251.28/8342.50 |
| TypeScript | context | 76.31/95.30 → 75.06/97.43 | 2569.44/2656.92 → 2580.86/2695.15 |

| Repo | Estado | Consulta | Búsqueda | Lista | Lectura y examen local | Worker y entrega | Tokens | Recorte/auxiliar omitido |
|---|---|---|---|---|---|---|---|---|
| TypeScript | Frío | literal | 4233.77/4328.84 → 4239.14/10183.28 | 757.87/804.88 → 755.58/6732.14 | 3312.25/3389.28 → 3322.40/3482.40 | 0.00/0.00 → 0.00/0.00 | 0.49/0.80 → 0.28/0.42 | 0/0 → 0/0 |
| TypeScript | Frío | regex | 3845.22/5059.05 → 4177.54/5008.10 | 762.19/974.33 → 752.23/1028.65 | 2924.15/3851.47 → 3264.49/3751.41 | 2.37/3.68 → 2.12/2.75 | 0.51/190.72 → 0.28/178.11 | 0/0 → 0/0 |
| TypeScript | Frío | context | 2731.47/4564.15 → 2709.28/10470.15 | 0.00/0.00 → 0.00/0.00 | 2572.85/4403.40 → 2556.34/10323.42 | 0.00/0.00 → 0.00/0.00 | 54.44/69.30 → 52.40/60.94 | 0/1 → 0/1 |
| TypeScript | Caliente | literal | 78.46/104.97 → 77.56/94.94 | 0.00/0.01 → 0.00/0.01 | 72.73/98.85 → 71.81/88.16 | 0.00/0.00 → 0.00/0.00 | 0.48/0.78 → 0.30/0.41 | 0/0 → 0/0 |
| TypeScript | Caliente | regex | 3036.99/3252.97 → 2440.66/2538.52 | 0.00/0.01 → 0.00/0.02 | 2860.97/3114.78 → 2429.62/2527.37 | 2.35/2.54 → 1.49/1.58 | 0.50/0.72 → 0.28/0.39 | 0/0 → 0/0 |
| TypeScript | Caliente | context | 60.86/74.47 → 59.60/78.97 | 0.00/0.00 → 0.00/0.00 | 56.29/69.30 → 55.59/72.39 | 0.00/0.00 → 0.00/0.00 | 59.94/77.35 → 56.53/75.01 | 0/0 → 0/0 |
| TypeScript | Edición | literal | 235.50/285.70 → 227.01/268.08 | 0.00/0.01 → 0.00/0.00 | 77.13/124.96 → 74.31/105.89 | 0.00/0.00 → 0.00/0.00 | 0.56/0.82 → 0.32/0.59 | 0/0 → 0/0 |
| TypeScript | Edición | regex | 3579.23/7266.87 → 3137.12/8236.81 | 0.00/0.01 → 0.00/0.00 | 3420.36/7099.86 → 2981.65/8077.71 | 2.45/2.81 → 1.53/1.72 | 0.55/0.79 → 0.31/0.48 | 0/0 → 0/0 |
| TypeScript | Edición | context | 223.87/253.37 → 227.91/310.55 | 0.00/0.00 → 0.00/0.00 | 77.69/103.40 → 78.78/166.70 | 0.00/0.00 → 0.00/0.00 | 52.56/62.83 → 54.00/70.07 | 0/15 → 0/14 |

| Repo | Revisión | Arranque | Watcher | Reconciliación |
|---|---|---|---|---|
| TypeScript | pair3a base | 173881.77 | 26029.15 | 146718.60 |
| TypeScript | pair3a phase1b | 179407.83 | 26065.25 | 151861.69 |
| TypeScript | pair3b phase1b | 204173.16 | 25784.29 | 177096.37 |

## Fallo y límites del diagnóstico

El primer fallo medido se produjo en la octava regex tras editar con el perfil de usuario activo. En `pair1b-public-phase1b.json` se observan 15180,13 ms y 41408 archivos examinados. La alimentación había cambiado a batería durante el bloque anterior. La siguiente instrumentación se interrumpió deliberadamente al descubrir la activación de Voyage. Se corrigió el aislamiento en el propio banco. El nuevo fallo de `pair3b` se produjo sin Voyage y antes de editar. No se asume una causa común y no se abrió otro intento tras ese fallo. El control adicional de ediciones internas quedó pendiente.

La consulta fallida empleó 17564,66 ms en búsqueda, de los que 957,87 correspondieron a la lista, 16372,33 a la preparación y examen local y 2,07 al resto del ejecutor por lotes. La respuesta de error midió 93 bytes, coincidente con la plantilla de plazo agotado de `src/handlers/navigate.ts:1522–1525`. El presupuesto global de `src/utils/regex-worker.ts:246–251` es de 15000 ms y se comprueba al regresar del proveedor del lote. El banco guarda metadatos, sin el texto del error. El plazo agotado es una inferencia sustentada en la duración, el punto de corte y el tamaño.

El perfil `CPU.20261220.012027.7012.0.001.cpuprofile` se obtuvo con `FG_CPU_PROF=1` y el comando anterior, intervalo de 5000 μs. Al ponderar cada muestra por `timeDeltas`, en los segundos 210–220 del proceso, unos 8,51 s se atribuyen a `(idle)`. En ese tramo se observan `stat`, `lstat` y `ignoredMatcher`. Los pulsos finales registran máximos de espera del bucle de 67,90, 112,72 y 109,25 ms. El perfil de JavaScript no identifica qué operación del sistema estaba en espera. No se ha probado que se debiera exclusivamente al watcher, a la última hora de acceso o al prefiltro.

En la base, el perfil `CPU.20261220.010106.22712.0.001.cpuprofile` contiene unos 62,56 s bajo `indexAstChunks` y 54,87 s bajo `insertChunksBatch` en los segundos 35–175. Son duraciones anidadas. El arranque observado de 173,88 s incluye reconstrucción. El dato histórico de 181,8 s sigue sin explicación verificada.

**Próximo diagnóstico propuesto, pendiente de nueva autorización tras la parada.** Correlacionar los lotes que esperan E/S con eventos del directorio, llamadas al sistema y el estado inicial del índice. Mantener inalterado el plazo. Obtener una serie de contextos con el grafo completo, distinguiendo ediciones externas de las ediciones internas sin cambios de dependencias.

## Alcance

Se añadieron `bench/fastgrep/candidate.mjs`, `candidate-trace.mjs`, `compare-candidate.mjs` y `fixtures.mjs` y se adaptó `prepare.mjs`. No hay cambios de producción, API, valores predeterminados ni versión. Quedan fuera Fase 2, motor Rust, Bash, Read y publicación. No se cambió `feat/fastgrep-v2` en `e5969e5`.
