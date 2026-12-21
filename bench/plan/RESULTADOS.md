# F0 · Referencia de NREKI 14.3.0

Medición del 21-12-2026 sobre `764c167`, Node 24.22.1, i7-13620H, Windows, corriente alterna.
El repositorio guarda los scripts y totales. El material privado, incluidas consultas, respuestas,
semillas y clave, se conserva en el directorio ignorado `.nreki/plan` del worktree principal.

## Resultados medidos por corrida

| Acción | Peticiones | Con aviso de plazo | Con isError |
|---|---:|---:|---:|
| `context` | 314 | 0 | 0 |
| `fast_grep` | 372 | 0 | 52 |
| `search` | 75 | 1 | 0 |
| `outline` | 75 | 0 | 0 |
| **Total** | **836** | **1** | **52** |

Las corridas C y D dieron **0 diferencias en los 836 resultados MCP**, incluidos los recibos. En cada una hubo 835 resultados sin aviso de tiempo y una búsqueda en TypeScript que omitió el grafo de dependencias por plazo. Esta respuesta parcial también coincidió. Hubo 2 diferencias en identificadores JSON-RPC. La comparación de C frente a la corrida original A también dio cero diferencias en el contenido de los 836 resultados.

La huella SHA-256 de las respuestas sin plazo y las claves de las parciales, según `comparar.mjs`, es `ebf0e6eff11c22b5b625d7672884d9eb4bfe6a479aebda2dde44ba2a038c127a`.

* Las 314 llamadas de contexto incluyen 59 incidencias en dos formatos, seis casos de la auditoría,
  19 de Claude y 90 de Codex, 72 consultas por símbolos, seis de Unicode, CRLF/LF, acceso denegado
  y edición, y tres sobre TypeScript. Las llamadas reales se deduplicaron por origen y argumentos
  seguros. Se extrajeron literales sin ejecutar el contenido de los registros.
* La copia de `src` tiene 153 archivos en disco y 152 indexados, con 3.756 fragmentos.
  TypeScript `fa381208` tiene 42.334 archivos verificados y 32.865 indexados.
  Para las 372 de `fast_grep` se conservaron los argumentos, las carpetas `src`, `tests` y `scripts`
  y el modo JS del banco. Las 52 respuestas de error están incluidas. Hay 32 rutas inexistentes,
  15 raíces incompatibles, dos expresiones regulares inválidas, dos rechazos de esquema y uno de acceso.
* `plazos.jsonl` conserva por separado los resultados con aviso de tiempo. Una cobertura parcial
  por límite de tokens sigue en `respuestas.jsonl`. Ambos guardan el mensaje JSON-RPC completo.
  Las sondas de reconciliación quedan fuera. El comparador comprueba las solicitudes en el orden
  congelado por grupo, las clases de respuesta y los bytes de `JSON.stringify(result)`.
  El identificador de transporte depende del número de sondas y se cuenta aparte.

### Recibos

El primer par de corridas con prefijos aleatorios dio 199 resultados
distintos. En 196 solo cambió el prefijo. En tres cambió también el encabezado al superar el
presupuesto de 400 tokens. Sustituir el identificador al final no corrige esa diferencia.
`recibos.mjs` reproduce en memoria el prefijo de cinco bytes antes de que el servidor contabilice
los tokens. Usa los 60 prefijos visibles de A y fija una vez los tres restantes. Solo se carga en
los procesos MCP de referencias. No cambia el contador, los rangos leídos, el generador aleatorio
global ni el servidor del arnés de latencia.

### Prefijo

| Componente | o200k medidos | Claude estimados (×1,64) |
|---|---:|---:|
| `tools/list` | 697 | 1143 |
| `CLAUDE.md` | 234 | 384 |
| `AGENTS.md` | 544 | 892 |
| `SKILL.md` | 780 | 1279 |

Se midió el resultado JSON compacto de `tools/list` con tres herramientas y cada archivo de
`templates/` por separado, tal como se encuentra en el checkout. Las plantillas dependen del
cliente. No se suman como si se enviaran todas juntas.

## Latencia medida

