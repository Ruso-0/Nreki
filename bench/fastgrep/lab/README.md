# Cuánto puede acelerar NREKI su búsqueda de texto

**En esta prueba, la regex más selectiva pasó de 233,6 a 4,7 ms por MCP usando solo JavaScript.** La combinación fue una instantánea en memoria, tres trigramas poco frecuentes para descartar archivos y un worker reutilizable. Con el módulo Rust instalado, la versión experimental dio 4,8 ms. Para esta consulta la diferencia entre ambas rutas es demasiado pequeña para declarar un ganador.

Las cifras de microsegundos corresponden al núcleo de búsqueda. El servidor todavía prepara las líneas, busca los símbolos, cuenta tokens y envía la respuesta. La primera optimización que llevaría al producto es un worker reutilizable, junto con pruebas de paridad. Después ofrecería la búsqueda sobre una versión explícita del índice.

## Qué ve el agente

Medianas de 21 invocaciones locales por stdio en caliente. En estas cuatro consultas la respuesta de texto fue idéntica en cada comparación. Los valores están en milisegundos. Las columnas experimentales comparan el mismo corpus inmóvil. La regex actual comprueba el disco en cada consulta. La experimental acepta los datos de una instantánea.

| Consulta | JS actual | JS con filtro y worker nuevo | JS con filtro y worker reutilizado | Nativo actual | Nativo con filtro |
|---|---:|---:|---:|---:|---:|
| Literal `fastGrepRegexOnFiles` | 8,42 | 3,81 | 3,67 | 7,75 | 3,84 |
| Regex `fastGrepRegexOnFiles\s*\(` | 233,59 | 52,91 | 4,73 | 165,00 | 4,77 |
| Literal `handleFastGrep` | 16,74 | 12,55 | 12,47 | 16,72 | 12,55 |
| Regex `handleFastGrep\s*\(` | 232,64 | 63,85 | 13,24 | 174,02 | 13,38 |

El filtro de JavaScript dejó pasar 1 y 24 archivos, respectivamente. Con el worker reutilizado, el p95 de ambas regex fue 6,78 y 14,69 ms. La regex de `handleFastGrep` produjo 6.930 caracteres. Solo la llamada a `estimateTokens` dentro de `handleFastGrep` consumió una mediana de 2,85 ms en esa variante. La salida literal de 9.388 caracteres dedicó otros 3,73 ms a ese contador en su propia consulta. Conviene sacar la contabilidad que solo sirve para telemetría de la parte que bloquea la respuesta, manteniendo intactos los límites que sí dependen del conteo.

El ensayo directo de `handleFastGrep`, fuera de MCP, permite separar los costes. En la regex de `handleFastGrep` con addon, el flujo actual tardó 175,5 ms, la variante que sirvió textos desde RAM tardó 43,5 ms y al reutilizar también el orden y filtrar por trigramas tardó 7,5 ms. Con JavaScript y un worker nuevo en cada consulta, las tres medidas fueron 237,9, 101,4 y 58,3 ms.

### Repetición completa

Volví a ejecutar el laboratorio con `node medir.mjs` en una carpeta temporal recién creada. La tabla anterior corresponde a la primera tanda. La segunda dio los siguientes resultados por MCP sin el addon. La comparación es entre medianas dentro de cada tanda, sin atribuir las diferencias entre tandas a una causa específica.

| Consulta | JS actual | Instantánea con filtro | Misma instantánea y worker reutilizado |
|---|---:|---:|---:|
| Literal `fastGrepRegexOnFiles` | 4,53 ms | 1,92 ms | 1,86 ms |
| Regex `fastGrepRegexOnFiles\s*\(` | 172,66 ms | 29,06 ms | 2,49 ms |
| Literal `handleFastGrep` | 9,36 ms | 6,68 ms | 6,87 ms |
| Regex `handleFastGrep\s*\(` | 170,81 ms | 34,37 ms | 7,54 ms |

Las cuatro respuestas volvieron a coincidir. El directorio `resultados/repeticion` contiene los tiempos de la segunda tanda. En esta máquina y con estos dos patrones, el ahorro relativo en la llamada completa fue de 49 a 69 veces para la regex más selectiva y de 18 a 23 veces para la otra. La optimización de las búsquedas literales fue más modesta, de 1,3 a 2,4 veces. En la variante con addon, las regex filtradas de la segunda tanda tardaron 2,41 y 6,69 ms.

