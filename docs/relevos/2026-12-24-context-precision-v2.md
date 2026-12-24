# Relevo · Contexto con términos, segunda variante

24 de diciembre de 2026, Lima. Rama `exp/context-precision-v2` en `D:\Nreki-context-precision-v2`, desde la corrección de secretos `babf591`. Código medido en `ce6b4cb`. La bandera `NREKI_EXP_CONTEXT_PRECISION=1` permanece apagada. No se fusionó ni publicó. No se accedió a la reserva.

## Decisión y datos

Se revisó la segunda propuesta del adjunto y se probó sobre el manejador completo. Se añadieron términos locales y por ruta, relaciones directas en RAM para Go y C y reparto del presupuesto entre dos archivos. Ver [el protocolo previo](../../bench/context-precision/PROTOCOL.md). Se cumple la parte de calidad agregada. Se incumple la igualdad byte a byte entre base y rama apagada. La recomendación es mantenerla en revisión.

| Medida | Base local | V2 |
|---|---:|---:|
| Piloto, primer archivo con código | 4/8 | 6/8 |
| Piloto, algún archivo con código | 4/8 | 8/8 |
| Piloto, tokens completos | 2.995 | 3.180 |
| Primer archivo, otras 92 | 31 | 32 |
| Entre los tres primeros, otras 92 | 35 | 44 |
| Primer archivo en español | 15/40 | 17/40 |
| Alguno mencionado, otras 92 | 59 | 76 |
| Todos mencionados, otras 92 | 25 | 38 |
| Tokens de las otras 92 | 37.136 | 36.073 |

La puntuación por archivo no certifica que las líneas sean suficientes. En las 92 hay 11 ganancias de código y dos pérdidas. Una ganancia solo muestra comentarios de Python. En inglés se pierde un primer puesto neto. El cálculo de relaciones premia en dos consultas del piloto y en ninguna de las 92, sin avisos de grafo. Los dos controles comparten el código mostrado en 100/100 pero solo 93 respuestas coinciden completas por avisos de tiempo y alcance. Las 300 capturas se contaron de dos formas.

Al usar un nuevo directorio de confianza para el piloto, el motor apartó y reconstruyó ocho índices antes de las consultas. Se repusieron los ocho originales verificados y se aislaron los reconstruidos. Para las 92 se usaron copias privadas y su directorio de confianza original. No se repitieron consultas para mejorar las cifras. El informe local está en `D:\Nreki\.nreki\revision-claude\auditoria-context-precision-v2-astra.md`.

## Cómo verificar

```powershell
git diff --check babf591..HEAD
git diff --exit-code ce6b4cb HEAD -- src tests
node bench/context-precision/report.mjs pilot
node bench/context-precision/report.mjs main
node bench/context-precision/check-captures.mjs
node bench/context-precision/diagnose.mjs main
node bench/context-precision/coverage.mjs
```

Las capturas privadas ya están en el laboratorio `D:\Nreki\.nreki\plan\context-precision-v2`. El cálculo de la diferencia con la primera variante también requiere el laboratorio anterior `context-precision`. No regenerar una captura sobre la ya medida.

Pasaron las dos compilaciones TypeScript, las 23 pruebas específicas y la suite completa en ambos modos. Con Rust pasaron 3.111 pruebas, se omitieron 8 y no hubo fallos. Sin Rust pasaron 3.105, se omitieron 14 y no hubo fallos. La suite se ejecutó mediante `node node_modules/vitest/vitest.mjs run --no-color --reporter=default` con `rust-napi` y con `NREKI_NATIVE=0` para `js-fallback`.

Pendiente para revisión independiente. Examinar las dos pérdidas y la utilidad de los recortes, sobre todo en DNS. El examen futuro debería comprobar líneas útiles y turnos sobre tareas nuevas. La corrección `fix/context-secret-crlf` se puede revisar de forma independiente.