Las 30 filas se apartan de la auditoría histórica en más del 15 % en ambos percentiles.
Al volver a ejecutar el `medir.mjs` original en esta misma sesión, las 30 medianas y 29 de
los 30 p95 quedan dentro del margen frente al arnés F0. La excepción es reabrir el motor,
con 17,124 frente a 22,615 ms en el máximo de seis muestras. El eco sin NREKI también pasó
de 0,369 a 0,158 ms en el original. La diferencia histórica se reproduce sin modificar el arnés
ni el código de producto. No hay datos para atribuirla a una condición concreta de la máquina.

Milisegundos, rango más próximo. Auditoría del 21-12-2026 frente a F0. Las etapas anidadas se solapan.
En frío se consultan tres términos. El perfil intercala cuatro variantes y muestra el control.
Los porcentajes en negrita superan ±15 % en valor absoluto.

| Etapa | n | p50 auditoría | p50 F0 | Δ p50 | p95 auditoría | p95 F0 | Δ p95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Reabrir motor | 6 | 28.68 | 14.294 | **-50.2 %** | 39.477 | 17.124 | **-56.6 %** |
| Reconciliar | 6 | 165.074 | 72.841 | **-55.9 %** | 175.422 | 89.488 | **-49.0 %** |
| Preparación léxica | 6 | 1178.826 | 729.117 | **-38.1 %** | 1331.06 | 756.361 | **-43.2 %** |
| Primera tras reconciliar | 6 | 1390.439 | 767.55 | **-44.8 %** | 1441.168 | 893.473 | **-38.0 %** |
| Total motor en frío | 6 | 1579.883 | 853.699 | **-46.0 %** | 1638.694 | 990.306 | **-39.6 %** |
| Arranque MCP | 6 | 642.599 | 410.208 | **-36.2 %** | 679.149 | 434.1 | **-36.1 %** |
| Primera tras conectar | 6 | 1858.851 | 1114.439 | **-40.0 %** | 1997.2 | 1132.589 | **-43.3 %** |
| Total MCP en frío | 6 | 2506.124 | 1533.159 | **-38.8 %** | 2639.924 | 1541.435 | **-41.6 %** |
| Motor · 1 término | 30 | 38.934 | 19.226 | **-50.6 %** | 49.638 | 21.215 | **-57.3 %** |
| Perfil LF, control · 1 término | 20 | 38.928 | 19.208 | **-50.7 %** | 59.119 | 21.076 | **-64.3 %** |
| MCP · 1 término | 30 | 41.283 | 20.678 | **-49.9 %** | 57.401 | 21.566 | **-62.4 %** |
| Motor · 3 términos | 30 | 64.654 | 37.605 | **-41.8 %** | 75.356 | 41.327 | **-45.2 %** |
| Perfil LF, control · 3 términos | 20 | 64.653 | 38.063 | **-41.1 %** | 73.245 | 39.393 | **-46.2 %** |
| MCP · 3 términos | 30 | 66.766 | 38.934 | **-41.7 %** | 99.839 | 40.781 | **-59.2 %** |
| Motor · 6 términos | 30 | 98.024 | 56.735 | **-42.1 %** | 128.416 | 61.05 | **-52.5 %** |
| Perfil LF, control · 6 términos | 20 | 93.75 | 57.647 | **-38.5 %** | 106.854 | 60.498 | **-43.4 %** |
| MCP · 6 términos | 30 | 97.478 | 58.393 | **-40.1 %** | 113.435 | 60.967 | **-46.3 %** |
| Motor · comunes | 30 | 51.49 | 29.68 | **-42.4 %** | 63.203 | 34.861 | **-44.8 %** |
| Perfil LF, control · comunes | 20 | 48.488 | 29.933 | **-38.3 %** | 61.318 | 31.983 | **-47.8 %** |
| MCP · comunes | 30 | 51.849 | 31.182 | **-39.9 %** | 70.313 | 32.226 | **-54.2 %** |
| Motor · símbolo | 30 | 62.154 | 30.611 | **-50.8 %** | 83.625 | 37.603 | **-55.0 %** |
| Perfil LF, control · símbolo | 20 | 56.214 | 29.083 | **-48.3 %** | 74.862 | 30.819 | **-58.8 %** |
| MCP · símbolo | 30 | 61.953 | 31.187 | **-49.7 %** | 81.645 | 37.547 | **-54.0 %** |
| Motor · frase | 30 | 56.283 | 26.589 | **-52.8 %** | 66.622 | 29.715 | **-55.4 %** |
| Perfil LF, control · frase | 20 | 49.131 | 25.565 | **-48.0 %** | 61.67 | 27.227 | **-55.9 %** |
| MCP · frase | 30 | 51.639 | 26.704 | **-48.3 %** | 67.714 | 29.497 | **-56.4 %** |
| SQL exacto · 6 términos | 30 | 58.544 | 35.934 | **-38.6 %** | 73.245 | 37.133 | **-49.3 %** |
| Tokens de archivos · 6 términos | 20 | 18.373 | 11.404 | **-37.9 %** | 23.638 | 11.838 | **-49.9 %** |
| Lectura · 6 términos | 20 | 2.589 | 0.433 | **-83.3 %** | 4.912 | 0.536 | **-89.1 %** |
| Transporte sintético | 200 | 0.369 | 0.154 | **-58.3 %** | 0.563 | 0.23 | **-59.1 %** |