## Qué puede hacer el núcleo Rust

La segunda prueba usa Rust en modo release sobre los mismos 6.384.500 bytes. Se ejecuta aparte del servidor. El índice registra por archivo los grupos consecutivos de tres bytes con las mayúsculas ASCII normalizadas. También guarda posiciones para los grupos que aparecen como máximo 512 veces. Ese umbral sirve para el experimento y debe ajustarse al presupuesto de RAM.

Cada consulta literal busca el grupo más raro. Si tiene posiciones, usa cada una para deducir el inicio posible del texto y comprueba el literal completo. Si solo hay mapas de bits, intersecta los tres más selectivos y comprueba los archivos con `memchr::memmem`. El resultado incluye archivo, posición en bytes y número de línea. La prueba confirmó los mismos resultados que un barrido completo para los ocho literales del laboratorio.

| Literal | Apariciones | Barrido en RAM | Filtro por archivo | Con posiciones si están disponibles |
|---|---:|---:|---:|---:|
| `fastGrepRegexOnFiles` | 2 | 517 µs | 7,60 µs | 0,54 µs |
| `handleFastGrep` | 78 | 519 µs | 64,30 µs | 7,22 µs |
| `readAdmittedSource` | 12 | 507 µs | 28,40 µs | 1,39 µs |
| `NrekiEngine` | 433 | 601 µs | 207,60 µs | 20,45 µs |
| `return` | 7.320 | 1.186 µs | 1.140 µs | 1.154 µs |

Para una regex que opera línea por línea y exige un texto específico, se comprueba la línea física completa una sola vez. Se respetan los anclajes de línea y se reconstruyen los desplazamientos UTF-16 desde el comienzo de la línea. Se cotejaron todos los intervalos con `scan_text` del proyecto usando cinco patrones de llamada. La parte fija de los patrones se indicó manualmente. Queda por implementar y validar su extracción automática.

| Regex | Barrido paralelo | Archivos candidatos completos | Líneas candidatas con posiciones disponibles | Incluida la compilación |
|---|---:|---:|---:|---:|
| `fastGrepRegexOnFiles\s*\(` | 7.066 µs | 222 µs | 2,4 µs | 118 µs |
| `handleFastGrep\s*\(` | 7.317 µs | 2.006 µs | 49,1 µs | 159 µs |
| `readAdmittedSource\s*\(` | 7.550 µs | 962 µs | 8,4 µs | 124 µs |
| `NrekiEngine\s*\(` | 9.379 µs | 6.529 µs | 202 µs | 321 µs |

La regex `^.{140,}$` carece de literal obligatorio y tardó 4,93 ms con el escáner paralelo. En `return`, 472 archivos de 534 sobrevivieron al filtro. Los resultados no permiten estimar qué fracción de las consultas reales será selectiva.

**Coste del índice.** Construir los mapas y las tablas de líneas tomó 245 ms. Las posiciones y la tabla adicional de UTF-16 tardaron otros 343 ms. Las cargas útiles de las cuatro estructuras sumaron 14,9 MB, más el propio corpus, tablas hash, objetos y asignaciones. Con el umbral en 128, las posiciones ocuparon 4,58 MB en vez de 10,43 MB y `handleFastGrep` volvió a unos 66 µs. Para producción usaría listas comprimidas y un tope de memoria, con barrido para archivos que aún no se han indexado. No hay que adoptar Roaring antes de medirlo contra mapas densos y listas en el corpus objetivo.

## Orden de implementación

