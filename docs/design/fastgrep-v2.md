# fast_grep v2 para NREKI

**Decisión.** Mantener la búsqueda exacta en JavaScript como referencia. Acelerar primero la lectura y la ejecución de regex. Añadir información semántica sólo cuando ahorre trabajo al agente. El criterio final es el costo por tarea en sesiones completas con la misma tasa de éxito.

Las referencias de código de las secciones 2 a 13 corresponden a la base `d8a4f5f`, salvo indicación expresa. Los umbrales propuestos son objetivos de evaluación. Los ejemplos de salida usan un proyecto ficticio.

## 1. Auditoría y resultado de Fase 1

### Revisión de Fase 1

La comparación controlada usa la misma raíz de 534 archivos de `d8a4f5f` y la misma gramática instalada para ambas versiones. Los comandos figuran en [el protocolo](../../bench/fastgrep/README.md). Las cifras de esta revisión son mediciones locales salvo indicación expresa.

- **H1, regresión confirmada.** La prueba `never ages a racy negative` de `tests/regex-fresh.test.ts` falló en `ac0d3a3` por aceptar una marca ambigua y pasó con `fd8cab1`. El lector registra como reutilizable sólo una identidad tomada del mismo descriptor cuyos mtime y ctime eran anteriores al comienzo de la observación por más de dos segundos. El mero paso del tiempo no valida una lectura ambigua. Con `node node_modules/tsx/dist/cli.mjs <ruta>/racy.mts 2000 0` obtuve 0 negativos obsoletos entre 2.000 reescrituras en C y otros 0 de 2.000 en D. La marca mtime coincidió en 121 y 1.318 casos respectivamente.
- **H2, falso positivo confirmado.** Con `node bench/fastgrep/measure.mjs both 30` la regex caliente sí alcanza el objetivo de Fase 1. El resultado previo de 30,375 ms bajo carga no justifica dar la meta por fallida.
- **H3, retiro la conclusión de regresión general.** En `node bench/fastgrep/mcp-corpus.mjs --legacy` las 190 consultas literales con búsqueda válida pasaron de 3,924 a 3,639 ms p50. El p95 pasó de 11,408 a 11,846 ms. En Codex, sobre sólo 14 búsquedas, el p50 pasó de 5,576 a 6,222 ms. Una pasada heterogénea no demuestra una mejora uniforme.
- **H4, riesgo confirmado.** `NREKI_FASTGREP_INDEX_MB` regula las reservas por motor. Un valor de cero impide retener entradas. El valor predeterminado de 128 MiB y la imputación de 1.536 bytes por entrada más dos bytes por unidad de texto y ruta son decisiones de diseño. `tests/grep-budget.test.ts` comprueba el límite, la invalidación y la devolución de reservas. Medimos el RSS aparte porque el proceso contiene también el parser, el servidor, los workers y memoria temporal.
- **H5, hueco confirmado.** `node bench/fastgrep/extract.mjs` leyó 118 JSONL de Claude y 114 de Codex. En Claude recuperó 357 llamadas tras excluir 28 copias. En Codex identificó 16 eventos MCP completados en tres hilos, uno copiado, y 15 llamadas literales únicas por identificador. Las 39 llamadas en 10 sesiones indicadas en la revisión quedan sin verificar. Los programas que invocan herramientas en bucles, las menciones en texto y las respuestas incrustadas no se contabilizan como eventos adicionales. No se infiere la tasa de Read de Codex. Los dos orígenes suman 372 solicitudes con 364 combinaciones de argumentos.
- **H6, omisión confirmada.** La sección sin publicar de `CHANGELOG.md` recoge los rangos optativos, el ajuste de rendimiento y el límite. `node bench/fastgrep/schema.mjs` midió 252 tokens para la definición JSON completa de navegación y un incremento de 25 al incluir `symbol_ranges` con `o200k_base`. El dato de 26 tokens por sesión no se reprodujo. El costo facturado depende del cliente.
- **H7, riesgo reproducido.** `tests/regex-worker-persistent.test.ts` mata un worker reutilizado en el primer envío. Se repite sólo ese lote una vez con el plazo original. Se comprueban también la doble muerte, el vencimiento, la compilación inválida, el exceso de coincidencias y el aislamiento de solicitudes.

**Medido con JS y sin suite ni laboratorio simultáneos.** En el i7-13620H había aplicaciones de escritorio, el IDE y un hilo persistente de Bun perteneciente a CapCut con actividad en segundo plano. Se acotó la afinidad del proceso propio a CPU 0–11 de 16 mediante `[System.Diagnostics.Process]::GetCurrentProcess().ProcessorAffinity=[intptr]4095` en PowerShell. No se modificaron las demás aplicaciones. [240 muestras](../../bench/fastgrep/results/phase1b.csv) y [resumen por etapa, memoria y orígenes](../../bench/fastgrep/results/phase1b.json). Cada pareja indica p50 / p95, 30 muestras de cada versión.

| Medición | Base histórica | Fase 1 corregida |
|---|---:|---:|
| Regex fría, ms | 114,463 / 125,247 | 99,887 / 107,345 |
| Regex caliente, ms | 100,662 / 108,829 | 12,674 / 16,479 |
| Regex selectiva caliente, ms | 98,458 / 103,693 | 8,826 / 11,176 |
| Literal caliente, ms | 6,598 / 7,106 | 5,276 / 6,239 |
| Admisión y lectura de la regex caliente, ms | 60,124 / 66,021 | 8,308 / 11,711 |
| Worker y símbolos, ms | 34,899 / 36,390 | 1,748 / 2,301 |
| Resto del motor, ms | 1,317 / 1,567 | 0,117 / 0,213 |
| Conteo, ms | 2,192 / 2,333 | 1,041 / 1,213 |
| Resto y transporte, ms | 1,719 / 2,104 | 1,595 / 1,875 |
| RSS tras la regex caliente, bytes | 377.942.016 / 406.097.920 | 377.335.808 / 406.990.848 |

