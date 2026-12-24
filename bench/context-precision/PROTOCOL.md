# Segunda prueba de contexto con términos

24 de diciembre de 2026, Lima. Antes de puntuar la variante. Se parte de `babf591`, que incluye la corrección de secretos para los archivos CRLF. Se conserva la opción experimental `NREKI_EXP_CONTEXT_PRECISION=1` de la rama anterior. No se habilita de forma predeterminada. `master`, la reserva y el arranque de Turno-0 quedan fuera.

## Pregunta y alcance

¿Se puede recuperar código de varios archivos sin desplazar al objetivo que ya salía primero? El adjunto propone reunir evidencia local, seguir relaciones directas en memoria y repartir el presupuesto entre los dos mejores archivos. Dice haber medido 8/8 con 1.830 tokens, 7/8 en primer lugar y 38/92 con código, sin dar un programa ejecutable ni incluir la búsqueda en textos en todo el ensayo. Aquí se conserva esa búsqueda, la protección de secretos, los avisos, la lista y la pista de edición. Se compara el cuerpo completo.

Los ocho ejemplos del piloto y las otras 92 consultas (40 en español y 52 en inglés) son de calibración. La propuesta se diseñó conociendo los errores en ambos grupos. No hay validación independiente. Se usan los mismos términos, objetivos y huellas de la primera vuelta. Reutilizamos sus cachés locales y copias sin abrir la reserva. Las entradas del motor se separan de las respuestas de referencia.

## Método y decisión

- A es el manejador de la base local `babf591`, B la rama encendida y C la rama apagada. Motor compartido por proyecto, sesiones nuevas, prefijo fijo y orden rotado ABC, BCA, CAB. Una consulta de calentamiento ajena por brazo. No se fuerza el grafo ni se desactivan los límites de tiempo.
- Un único pase de cada grupo con el mismo producto congelado. Sin ajustes tras ver resultados. Se conserva el evaluador anterior de archivos distintos en bloques de código, menciones y tokens o200k_base. Separar los cambios por idioma y los totales de ganancias y pérdidas. Comparar los controles byte a byte antes de diagnosticar los avisos de tiempo.
- Se conserva el criterio anterior. En las 92, primer archivo y tres primeros al menos como en A, con una mejora estricta en alguna de las dos, sin perder cobertura de todas las rutas ni el primer puesto en español y con equivalencia de controles. Se exige también que el nuevo cálculo de relaciones no solicite el grafo global. Las cifras del adjunto se comprueban por separado. Ningún resultado autoriza fusionar o publicar.
- Comprobar líneas citadas y casos de seguridad, importadores fuera del corte, puentes de llamadas, pruebas pedidas, coincidencias de ruta, símbolos largos y reparto del presupuesto con datos sintéticos. TypeScript y suite con y sin Rust.
- Laboratorio local `D:\Nreki\.nreki\plan\context-precision-v2`. Medición en serie, con corriente, candado, afinidad 0xFFF, prioridad alta, sin semántica ni credenciales remotas y con vigilante de gramáticas. Tiempos del manejador en caliente, separados del coste de reconciliación. No se infiere el coste de una sesión de agente ni la validez de un parche a partir de archivos acertados.

## Decisiones de implementación

Incidencia de preparación registrada después del piloto y antes de las 92. El nuevo directorio de confianza provocó que el motor apartara y reconstruyera las ocho cachés exclusivas del piloto antes de responder. Se conservaron las nuevas cachés y se restauraron las ocho originales desde cuarentena verificando sus huellas. No se repitió el piloto. Para las otras 92 se usan copias privadas de las bases con su directorio de confianza original. La ruta dentro de los datos firmados de entrada no cambia. Solo cambia la apertura de la copia, sin modificar producto, objetivos ni puntuación.

El banco interpone en memoria un reloj alrededor de las dos funciones de relaciones. Conserva los milisegundos, el número de candidatos y el número de pasajes premiados. No toca archivos compilados, puntuaciones ni textos. El desglose es orientativo, pues incluye el coste de las llamadas al reloj. La instrumentación comprueba la ausencia de estas funciones en A y C.

La propuesta deja pesos sin definir. Se usa la evidencia exacta normalizada por los tres pesos mayores admitidos de cada colección y los factores de ruta de la base. Cada término cuenta una sola vez en el nivel más cercano. Se limita la lectura de relaciones a candidatos autorizados del índice de memoria, sin ampliar el conjunto de archivos. Importadores y puentes se calculan sobre las puntuaciones anteriores a cualquier premio, sin propagación. Se conserva el límite y la comprobación del documento real antes de mostrarlo. Las pruebas de producción no incorporan nombres, rutas ni identificadores de tareas del banco.