1. **Reducir costes conservando la lectura actual.** En `src/utils/regex-worker.ts`, reutilizar un worker aislado con una solicitud activa por worker. Reciclarlo tras error o timeout y limitar la cola. En `src/engine.ts`, aprovechar `slotsByFile` y `literalFiles`. En `src/handlers/navigate.ts`, recorrer los matches con un cursor en vez de repetir `find` desde cero. Para conteos, evitar construir fragmentos que se descartan.
2. **Hacer explícita la frescura.** Mantener la comprobación de disco para búsquedas estrictas. Ofrecer una vista de la versión indexada que identifique cobertura y cambios pendientes. Las pruebas de `tests/fastgrep-coverage.test.ts`, líneas 199–224 y 386–393, establecen expectativas distintas para regex y literal. Una lectura desde caché puede ocultar un borrado o una coincidencia nueva. Incluir archivos nuevos, pendientes y no indexados en la ruta de comprobación. Invalidar por archivo y por cambio de política. Las rutas y los enlaces conservan las reglas de `src/utils/safe-read.ts`.
3. **Filtrar con garantías.** Indexar texto físico completo y mantener el orden de producción, pruebas y otros textos. Una alternativa como `foo|\d+` no obliga a encontrar `foo`. Ante dudas, conservar todos los candidatos. Con patrones multilínea, aplicar la verificación al archivo completo. Validar Unicode, CRLF, patrones de longitud cero, grupos, orden, límites y archivos modificados durante la consulta. El escáner JS sigue siendo necesario para patrones incompatibles.
4. **Introducir Rust donde sea rentable.** Si los perfiles lo justifican, asignar un identificador estable al archivo y transferir su texto al cambiar de versión. Que la consulta transporte patrón, filtros y límites y devuelva posiciones o agregados. Usar offsets UTF-16 al volver a Node. El empaquetado actual incluye fuentes del crate. Distribuir el addon requiere además que el cargador reconozca paquetes opcionales de la versión y ABI correctas.
5. **Añadir contexto bajo demanda.** Cuando el símbolo sea inequívoco, ofrecer firma, definición, escrituras y llamadas verificadas. Reutilizar `context-pack` y conservar las referencias tentativas como pistas. En Nova, el corte por exportaciones funciona para quien depende de esas exportaciones. Una modificación de `foo()` a `bar()` puede conservar la firma y cambiar el grafo de llamadas. Actualizar esas relaciones por separado. Salsa puede aportar valor al resolver dependencias semánticas entre módulos.

Para el ahorro de contexto, probaría un resumen optativo de pruebas con `filterTerminalOutput` antes de devolver el log al agente, preservando errores y código de salida. Mediría tokens de la tarea completa, reintentos y diagnósticos perdidos. Los porcentajes del texto adjunto no fueron verificados aquí.

## Límites y reproducción

- Windows, Intel Core i7-13620H, Node 24.22.1. Copia local de `src`, `tests` y `scripts` del árbol de trabajo de NREKI 14.2.1, revisión base `abf346b`, con cambios locales. Se admitieron 515 archivos indexados y 19 de texto. No se usaron transcripciones personales ni servicios vectoriales para medir.
- El laboratorio instrumenta `dist` en memoria mediante `registerHooks`. Se limita a consultas seleccionadas, secuenciales, con corpus estable. El código de instrumentación depende del contenido de esa versión compilada y no debe incorporarse al servidor. El filtro de JS usa trigramas exactos. El experimento Rust usa trigramas con normalización ASCII y se midió por separado. Las consultas de prueba conocen el literal obligatorio. No hay una caché de respuestas.
- Las pruebas MCP miden ida y vuelta del cliente SDK local. Excluyen arranque, calentamiento y tiempo del modelo. Las pruebas de Rust excluyen N-API, búsqueda de símbolos, formateo y transporte. Los números son medianas locales, sin garantía para otros repositorios. Todavía hacen falta pruebas con cambios en curso, consultas distintas, concurrencia y repositorios mayores.
- En la carpeta extraída del ZIP, con `D:\Nreki` compilado, sus dependencias instaladas, Rust y las dependencias de Cargo en caché, ejecutar `node medir.mjs D:\Nreki`. El addon local es necesario para reproducir la columna nativa. El programa crea una carpeta temporal aparte, muestra su ruta y deja allí una copia de los directorios de entrada, el índice y los resultados. La versión exacta de `scan.rs` se toma del checkout local.
- `resultados/mcp-results.txt` y `mcp-js-results.txt` contienen las llamadas completas. `results-1.txt` y `results-0.txt` miden el manejador. `rust-512.txt` mide el núcleo con el umbral de 512 y `rust-final.txt` con 128. La ejecución predeterminada reproduce el caso de 512. El ZIP contiene los scripts y mediciones, sin textos del corpus, bases de datos ni ejecutables.