La reserva contabilizada en caliente fue de 13.614.154 bytes. Los percentiles de RSS de proceso incluyen el costo del recolector y no aíslan el índice. `node bench/fastgrep/mcp-corpus.mjs` dio 372/372 respuestas idénticas a `ac0d3a3`, incluidos 52 errores iguales. Con `--legacy`, 370/370 respuestas compatibles con `d8a4f5f` también coincidieron. Se excluyeron sólo en esta segunda comparación las dos solicitudes explícitas de rangos. `node bench/fastgrep/recall.mjs` verificó los 151.220 descartes de 165.540 pares sin pérdidas (155 patrones válidos de Claude en ambos modos, dos inválidos y ninguna regex en Codex). Compilación, lint y tipos de pruebas pasaron. `NREKI_NATIVE=0` y `node node_modules/vitest/vitest.mjs run` dieron 2.909 pruebas aprobadas y 14 omitidas.

### Registro histórico anterior a la revisión

Los resultados siguientes se conservan para auditoría. Las conclusiones de rendimiento y de regresión quedan sustituidas por H2 y H3.

### Recorrido de una consulta

Los puntos de entrada corresponden a `d8a4f5f`. La columna derecha describe el cambio hasta `3062e4a`. Las duraciones de la tabla siguiente cubren grupos de etapas. No se cronometró cada función por separado.

| Etapa | Base y función | Fase 1 |
|---|---|---|
| MCP y selección del proyecto | `src/index.ts:1081–1113,1265–1300` valida argumentos, resuelve la raíz y llama a `wrapWithCircuitBreaker`. `src/router.ts:323–359` inicializa el motor y despacha. | La raíz, sus permisos y el alcance se conservan. Se admite `symbol_ranges`. |
| Validación y disponibilidad | `src/handlers/navigate.ts:1315–1375` valida patrón, radio, ruta y glob. `src/handlers/bounded-navigation.ts:58–108` elige respuesta completa o parcial. | Sin cambios de contrato. Las mediciones de velocidad excluyen respuestas parciales. |
| Selección | `src/handlers/navigate.ts:1388–1477` decide límite, grupos y reintento de mayúsculas. `src/engine.ts:1063–1108` selecciona código y texto auxiliar. | `src/engine.ts:1322–1330` reutiliza `literalFiles` y `slotsByFile` por versión. Las consultas literales mantienen su caché original. |
| Lectura | `src/engine.ts:1317–1388` reconstruía las rutas y leía todos los archivos del lote. `src/utils/safe-read.ts:89–159` comprueba admisión sobre el handle. | `src/search/regex-prefilter.ts:73` extrae condiciones necesarias del AST ECMAScript. `src/search/regex-texts.ts` y `src/utils/safe-read.ts:61` revalidan positivos por apertura y negativos con `lstat`. El plan se ejecuta en `src/engine.ts:1361–1415`. |
| Escaneo y asignación | `src/utils/regex-worker.ts:166–208` creaba y terminaba un hilo por consulta. `src/native/accelerator.ts:406–437` y `crates/nreki-core/src/lib.rs:42–57` transfieren textos como `Vec<String>` cuando se carga el addon. `src/engine.ts:1261–1308` asigna hits al fragmento válido más específico. | Se conserva un hilo inactivo por módulo, liberable al terminar el proceso y con vencimiento de 60 s. Cada búsqueda obtiene uso exclusivo. Se destruye el hilo tras fallo o timeout. Se envían sólo los candidatos. Se consultan los slots vigentes al recibir las coincidencias. |
| Composición y entrega | `src/handlers/navigate.ts:1549–1846` desduplica y limita. `src/router.ts:161–276` puede añadir memoria. `src/middleware/circuit-breaker.ts:21–26` mide la respuesta que entrega el servidor. | `src/utils/token-estimator.ts:34–55` reutiliza el último conteo exacto de hasta 65.536 unidades UTF-16 en el mismo turno del bucle de eventos. Si cambia el texto, se vuelve a contar. No se aproxima el recorte. |

**Implementación comprobada.** El primer intento agrupó lectura y escaneo en bloques iguales. El segundo solapa hasta 512 comprobaciones previstas, con hasta 64 aperturas previstas por ventana y 64 operaciones simultáneas aun ante cambios masivos. Cuenta resultados en lotes de 64, aunque haya anticipado E/S del siguiente. Revalida al cambiar de revisión. No usa trigramas en Fase 1. La evidencia negativa admite 32.768 archivos o 33.554.432 unidades UTF-16, con metadatos adicionales. Al llenarse se vuelve a la lectura normal para las rutas sin evidencia. Los textos nunca se devuelven desde esa caché. Si no hay un literal seguro, se lee y escanea todo el ámbito recorrido.

### Tiempos por MCP

**Medido en esta ejecución.** Windows, NTFS, i7-13620H, Node 24.22.1, JS forzado, servicio semántico externo desactivado. Árbol de `d8a4f5f` exportado por Git con 515 archivos de código y 19 de texto, 6.417.525 bytes admitidos. Misma gramática TS en ambos servidores. El cliente alternó el orden de las versiones en 30 rondas. En frío se midió la primera regex de cada proceso tras reconciliar el índice mediante una consulta literal. No se vació la caché del sistema operativo. En caliente se tomaron 30 observaciones por consulta en el último proceso de cada versión. Hubo carga concurrente durante parte de las rondas frías. Cada pareja expresa **p50 / p95 en ms**.

| Consulta | Base | Fase 1 |
|---|---:|---:|
| `handleFastGrep\s*\(`, fría | 294,687 / 362,881 | 264,633 / 302,030 |
| `handleFastGrep\s*\(`, caliente | 242,784 / 273,309 | 30,375 / 39,680 |
| `fastGrepRegexOnFiles\s*\(`, caliente | 237,205 / 261,396 | 19,280 / 26,135 |
| `handleFastGrep` literal, caliente | 13,042 / 23,198 | 10,598 / 19,717 |