De las 30 filas superan el margen 30 en p50 y 30 en p95.
El perfil intercalado difiere del control inicial en 0 de 480 muestras.

## Repetición local

Desde el worktree de F0 compilado, con el portátil enchufado y sin otra suite o banco activo.
La clave, las consultas y las semillas de esta máquina son necesarias para reproducir la misma
referencia. En PowerShell, usar nombres nuevos para las dos salidas.

```powershell
$principal = Split-Path -Parent (git rev-parse --path-format=absolute --git-common-dir)
$env:F0_DIR = Join-Path $principal '.nreki\plan'
$env:NREKI_TRUST_DIR = Join-Path $env:F0_DIR 'trust'
$env:NREKI_SEMANTIC = 'off'
Remove-Item Env:NREKI_VOYAGE_API_KEY,Env:VOYAGE_API_KEY -ErrorAction SilentlyContinue
Get-ChildItem Env:NREKI_EXP_* | Remove-Item
$lock = Join-Path $env:F0_DIR 'MIDIENDO.lock'
$anterior = Join-Path $principal '.nreki\fgv2\MIDIENDO.lock'
function Invoke-F0Node {
    if ((Get-CimInstance Win32_Battery).BatteryStatus -ne 2 -or (Test-Path $anterior)) { throw 'Revisar corriente y cerrojo' }
    Get-Date -Format o
    node @args
    if ($LASTEXITCODE) { throw "Falló $args" }
}
$id = Get-Date -Format 'yyyyMMdd-HHmmss'
$marca = "Revision F0 $(Get-Date -Format o)"
New-Item -ItemType File -Path $lock -Value $marca -ErrorAction Stop | Out-Null
try {
    Invoke-F0Node node_modules/typescript/bin/tsc
    Invoke-F0Node bench/plan/verificar.mjs
    Invoke-F0Node bench/plan/referencias.mjs "$id-1"
    Invoke-F0Node bench/plan/referencias.mjs "$id-2"
    Invoke-F0Node bench/plan/comparar.mjs "$id-1" "$id-2"
    Invoke-F0Node bench/plan/comparar.mjs c "$id-1"
    Invoke-F0Node bench/plan/latencia.mjs 30 6
    Invoke-F0Node bench/plan/latencia.mjs 20 0 perfil lf
    Invoke-F0Node bench/plan/latencia.mjs 200 0 transporte
    Invoke-F0Node bench/plan/latencia.mjs tabla
} finally {
    if ((Get-Content $lock -Raw) -eq $marca) { Remove-Item -LiteralPath $lock }
}
```

La tabla se regenera en `latencia/tabla.md` y el contraste local en `latencia/control.md`
si existe `control/`. Los tres modos de latencia actualizan sus JSON de trabajo.
Los resultados originales se conservan en `congelado/`.

Para crear una referencia nueva con otros datos locales, se necesitan la auditoría y el banco
`fgv2` contiguos a `plan/`, los 59 árboles ya descargados y las sesiones. Con el mismo entorno y
cerrojo, ejecutar una vez desde el worktree compilado y con un directorio de datos vacío.

```powershell
Invoke-F0Node bench/plan/consultas.mjs $raizDeLosBancos --59
Invoke-F0Node bench/plan/corpus.mjs
Invoke-F0Node bench/plan/semillas.mjs
Invoke-F0Node bench/plan/referencias.mjs a --libres
Invoke-F0Node bench/plan/recibos.mjs a
```

Después ejecutar las dos vueltas con prefijos fijos y la comparación. Las sesiones cambian con
el tiempo, por lo que regenerar las consultas crea una muestra diferente.
