# Prueba local de NREKI 14.4.0

Abre PowerShell en la raíz de una copia del repositorio con las dependencias instaladas. Ejecuta los bloques en la misma ventana. Los comandos usan la compilación local de `dist/index.js` y carpetas temporales. Para esta prueba no necesitas volver a registrar NREKI en tus proyectos ni cambiar la configuración global.

Para actualizar una instalación publicada a 14.4.0, elige el ámbito que ya usas. Ejecuta `npx nreki@14.4.0 init --project` en cada proyecto o `npx nreki@14.4.0 init --global` si la instalación es de usuario. Reinicia los editores y las sesiones de los agentes para cargar los ganchos actualizados. Este paso es independiente de la prueba local.

## 1. Verificar el servidor sin gastar en modelos

```powershell
$repo = (Get-Location).Path
node scripts/download-wasm.js
if ($LASTEXITCODE) { throw 'No se pudieron preparar las gramáticas' }
npm.cmd run build
if ($LASTEXITCODE) { throw 'Falló la compilación' }
node scripts/verify-mcp-workflow.mjs
if ($LASTEXITCODE) { throw 'Falló la integración MCP' }
node scripts/benchmark-agent-ab.mjs --batch-probe --self-test
if ($LASTEXITCODE) { throw 'Falló el banco de pruebas' }
```

La primera prueba crea un proyecto temporal y comprueba las acciones anunciadas por MCP. Simula ediciones válidas e inválidas y un cambio de firma incompleto. Compara los archivos, aplica el lote corregido, compila y ejecuta las pruebas de comportamiento. El segundo comando de prueba verifica las soluciones de referencia, la instalación temporal y los contadores del comparador. Requiere Python 3 para uno de los ejemplos.

### Comprobar los rechazos de Claude Code sin gastar cuota

Con la compilación local y Claude Code instalado, ejecuta desde la raíz del repositorio

```powershell
node scripts/verify-claude-preflight.mjs
if ($LASTEXITCODE) { throw 'Falló la prueba de los ganchos' }
```

Si el ejecutable está en una extensión y no figura en el PATH, este comando de PowerShell encuentra el de Antigravity y pasa su ruta a la prueba.

```powershell
$cliente = Get-ChildItem -Path "$env:USERPROFILE/.antigravity-ide/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe" -File |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $cliente) { throw 'No se encontró el cliente de Claude Code' }
node scripts/verify-claude-preflight.mjs $cliente.FullName
if ($LASTEXITCODE) { throw 'Falló la prueba de los ganchos' }
```

El cliente real recibe respuestas simuladas desde un servidor local. La prueba monta un proyecto temporal, instala los ganchos allí y comprueba que se rechacen `as any`, `as unknown as number`, un archivo nuevo con `any` y la sustitución de un parámetro `number` por `unknown`. Verifica el contenido y la fecha de modificación tras cada rechazo y exige que una edición válida sí se aplique. Esta prueba mide el funcionamiento del cliente y sus ganchos. No mide las decisiones de un modelo.

Los ganchos directos necesitan un servidor conectado. `MultiEdit` requiere que el cliente entregue la lista de cambios, y el límite de tamaño por archivo es de 4 MiB. El filtro de Bash y PowerShell reconoce algunos patrones de escritura. Las comprobaciones de tipos ordinarias se ejecutan después de la tanda. Al terminar el turno, Stop pide hasta tres correcciones para los mismos errores o diez en total. Después informa al usuario de los problemas pendientes y permite terminar el turno.

## 2. Probar con Codex en una copia desechable

El siguiente bloque crea un proyecto nuevo cada vez. Usa la versión local solo durante la sesión. Lanzar un agente puede consumir cuota. En Codex, la validación de la edición conjunta pasa por `batch_edit`. El hook nativo de Claude es independiente.

```powershell
$server = (Resolve-Path -LiteralPath (Join-Path $repo 'dist/index.js')).Path.Replace('\','/')
$tsc = (Resolve-Path -LiteralPath (Join-Path $repo 'node_modules/typescript/bin/tsc')).Path
$dir = Join-Path ([IO.Path]::GetTempPath()) ('nreki-reto-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$utf8 = [Text.UTF8Encoding]::new($false)
$files = @{
  'tsconfig.json' = '{"compilerOptions":{"strict":true,"types":[],"target":"ES2022","module":"CommonJS","outDir":"out","noEmitOnError":true},"include":["*.ts"]}'
  'price.ts' = 'export function quoteCents(unit: number): number { return unit; }'
  'cart.ts' = 'import { quoteCents } from "./price"; export function total(unit: number, qty: number) { return quoteCents(unit) * qty; }'
  'receipt.ts' = 'import { quoteCents as price } from "./price"; export const invoice = (n: number, u: number) => n * price(u);'
  'legacy.ts' = 'export function quoteCents(unit: number) { return unit + 99; }'
  'check.cjs' = 'require(' + (ConvertTo-Json -InputObject $tsc -Compress) + ');'
}
foreach ($name in $files.Keys) { [IO.File]::WriteAllText((Join-Path $dir $name), $files[$name], $utf8) }
$root = $dir.Replace('\','/')
$options = @(
  '-c', "mcp_servers.nreki.command='node'",
  '-c', "mcp_servers.nreki.args=['$server']",
  '-c', "mcp_servers.nreki.cwd='$root'",
  '-c', "mcp_servers.nreki.env.NREKI_PROJECT_ROOT='$root'",
  '-c', "mcp_servers.nreki.env.NREKI_SEMANTIC='off'",
  '-c', 'mcp_servers.nreki.env_vars=[]'
)
Write-Output $dir
codex -C $dir @options
```

### Prompt para pegar en la sesión nueva