| Etapa medida de `handleFastGrep\s*\(` | Base fría | Fase 1 fría | Base caliente | Fase 1 caliente |
|---|---:|---:|---:|---:|
| Plan de archivos, admisión, metadatos y lectura | 187,057 / 233,452 | 190,441 / 220,688 | 162,627 / 186,972 | 20,469 / 28,749 |
| Worker, transferencia y símbolos | 87,244 / 105,730 | 56,908 / 63,979 | 69,586 / 81,101 | 3,714 / 4,834 |
| Resto del motor | 6,274 / 7,407 | 4,317 / 6,173 | 2,361 / 3,737 | 0,216 / 0,405 |
| Conteo de tokens | 7,316 / 9,131 | 4,211 / 6,764 | 4,650 / 7,079 | 2,133 / 3,301 |
| Composición, router, transporte y resto | 7,374 / 11,803 | 7,125 / 16,302 | 3,315 / 4,116 | 3,227 / 4,718 |

Los percentiles se calculan desde cada muestra y no son aditivos. Los [240 registros](../../bench/fastgrep/results/mcp.csv) y el [resumen](../../bench/fastgrep/results/mcp.json) incluyen las cuatro condiciones. La ejecución inicial con la referencia sin todas las gramáticas producía fragmentos de archivo completo. Sus p50 preliminares de 37,358 y 27,423 ms no son válidos para aceptar la meta. Se añadió una comprobación explícita del símbolo al banco.

### Equivalencia, cobertura y costo

**Medido.** El [resumen de corpus](../../bench/fastgrep/results/corpus.json) corresponde a 116 JSONL locales, con 24 copias de llamadas descartadas por identidad y una fila malformada sin llamada identificada. Las 339 llamadas (146 regex y 193 literales) contienen 337 combinaciones distintas. Las consultas no se publican. Las mismas entradas se ejercitaron contra una raíz de prueba común, sin reconstruir el estado histórico de cada proyecto.

- MCP comparó los bytes de las respuestas JSON del SDK en 339 llamadas. Cero diferencias, cero respuestas parciales y 51 errores idénticos de ruta o entrada. Ambos procesos partieron del mismo directorio vacío de historial. Compartir el historial hizo que una respuesta de diagnóstico incorporase el aviso de sesión en una sola variante. Se corrigió la preparación sin eliminar ni normalizar ese texto.
- Una pasada por versión durante la suite dio 155,452 / 355,973 → 24,276 / 73,007 ms en las 118 regex con respuesta de búsqueda y 9,431 / 28,062 → 9,802 / 32,499 ms en los 170 literales. El literal real mostró una pequeña regresión. Esta muestra heterogénea no sustituye a las repeticiones controladas.
- En `handleFastGrep` se cotejaron 339 respuestas y 253 variantes sin `path` ni `glob`. Cero diferencias en las 592 respuestas, incluidos 42 errores iguales. En las 119 regex ampliadas que alcanzaron archivos, el p50 del manejador fue 41,554 ms. No se garantiza el objetivo al ampliar el alcance.
- De las 146 regex, dos eran inválidas. Para las 144 válidas con y sin `i`, sobre 534 archivos se verificaron los 140.102 descartes de 153.792 pares con el worker sin filtro. Cero pérdidas, límites o timeouts. La prueba generativa añadió 4.536 patrones distintos, 108.864 combinaciones y cero falsos negativos. Esta evidencia empírica no constituye una prueba para toda la gramática.
- `tsc` y `tsc -p tsconfig.test.json` pasaron. Vitest aprobó 2.909 pruebas y omitió 8. En `fastgrep-coverage.test.ts` pasaron 19 y se omitieron 2. El commit separado `3062e4a` añade seis pruebas de rangos. La comprobación MCP confirmó que se enruta la opción.
- Los resultados de `fast_grep` representan 452.696 de 31.673.832 unidades de texto de herramientas, un 1,43 %. Bash y Read suman el 73,03 %. Un `Read` abrió el mismo archivo inmediatamente en 103/339 casos (30,38 %), en las siguientes cinco herramientas en 142/339 (41,89 %) y en el resto del hilo en 211/339 (62,24 %). Entre las 299 respuestas con ubicaciones reconocibles, la ventana de cinco da 47,49 %. La nueva referencia de evaluación será 142/339. Una asociación temporal no demuestra que el grep provocó la lectura.
- La inspección local con `npm pack --dry-run --ignore-scripts --offline --json` dio 792 entradas y cero binarios `.node`, archivos de `bench` o de `.nreki`. No se verificó un tarball remoto.

**No verificado.** El 48,8 % carece de una ventana y un denominador reproducidos. Tampoco se verificaron el 0,5 % de costo del grep, las 5.000–8.000 unidades equivalentes por turno ni los porcentajes históricos A/B como resultados independientes. `CHANGELOG.md:66–71` registra resultados distintos por tarea. No se atribuye ahorro en dinero o lecturas a la Fase 1 hasta medirlo con éxito controlado. No se repitió la comparación con `rg`.

### Laboratorio reproducido

**Medido aparte.** El [laboratorio conservado](../../bench/fastgrep/lab/README.md) se ejecutó sobre el checkout previo a los cambios. Admitió 534 archivos y 6.384.500 bytes. La exportación de Git de las pruebas de producto tiene el mismo número de archivos y diferente cantidad de bytes. No se mezclaron los datos. [Salida del laboratorio](../../bench/fastgrep/results/lab-reproduction.txt).

| Magnitud medida | Resultado | Alcance |
|---|---|---|
| Literales selectivos en Rust | 0,29 µs para `fastGrepRegexOnFiles`, 3,36 µs para `handleFastGrep` y 8,77 µs para `NrekiEngine` | Se confirmó el orden de microsegundos para posiciones y líneas. `return` tardó 579,4 µs. |
| Índice de Rust | 14.911.612 bytes de datos adicionales, 2,34 veces el texto | Incluye bitmaps, líneas, posiciones y tabla UTF-16. Excluye el asignador, tablas hash y el corpus. Construcción de 120,19 + 167,4 ms. |
| Regex por MCP sobre instantánea | JS con worker reutilizado 2,331 y 7,313 ms. Addon 2,458 y 6,888 ms | Mismos dos patrones, de más a menos selectivo. Se hicieron 21 repeticiones por serie en el protocolo del laboratorio, con literales elegidos a mano y sin `stat` por consulta. |
| Conteo del literal de 9.388 caracteres | 2,081 ms de mediana en la base JS | Se confirmó el costo de varios ms, no exactamente 3,7. |

**Decisión revisada.** H2 y H3 sustituyen la interpretación original. Se habilita la Fase 2 tras las comprobaciones anteriores. [Comandos y protocolo](../../bench/fastgrep/README.md).

## 2. Arquitectura de destino

Una consulta fija una versión del corpus, el conjunto admitido por raíz y el orden de recorrido. El planificador puede ahorrar trabajo dentro de ese conjunto. El verificador conserva la semántica de la búsqueda. El compositor decide qué mostrar. Estos contratos permiten sustituir el motor sin modificar a los clientes.

| Operación interna | Entrada | Salida y obligación |
|---|---|---|
| `acquire` | Raíces autorizadas, ruta, glob, consistencia | Vista inmutable con `epoch`, revisiones por archivo y cobertura. Las rutas desautorizadas salen de la vista inmediatamente. |
| `plan` | Patrón, opciones y estadísticas de la vista | Superconjunto de archivos y, si es seguro, posiciones posibles. Un archivo sin índice completo siempre pasa al verificador. |
| `verify` | Plan y texto físico decodificado | Coincidencias ordenadas por archivo y desplazamiento, estado de límites y omisiones. Conserva la coincidencia fuera de cualquier símbolo. |
| `enrich` | Coincidencias y versión semántica compatible | Símbolo contenedor, roles, procedencia de referencias y vecinos. Puede devolver datos parciales identificados como tales. |
| `compose` | Coincidencias, cobertura, opciones y presupuesto | Respuesta MCP determinista. La vista clásica sigue disponible sin campos nuevos. |
| `publish` | Altas, cambios y bajas de una raíz | Siguiente versión visible de una sola vez. Una consulta ya iniciada conserva su vista salvo revocación de acceso. |

### Índice híbrido y verificación

El texto completo es la unidad de búsqueda. Concatenar fragmentos AST perdería espacios, comentarios y código entre declaraciones. El índice usa trigramas de bytes UTF-8 del texto decodificado, con identificadores locales de archivo y posiciones relativas. El camino JS convierte a unidades UTF-16 al entregar resultados.

- **Poco frecuentes.** Listas ordenadas de `(FileId, byteOffset)` codificadas por diferencias y bloques con saltos. Elegir las dos listas menos costosas y verificar la distancia entre ambas para literales contiguos. Un solo trigrama permite buscar con una sola lista.
- **Frecuentes.** Bitmaps por archivo, densos o Roaring según los bytes reales. Cambiar de representación cuando el costo de almacenar y visitar posiciones supere el de intersectar el bitmap y verificar los textos. Calibrar el umbral con consultas separadas del conjunto de evaluación.
- **Verificación.** Comprobar el literal completo con `indexOf` en JS o `memmem` con SIMD cuando esté disponible en Rust. Con regex, ejecutar el patrón original en el archivo candidato. Recortar el texto al literal rompería anclas, contexto y anticipaciones. Para patrones comunes, cortos o sin filtro viable, recorrer directamente los textos. Conservar orden, solapamientos, límites y prioridad de archivos secundarios de la base.

### Planificador conservador de regex

El contrato es `coincide(p, f) ⇒ f ∈ candidatos(p)`. En Fase 1 sólo se aprovechan literales obligatorios demostrables. En Fase 2 un analizador compatible con la gramática ECMAScript construye un árbol de condiciones necesarias. Cada hoja literal aporta sus trigramas seguros. Las concatenaciones intersectan, las alternativas unen y las repeticiones de mínimo cero aportan el universo. Una rama sin restricción en una unión hace universal esa unión. Un patrón que admite la cadena vacía requiere examinar todos los archivos.

| Patrón | Filtro permitido en Fase 2 |
|---|---|
| `foo.*Bar` | `foo AND Bar`, sin exigir distancia fija |
| `(read\|write)File` | `(read OR write) AND File`, con las listas de los literales |
| `(foo)?bar` | `bar` |
| `foo\|[0-9]+`, `^.{140,}$` | Todo el ámbito |

Ante escapes ambiguos, referencias hacia atrás, reglas de mayúsculas sin equivalencia demostrada, patrón desconocido o exceso de complejidad del plan, ampliar a escaneo completo. Nunca descartar una rama de una alternativa para abaratar el plan. La validación, el límite por lote y la interrupción del worker se mantienen aunque el filtro descarte casi todo. JS sigue siendo el oráculo para las expresiones que Rust interpreta de forma diferente.

### Semántica incremental

Extraer de Oxc para TS/JS y de Tree-sitter para los demás lenguajes admitidos una tabla de intervalos, ámbitos, símbolos y referencias. Guardar por separado el rol sintáctico, el destino resuelto y la evidencia de resolución. Un nodo de llamada puede tener rol `CALL` y destino desconocido. Una arista entre consumidores del mismo tipo sólo indica relación. Para TS/JS, confirmar identidades ambiguas con el servicio de lenguaje disponible, fuera del recorrido crítico.

La referencia de Nova es `D:\Nova\crates\db\src\query.rs:91–137`. El AST de Oxc vive dentro del analizador y sólo se conservan datos propios. `exports.rs:214–225,564–572` corta la invalidación de consumidores de una tabla de exportaciones idéntica. En NREKI, cambiar `return foo()` por `return bar()` siempre recalcula las llamadas locales y sus inversas, incluso si la firma pública se conserva. Si cambia el tipo inferido, se invalidan también sus consumidores. Recalcular el grafo de importaciones y PageRank sólo al cambiar las aristas que los alimentan. Salsa, si llega la Fase 4, gestionará esos resultados derivados. Las consultas libres no se memorizan en Salsa.

## 3. Datos y presupuesto de memoria