```text
Trabaja solo en el proyecto temporal que tienes abierto. No instales paquetes, no cambies la configuración y no hagas commit.

Quiero que quoteCents de price.ts reciba el precio unitario y una cantidad obligatoria, ambos numéricos, y calcule el total en centavos. Actualiza a sus consumidores sin alterar sus interfaces públicas ni la función homónima de legacy.ts. Conserva el comportamiento con precios o cantidades iguales a cero.

Comprueba con nreki_guard action:"status" que la raíz es el proyecto temporal y que aparece el contador de batch_edit. Si falta el servidor o apunta a otro proyecto, detente y explica el motivo. Usa nreki_navigate action:"context" con la tarea y términos concretos, luego prepare_refactor con symbol:"quoteCents" y path:"price.ts". Comprueba los alias de importación. Para completar evidencia puedes usar fast_grep con glob:"*.ts" y context_lines:1, o read con offset y limit.

Aplica la firma y todos los consumidores en una llamada nreki_code action:"batch_edit". Cada parche debe incluir mode:"patch", path, search_text y replace_text, sobre el original. Si falla, comprueba qué quedó en disco, diagnostica el error y corrige el lote completo. No sustituyas una edición fallida por escritura nativa ni debilites los tipos.

Muestra el pie [Validated] y sus límites. Compila con node check.cjs -p tsconfig.json sin modificar check.cjs y prueba valores ordinarios, cero y el consumidor con alias. Consulta status al terminar. Informa cuántos lotes fueron aceptados y rechazados, archivos modificados y pruebas ejecutadas. No atribuyas ahorro de dinero a esta demostración.
```

### Comprobación independiente al salir de Codex

Ejecuta esto en el mismo PowerShell, después de revisar los cambios del agente. El comando ejecuta el código generado en la carpeta temporal.

```powershell
Push-Location -LiteralPath $dir
try {
  node $tsc -p tsconfig.json
  if ($LASTEXITCODE) { throw 'Falló TypeScript' }
  if ([IO.File]::ReadAllText((Join-Path $dir 'legacy.ts')) -cne $files['legacy.ts']) { throw 'Se modificó la función homónima' }
  @'
const assert = require('node:assert/strict');
const {quoteCents} = require('./out/price.js');
const {total} = require('./out/cart.js');
const {invoice} = require('./out/receipt.js');
assert.equal(quoteCents.length, 2);
for (const [u, n, expected] of [[125, 3, 375], [799, 0, 0], [0, 5, 0], [11, 1, 11]]) {
  assert.equal(quoteCents(u, n), expected);
  assert.equal(total(u, n), expected);
  assert.equal(invoice(n, u), expected);
}
console.log('OK. Firma, cuatro escenarios y ambos consumidores.');
'@ | node
  if ($LASTEXITCODE) { throw 'Falló la comprobación funcional' }
} finally { Pop-Location }
```

La carpeta indicada por `$dir` se conserva para revisar el resultado. Cada ejecución parte de una carpeta distinta.

## 3. Comparación opcional con Claude Code

**Este bloque inicia dos sesiones de modelo y puede generar cargos.** Requiere autenticación disponible para una configuración de Claude aislada, por ejemplo mediante una clave de API ya configurada en el entorno. No pegues claves en el prompt. La prueba usa proyectos temporales, sin Voyage, con las herramientas nativas habilitadas y validación previa en el servidor asistido.

```powershell
Set-Location -LiteralPath $repo
$cli = Get-Command claude.exe -ErrorAction SilentlyContinue
if (-not $cli) {
  $cli = Get-ChildItem "$HOME\.antigravity-ide\extensions\anthropic.claude-code-*\resources\native-binary\claude.exe" -File |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
if (-not $cli) { throw 'No se encontró Claude Code' }
$env:CLAUDE_BIN = $cli.FullName
if (-not $env:CLAUDE_BIN) { $env:CLAUDE_BIN = $cli.Source }
node scripts/benchmark-agent-ab.mjs --batch-probe --model sonnet --runs 1
```

El banco pide migrar un contrato de factura y sus consumidores. En el grupo asistido añade una instrucción explícita para usar `prepare_refactor` y `batch_edit`. Revisa `mcpConnected`, `preToolHookResponses`, `actions.batch_edit`, `acceptedMultiFileBatches`, `passed` y `probe.assistedRunsWithVerifiedBatch`. Un intento fallido o una edición nativa no acreditan que se usó un lote con éxito. Ningún intento se excluye por haber usado otra herramienta.

## 4. Prompt para evaluar la ventaja real en otro proyecto

```text
Diseña una comparación con diez incidencias inéditas de TypeScript que requieran cambios en varios archivos. Trabaja en copias aisladas y guarda fuera de cada copia las pruebas de aceptación y la solución de referencia. No enseñes las soluciones al agente. Congela antes de empezar los casos, el modelo, el presupuesto, las herramientas, las versiones, el criterio de éxito y el orden alternado de los grupos.

Entrega exactamente el mismo enunciado y las mismas pruebas visibles a ambos grupos. A usa herramientas nativas. B añade la compilación local de NREKI. No obligues a B a usar batch_edit. Registra por separado conexión, uso y lotes aceptados. Conserva los intentos parciales, los rechazos y las veces que el agente eligió edición nativa. Ejecuta compilador y pruebas de aceptación en ambos grupos.

Informa coste total de todos los intentos dividido entre soluciones que pasaron las pruebas, tiempo, tasa de éxito, falsos bloqueos y regresiones. Si falta el coste, déjalo sin dato. Usa como objetivo provisional un 15 % menos por solución con al menos los mismos aciertos. Separa este estudio de la prueba dirigida de integración. Antes de consumir cuota, presenta el coste máximo y espera mi aprobación.
```