| Estructura | Representación propuesta |
|---|---|
| Vista | `(rootId, epoch, policyVersion)` y directorio de segmentos inmutables. Los identificadores de archivo son estables dentro de la raíz y no dependen de los índices compactables de `fgCache`. |
| Archivo | Ruta canónica, revisión, identidad y metadatos del disco, huella del texto admitido, bloque de texto y tabla `u32` de inicios de línea. Puntos de conversión UTF-8/UTF-16 sólo donde hagan falta. |
| Índice | Diccionario disperso `u24 → (frecuencia, representación, segmento)`, listas, bitmaps y revisiones eliminadas. Los desplazamientos son locales al archivo. |
| Semántica | Intervalos semiabiertos con padre, símbolo calificado, máscara de roles, referencias directas e inversas. La revisión de cada fila ha de coincidir con la del texto. |

**Límite propuesto.** `NREKI_FASTGREP_INDEX_MB` fijaría un techo en MiB para memoria adicional del buscador, con `0` para desactivar el índice. Ensayar `128` MiB como valor inicial configurable. El factor histórico de aproximadamente 2,3 veces el texto es una referencia del laboratorio original, sin garantía de extrapolación. Medir separadamente el costo base de `fgCache`, el incremento de RSS, las asignaciones externas de Node, la memoria nativa y el pico con dos generaciones coexistentes.

Antes de reservar cada bloque, sumar texto duplicado, índices, tablas, deltas, consultas en curso y espacio de compactación. Si falta espacio, retirar semántica regenerable, degradar posiciones a bitmaps y por último dejar segmentos sin índice. Marcar esos archivos para escaneo íntegro. Si el corpus tampoco cabe, usar el lector admitido por lotes. En `snapshot` sólo se puede recuperar una versión desalojada si se verifica su huella, de lo contrario se informa como pendiente. Medir la degradación imponiendo techos decrecientes y repetir el oráculo de equivalencia en cada escalón.

## 4. Consistencia y cobertura

**`fresh`, predeterminado.** Mantener el alcance de la base. Para regex, comprobar metadatos de todas las rutas del ámbito recorrido antes de excluir candidatos por contenido, incluidos los archivos que la versión anterior consideraba negativos. Compartir validaciones de carpetas sólo dentro de una consulta. Comparar identidad del archivo, tamaño y marcas de modificación y cambio con la revisión admitida. Ante cambio, duda, evento pendiente o ausencia de texto confiable, pasar por el lector seguro y comprobar el contenido nuevo antes de filtrar. Una baja, un enlace nuevo, pérdida de acceso o exceso de tamaño invalida el texto viejo y actualiza la cobertura. La ruta literal debe pasar la misma batería de pruebas antes de ofrecerle garantías adicionales.

El `stat` de todos los archivos cuesta O(archivos) incluso con cero candidatos. Los metadatos pueden coincidir en sistemas con resolución temporal insuficiente. Usar relectura ante sellos no fiables y documentar la ventana de cambios entre comprobaciones. La garantía se refiere a las rutas conocidas y examinadas, sin prometer una transacción atómica del sistema de archivos ni detectar altas aún desconocidas del watcher. No transformar una búsqueda interrumpida por límite en una afirmación de ausencia.

**`snapshot`, futuro y explícito.** Fijar la última generación publicada y comunicar su versión, archivos pendientes, descartados y si se está reconstruyendo. Revalidar límites de acceso y exclusiones, incluidas revocaciones. Suprimir la porción cuya admisión ya no pueda garantizarse. El texto puede estar atrasado. Una búsqueda sobre esa versión nunca autoriza editar sin validar la revisión vigente.

## 5. Arranque, cambios y persistencia

1. Publicar primero la búsqueda existente. Construir los segmentos en segundo plano con prioridad inferior a una consulta interactiva. Combinar índice completo y escaneo del resto en el orden original antes de aplicar `limit`.
2. Tomar un ticket de revisión al leer. Al publicar, comparar el ticket con la versión actual y desechar el trabajo obsoleto. Los cambios se consolidan por ruta. Una sustitución atómica o un renombre retira la entrada anterior y publica la nueva en la misma generación. Las ediciones rechazadas o revertidas nunca se incorporan desde el estado provisional del editor.
3. Sustituir las posiciones del archivo modificado incluso cuando conserva los mismos trigramas. La diferencia de conjuntos sólo actualiza pertenencia. Invalidar roles, rangos y aristas en la misma revisión. En caso de pérdida de eventos, marcar cobertura pendiente y reconciliar con el inventario de disco.
4. Compactar segmentos fuera del hilo de consulta, conservar los antiguos hasta liberar sus lectores y descartar una construcción si excede el presupuesto.

**Persistencia aplazada.** Primero medir arranque, reconstrucción y frecuencia de reinicio. Si la reconstrucción domina en proyectos grandes, evaluar segmentos locales en `.nreki/fastgrep/` con versión de formato, raíz, políticas de admisión, decodificador y huellas por archivo. Guardar únicamente datos regenerables, excluirlos del watcher y del control de versiones, publicar el manifiesto mediante sustitución atómica y tratar corrupción o incompatibilidad como fallo de caché. Revalidar las entradas antes de servirlas. El índice también puede revelar fragmentos del código, así que debe tener las mismas restricciones locales que la base del proyecto.

## 6. API y composición de respuestas

El contrato externo sigue siendo `nreki_navigate` con `action:"fast_grep"`. Sin argumentos nuevos se mantienen el formato, el reintento sin distinción de mayúsculas cuando corresponde, la alternativa literal con `|`, la agrupación, el orden y los límites.

| Opción | Predeterminado | Contrato |
|---|---|---|
| `symbol_ranges` | `false` | Fase 1, commit independiente. Añadir el intervalo inclusivo del símbolo contenedor cuando se conoce. |
| `role` | Sin filtro | Fase 3. Un rol entre `DEF`, `MUT`, `CALL`, `READ`, `TYPE`, `IMPORT`, `TEST`, `STR`. Una operación compuesta puede leer y escribir. `TEST` describe el contexto y es compatible con otros roles. |
| `depth` | `0` | Fase 3. `1` añade una tarjeta por símbolo inequívoco. Con `group_by` se mantienen los agregados sin tarjetas. |
| `include_invariants` | `false` | Fase 3. Incluye las notas asociadas a la definición identificada, respetando vigencia y procedencia. |
| `consistency` | `"fresh"` | Fase 2. `"snapshot"` añade versión y cobertura, incluso para cero coincidencias. |

Ejemplos exactos de líneas del cuerpo de la respuesta, sin la cabecera común. Con `{"action":"fast_grep","query":"cobrar","symbol_ranges":true}` se conserva el número de la coincidencia.

```text
src/x.ts :: Clase.metodo (L13): return cobrar(total) [L10-L20]
```

La vista propuesta para `{"action":"fast_grep","query":"cobrar","role":"DEF","depth":1,"include_invariants":true,"symbol_ranges":true}` permite inspeccionar las consecuencias de editar la función.

```text
[DEF] src/pago.ts :: cobrar (L22): export function cobrar(total: number) [L22-L34]
  Firma  cobrar(total: number) → Recibo
  Llamadores verificados  src/x.ts:13 Clase.metodo
  Dependencias verificadas  src/impuesto.ts:8 calcularIVA
  Invariante registrada  ASSERT redondear al final
```

Con `{"action":"fast_grep","query":"cobrar","depth":1,"consistency":"snapshot"}` una coincidencia sin resolución y un literal de texto se distinguen de una referencia verificada.

```text
[snapshot v42] 2 archivos pendientes, 1 omitido
[CALL] src/plugin.ts :: ejecutar (L11): plugin.cobrar(total) [destino sin resolver]
[STR] src/ui.ts :: etiqueta (L5): return "cobrar"
```

El rol se aplica antes del límite. Si falta el árbol de un archivo, indicar cuántas coincidencias quedaron sin clasificar. La vista clásica siempre conserva esas coincidencias. Generar la tarjeta una vez por identidad calificada. Separar vecinos sugeridos por tipos, PageRank o similitud bajo `Relacionados`. Aplicar PageRank sólo para desempatar vecinos y usar ruta y línea para hacer estable el orden.

**Presupuesto.** En la vista ampliada, reservar primero cobertura, coincidencias y aviso de truncamiento. Después añadir firma, invariantes solicitadas y vecinos de mayor utilidad mientras quepan en `token_budget`. Recortar por unidades completas, indicar cuántas se omitieron y conservar el destino navegable. Aprovechar un límite conservador para bloques claramente pequeños y verificar exactamente los casos cercanos al corte. En la vista clásica el conteo de uso queda separado del recorte. Probar también secuencias de consultas porque `src/router.ts:181–193` utiliza el acumulado al refrescar memoria de sesión.


## 7. Mapa de integración

Las pruebas con nombre ya existen bajo `tests/` en la base. El signo `+` indica un caso que deberá añadirse al activar la capacidad correspondiente.

| Punto de integración | Cambio previsto | Riesgo | Prueba |
|---|---|---|---|
| `src/index.ts:1268–1291`, `src/router.ts:95–103,342` | Validar y propagar sólo opciones explícitas. | Divergencia entre SDK y enrutador. | `fastgrep-options.test.ts` + cliente anterior y cliente con opciones. |
| `src/engine.ts:1063,1317` y `src/handlers/navigate.ts:1315,1414,1727` | Separar admisión, candidatos, verificación y composición. | Alterar orden, cobertura o truncamiento. | `fastgrep-coverage.test.ts`, `fastgrep-group-cap.test.ts` + reproducción byte a byte. |
| `src/search/fastgrep-cache.ts:10–95,159` | Asociar revisión y texto completo al índice. | Reutilizar posiciones tras compactación. | `fastgrep-cache.test.ts`, `fastgrep-coverage.test.ts:338` + edición durante publicación. |
| `src/utils/regex-worker.ts:42,166–205` | Reutilizar el worker sano, aislar solicitudes y reemplazarlo ante tiempo agotado o error. | Respuestas cruzadas, bloqueo del servidor. | `regex-safety.test.ts` + concurrencia, fallo y recuperación. |
| `crates/nreki-core/src/lib.rs:35–52`, `src/native/accelerator.ts:28–92` | Añadir interfaz de corpus residente por revisión. | Diferencias de dialecto, ABI o índices UTF-16. | `native-accelerator-parity.test.ts`, `audit-20261205-native-loader.test.ts` + instalar desde tarball. |
| `src/handlers/context-pack.ts:878,963,1230–1240` | Reutilizar coincidencias y notas de la misma revisión. | Duplicar contexto o enseñar código obsoleto. | `context-selection.test.ts`, `context-remap.test.ts` + presupuesto combinado. |
| `src/utils/engram-identity.ts:28,147`, `src/handlers/guard.ts:606,667–683` | Mostrar engrams vigentes y conservar la regla `ASSERT` de `nreki_guard`. | Confundir homónimos o resucitar notas vencidas. | `engram-identity.test.ts` + cambiar el cuerpo de dos métodos del mismo nombre. |
| `src/engine.ts:894`, `src/repo-map.ts:404,790`, `src/compressor-foveal-cross-file.ts:120–175` | Usar grafo y PageRank disponibles para ordenar relaciones. | Atribuir una llamada por compartir tipo, reconstruir el grafo en cada consulta. | `repo-map.test.ts`, `handle-type-graph.test.ts` + cambio de llamada con firma estable. |
| `src/hooks/native-receipts.ts:95–136`, `.nreki/receipts/` | Separar lecturas verificadas de fragmentos mostrados por grep. | Dar permiso para editar a partir de una coincidencia. | `audit-20261203-receipts.test.ts` + grep sin recibo y dos sesiones independientes. |
| Watcher de `src/engine.ts:374–379,1456,1554` | Publicar altas, cambios y bajas por versión. | Eventos perdidos o invertidos. | `engine-watcher.test.ts` + guardado atómico y reconciliación. |
| `templates/hooks/nreki-enforcer.mjs:660–684,1008–1022`, `src/hooks/host-hooks.ts:738–754` | Mantener reglas de lectura y escritura. Estudiar sugerencias en un experimento posterior. | Bloqueos, reintentos y efectos sobre comandos. | `host-hooks.test.ts`, `cognitive-enforcer.test.ts` + comparación con hooks actuales. |

## 8. Casos límite

- **Unicode y mayúsculas.** Conservar las unidades de código JS, sin normalizar texto. Comprobar pares sustitutos, caracteres combinados, sigma final y cambios de longitud. Si una comparación sin distinción de caso no se puede representar con seguridad, omitir el filtro o incluir todos los archivos afectados. Para `ignore_case` y el reintento automático, verificar con la semántica de la base.
- **Saltos de línea y codificación.** Conservar CRLF físico y usar el mismo tratamiento del CR terminal y del modo multilínea que `src/utils/regex-worker.ts:26–85`. Eliminar BOM con el lector de origen. Para archivos auxiliares respetar UTF-8 y UTF-16 con BOM y la detección de NUL de `src/search/text-files.ts:58–70`. Verificar líneas vacías, última línea sin LF y coincidencias de longitud cero.
- **Líneas enormes.** Escanear la línea completa y acotar sólo la vista previa. Calcular sus coordenadas mediante la tabla de líneas. Conservar los límites y errores de seguridad incluso si hay muchas coincidencias en una línea.
- **Admisión.** El máximo de la base es exactamente 500 000 bytes (`src/utils/file-filter.ts:23`). Probar el límite y un byte más. Conservar la distinción entre texto excluido, archivo omitido y archivo examinado. Aplicar `src/utils/safe-read.ts:89–159` también al reconstruir segmentos. No seguir enlaces, abrir dispositivos o exponer rutas sensibles desde la caché.
- **Repositorios anidados.** Resolver `path:"web/"` desde la raíz activa con `nestedGitBoundary` (`src/utils/project-filter.ts:51`). Validar cada ancestro y las raíces compartidas según `src/index.ts:1113–1177`. Si el hijo está autorizado, consultar su vista en la misma petición y rotular la ruta respecto de la raíz solicitada. Mantener preferencias explícitas de raíz y rechazar cruces no admitidos. En monorepos con raíces solapadas, deduplicar archivos por identidad dentro del mismo dominio de acceso. Ampliar `workspace-nested-git.test.ts` con gitfile, exclusiones y rutas relativas en Windows.

## 9. Distribución

El motor JS debe superar toda la batería con `NREKI_NATIVE=0` y en una instalación sin dependencias opcionales. La base carga sólo el archivo local construido dentro de `crates/nreki-core`. El alcance `@nreki` se considera ajeno y queda excluido de la resolución.

La primera alternativa para binarios precompilados es distribuirlos bajo el paquete ya controlado `nreki`, en `native/<plataforma>-<arquitectura>-<abi>/`. Medir el tamaño del tarball. Si resulta excesivo, preparar paquetes específicos en `optionalDependencies` sólo tras confirmar la propiedad del nombre y fijar versiones exactas. Iniciar la matriz con Windows x64 MSVC, macOS ARM64 y Linux x64 GNU. Distinguir libc en Linux. Rechazar ABI incompatible, enlaces y archivos fuera de la instalación esperada. Nunca buscar un complemento por nombre en el proyecto que se analiza.

Probar el tarball instalado en un directorio vacío, ausencia de binario, ABI incorrecta, fallo de carga y paridad bajo cada plataforma. En la interfaz residente, enviar texto por archivo modificado y devolver identificadores, rangos y estado por consulta. Si falla una operación nativa, repetir la consulta completa en JS sobre la misma revisión o informar que la revisión cambió. Esta propuesta no incluye publicación.

## 10. Medición

**Latencia.** El reloj del cliente mide desde `callTool` hasta recibir la respuesta. Conservar cada muestra y separar arranque del servidor, primera regex tras reconciliación, caché caliente y primera consulta tras edición. Usar al menos 30 repeticiones por condición y publicar p50 y p95. Declarar revisión, CPU, Node, sistema de archivos, corpus, presencia del addon, patrón y límites. Una primera consulta del proceso no implica caché fría del sistema operativo.

`bench/fastgrep/trace.mjs` permite observar las etapas de la Fase 1 en ejecuciones secuenciales. Para telemetría futura, asignar un identificador por llamada y cronometrar con reloj monótono en estas fronteras.

| Etapa | Datos mínimos |
|---|---|
| Enrutamiento y espera | Raíz, generación, modo de consistencia, espera por reconciliación y cola del worker. |
| Admisión y lectura | Rutas examinadas, sellos comprobados, aciertos de caché, archivos releídos, bytes y causas de omisión. |
| Plan y búsqueda | Listas consultadas, candidatos, bytes verificados, tipo de motor, tiempo del filtro, transferencia y ejecución. |
| Enriquecimiento y respuesta | Resoluciones verificadas, tiempo de composición, conteo, tamaño de salida y truncamiento. |
| Extremo a extremo | Tiempo MCP total y resto sin atribuir. Concurrencia y solapamientos se registran aparte. |

Calcular tiempos exclusivos por muestra antes de calcular percentiles. Restar medianas de etapas distintas no da el tiempo residual. Guardar datos agregados locales sin patrones ni código. Reservar `.nreki/fgv2/` para el corpus privado. Para comparar corrección, usar las mismas raíces y una revisión de archivos congelada, conservar duplicados y separar consultas no reproducibles, errores originales y rutas ausentes.

**Read posterior.** Enlazar cada llamada con su respuesta por identificador en el mismo hilo. Contar como máximo un acierto por llamada si un `Read` posterior apunta a una ruta mostrada y normalizada. Excluir lecturas emitidas en paralelo antes de recibir la respuesta. Informar el cociente sobre todas las llamadas y por separado sobre respuestas con rutas reconocidas. `bench/fastgrep/extract.mjs` separa cualquier lectura de la del mismo archivo y permite observar las ventanas de 1, 3, 5, 10 herramientas y el resto del hilo. Fijar las siguientes cinco como criterio primario para el experimento y comparar la lectura inmediata y el resto de la sesión como sensibilidad. La cifra histórica requiere el mismo denominador, ventana y selección de hilos antes de usarla como base.

**Costo y éxito.** Sellar tareas inéditas antes de ajustar el motor. Aleatorizar por tarea y repetir con el mismo modelo, presupuesto, instrucciones comparables y estado inicial limpio en tres condiciones, sin NREKI, NREKI clásico y NREKI con vista semántica. Usar pruebas ocultas comunes y registrar intentos fallidos, turnos, lecturas, Bash y reintentos. Sumar por sesión los tokens facturados de entrada, caché y salida a tarifas congeladas, sin duplicar categorías. Separar caracteres de herramientas, tokens estimados y costo facturado. Informar costo medio por intento y costo total dividido por éxitos, además de p50/p95 y diferencias emparejadas con intervalos de confianza por tarea. Predefinir el tamaño muestral y el margen de no inferioridad en éxito. Si los datos no demuestran ahorro y éxito comparable, mantener la vista apagada.

## 11. Qué adoptar de otros buscadores

| Fuente primaria | Decisión para NREKI |
|---|---|
| [Russ Cox, Regular Expression Matching with a Trigram Index](https://swtch.com/~rsc/regexp/regexp4.html) | Usar condiciones necesarias con uniones e intersecciones y verificar después cada candidato. El análisis de Go necesita adaptación a ECMAScript para preservar los resultados de JS. |
| [Zoekt, diseño del índice posicional](https://github.com/sourcegraph/zoekt/blob/main/doc/design.md#positional-trigrams) | Comprobar distancias entre dos trigramas raros. Reservar posiciones para las listas que compensen su espacio en una sesión local. |
| [GitHub, diseño de Code Search](https://github.blog/engineering/architecture-optimization/the-technology-behind-githubs-new-code-search/) | Los n-gramas dispersos de longitud variable ofrecen una opción si las listas frecuentes dominan las consultas. Aplazar esa complejidad y la partición distribuida hasta observar saturación local. |
| [Andrew Gallant, diseño y mediciones de ripgrep](https://burntsushi.net/ripgrep/) | Aprovechar la búsqueda vectorizada de literales y conservar un escaneo secuencial competitivo. Evitar arrancar un proceso por consulta cuando el servidor ya posee la vista admitida. |

### Experimentos adicionales

| Hipótesis | Costo | Prueba de decisión |
|---|---|---|
| Unificar varias palabras de `context` en un barrido multipatrón mediante Aho-Corasick. | Construir el autómata, conservar límites por término y coincidencias solapadas. | Comparar lecturas físicas y p95 de `context` con las mismas selecciones, orden y cobertura. |
| Conmutar entre índice y recorrido lineal según la densidad estimada de candidatos. | Mantener estadísticas por segmento y calibrar un costo por byte y por salto. | Medir p95 en consultas frecuentes y la diferencia frente al más rápido de ambos planes en tareas reservadas. |
| Usar fragmentos de respuesta que prioricen líneas aún no vistas en la sesión. | Registro efímero por revisión, aislamiento de sesiones y manejo de compactación de contexto. | A/B con archivos revisitados. Exigir menos tokens y lecturas, sin más turnos ni pérdida de éxito. Nunca suprimir una coincidencia solicitada. |
| Auditar en segundo plano una muestra del filtro con el escaneo completo. | CPU adicional limitada y comparación sobre la misma instantánea. | Inyectar un índice incompleto y medir tiempo hasta detectar la divergencia. Desactivar el segmento al primer falso negativo. |

## 12. Preparación para Bash y Read

El rango y la identidad de revisión permiten sugerir una lectura precisa con `offset = inicio` y `limit = fin − inicio + 1`. Una coincidencia no acredita la lectura del símbolo entero. Los recibos nativos permanecen separados y sólo se consultan en su propia sesión. Tras editar, volver a comprobar la revisión antes de considerar duplicada una lectura.

En otro experimento, medir primero en modo observación qué comandos de prueba o compilación generan salidas largas y qué errores tendría que conservar un resumen. Evaluar después un filtro voluntario que mantenga código de salida, señales, diagnósticos relevantes y acceso al registro completo. Contabilizar reintentos y solicitudes del registro. La Fase 1 conserva los hooks, límites y comandos actuales.

## 13. Fases y criterios de descarte

| Fase | Entrega y objetivo | Decisión si falla |
|---|---|---|
| 1. Ejecución JS | Worker persistente, validación de archivos y relectura selectiva, filtro seguro y conteo económico. Regex caliente por MCP con p50 inferior a 30 ms. Igualdad byte a byte, cero pérdidas frente al escaneo y suite en verde. Probar el rango optativo en un commit separado. | Retirar la optimización que altere cobertura o respuesta. Si tras dos intentos razonables se incumple una meta, parar y reportar las muestras y el cuello de botella. |
| 2. Índice | Medir en NREKI, `D:\Nova` y una revisión fija de un proyecto público con al menos 20 000 archivos admitidos. Objetivo de 1–50 µs de núcleo para consultas selectivas y 2–10 ms por MCP en caliente. Informar `fresh` y `snapshot` por separado. | Si la validación del disco consume el presupuesto, publicar ese límite de `fresh`. Mantenerlo como valor por defecto. Descartar representaciones que empeoren memoria o p95 sin beneficio medible. |
| 3. Vista semántica | Activación voluntaria. En tareas selladas exigir menor costo que sin NREKI, menos lecturas posteriores que con grep clásico y éxito comparable. Separar el efecto del rango del de las tarjetas. | Ante ahorro incierto, más reintentos o peor éxito, dejar las tarjetas apagadas y conservar la búsqueda clásica. |
| 4. Motor Rust | Sólo si gana la Fase 3 o un proyecto grande demuestra un límite del motor JS. Evaluar corpus residente, Oxc y Salsa por separado. Exigir paridad completa y mejora reproducible del recurso limitante bajo el mismo presupuesto. | Si el costo de integración o la memoria adicional superan la ventaja medida, conservar JS. La aceleración nativa sigue siendo opcional. |

Antes de la Fase 2, fijar el conjunto selectivo mediante el escaneo de referencia, por ejemplo consultas con coincidencias en como máximo el 1 % de los archivos. Separar ausencias, búsquedas comunes y patrones sin literal. El núcleo incluye planificación, acceso al índice, verificación y producción de coordenadas. El tiempo MCP incluye además admisión, enriquecimiento, composición y transporte. No intercambiar ambas métricas al evaluar las metas.
