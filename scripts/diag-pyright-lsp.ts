#!/usr/bin/env tsx
/**
 * diag-pyright-lsp.ts
 * 
 * Diagnostic script to capture pyright 1.1.409 LSP codeAction responses
 * for "reportUndefinedVariable" errors.
 * 
 * Usage: npx tsx scripts/diag-pyright-lsp.ts
 * 
 * Purpose: Determine whether pyright exposes auto-import quickfix
 * via standard LSP textDocument/codeAction protocol.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { jsonAt, type Json, type JsonObject } from '../src/utils/json.js';

// ── Config ──────────────────────────────────────────────────────────
const TEST_FILE = 'C:\\tmp\\pyright-test\\test.py';
const TEST_URI = `file:///${TEST_FILE.replace(/\\/g, '/')}`;
const TIMEOUT_MS = 15_000;

// ── LSP Message Framing ────────────────────────────────────────────
let msgId = 0;
function nextId(): number { return ++msgId; }

function encodeLspMessage(msg: object): string {
  const body = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

// ── LSP Response Parser ────────────────────────────────────────────
class LspParser {
  private buffer = '';
  private handlers = new Map<number, (result: Json) => void>();
  private notificationHandlers = new Map<string, (params: Json) => void>();

  feed(data: string): void {
    this.buffer += data;
    this.tryParse();
  }

  private tryParse(): void {
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const header = this.buffer.slice(0, headerEnd);
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        // Skip malformed header
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }

      const contentLength = parseInt(match[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;

      if (this.buffer.length < bodyEnd) return; // need more data

      const body = this.buffer.slice(bodyStart, bodyEnd);
      this.buffer = this.buffer.slice(bodyEnd);

      try {
        this.dispatch(JSON.parse(body));
      } catch (e) {
        console.error('[PARSE ERROR]', e);
      }
    }
  }

  private dispatch(msg: Json): void {
    const id = jsonAt(msg, 'id'), method = jsonAt(msg, 'method'), params = jsonAt(msg, 'params');
    const result = jsonAt(msg, 'result'), error = jsonAt(msg, 'error');
    if (typeof id === 'number' && (result !== undefined || error !== undefined)) {
      // Response, or the error in its place
      const handler = this.handlers.get(id);
      this.handlers.delete(id);
      handler?.(result ?? (error === undefined ? null : { __lspError: error }));
    } else if (typeof method === 'string' && id === undefined) {
      // Notification
      this.notificationHandlers.get(method)?.(params ?? null);
    }
    // Also log server requests (method + id but no result)
    if (method !== undefined && id !== undefined && result === undefined) {
      console.log(`\n[SERVER REQUEST] ${method} (id=${id})`);
      console.log(JSON.stringify(params, null, 2));
    }
  }

  onResponse(id: number): Promise<Json> {
    return new Promise(resolve => {
      this.handlers.set(id, resolve);
    });
  }

  onNotification(method: string, handler: (params: Json) => void): void {
    this.notificationHandlers.set(method, handler);
  }
}

/** Where a diagnostic is, as `L1:2-L3:4`. */
function place(diagnostic: Json): string {
  const [from, to] = ['start', 'end'].map(end => `L${jsonAt(diagnostic, 'range', end, 'line')}:${jsonAt(diagnostic, 'range', end, 'character')}`);
  return `${from}-${to}`;
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════════');
  console.log('  Pyright LSP codeAction Diagnostic');
  console.log('  pyright-langserver --stdio');
  console.log(`  Test file: ${TEST_FILE}`);
  console.log('═══════════════════════════════════════════════════════\n');

  // Verify test file exists
  if (!fs.existsSync(TEST_FILE)) {
    console.error(`ERROR: Test file not found: ${TEST_FILE}`);
    process.exit(1);
  }

  const testContent = fs.readFileSync(TEST_FILE, 'utf-8');
  console.log('[TEST FILE CONTENT]');
  console.log(testContent);
  console.log('');

  // Global timeout
  const timer = setTimeout(() => {
    console.error('\n[TIMEOUT] 15s elapsed — pyright did not respond in time.');
    proc.kill('SIGTERM');
    process.exit(2);
  }, TIMEOUT_MS);

  // Spawn pyright-langserver
  const proc: ChildProcess = spawn('basedpyright-langserver', ['--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: true,
  });

  proc.stderr?.on('data', (data: Buffer) => {
    console.error(`[PYRIGHT STDERR] ${data.toString().trim()}`);
  });

  proc.on('error', (err) => {
    console.error('[SPAWN ERROR]', err);
    clearTimeout(timer);
    process.exit(1);
  });

  proc.on('exit', (code) => {
    console.log(`\n[PYRIGHT EXITED] code=${code}`);
    clearTimeout(timer);
  });

  const parser = new LspParser();
  proc.stdout?.on('data', (data: Buffer) => {
    parser.feed(data.toString());
  });

  function send(msg: JsonObject): void {
    const encoded = encodeLspMessage(msg);
    proc.stdin?.write(encoded);
  }

  function sendRequest(method: string, params: Json): Promise<Json> {
    const id = nextId();
    send({ jsonrpc: '2.0', id, method, params });
    return parser.onResponse(id);
  }

  function sendNotification(method: string, params: Json): void {
    send({ jsonrpc: '2.0', method, params });
  }

  // ── Step 1: Initialize ──────────────────────────────────────────
  console.log('[STEP 1] Sending initialize...');
  const initResult = await sendRequest('initialize', {
    processId: process.pid,
    capabilities: {
      textDocument: {
        codeAction: {
          codeActionLiteralSupport: {
            codeActionKind: {
              valueSet: [
                'quickfix',
                'refactor',
                'refactor.extract',
                'refactor.inline',
                'refactor.rewrite',
                'source',
                'source.organizeImports',
                'source.fixAll',
              ],
            },
          },
          resolveSupport: {
            properties: ['edit'],
          },
        },
        publishDiagnostics: {
          relatedInformation: true,
          tagSupport: { valueSet: [1, 2] },
          versionSupport: true,
        },
        completion: {
          completionItem: {
            snippetSupport: true,
            resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
          },
        },
      },
      workspace: {
        applyEdit: true,
        workspaceEdit: {
          documentChanges: true,
        },
        executeCommand: {
          dynamicRegistration: true,
        },
      },
    },
    rootUri: `file:///C:/tmp/pyright-test`,
    workspaceFolders: [
      { uri: `file:///C:/tmp/pyright-test`, name: 'pyright-test' },
    ],
  });

  console.log('\n[INITIALIZE RESULT] Server capabilities (codeAction-related):');
  console.log(JSON.stringify({
    codeActionProvider: jsonAt(initResult, 'capabilities', 'codeActionProvider'),
    executeCommandProvider: jsonAt(initResult, 'capabilities', 'executeCommandProvider'),
  }, null, 2));

  // Send initialized notification
  sendNotification('initialized', {});
  console.log('[STEP 1] initialized notification sent.\n');

  // ── Step 2: Open test file ──────────────────────────────────────
  console.log('[STEP 2] Opening test file via textDocument/didOpen...');
  sendNotification('textDocument/didOpen', {
    textDocument: {
      uri: TEST_URI,
      languageId: 'python',
      version: 1,
      text: testContent,
    },
  });

  // ── Step 3: Wait for diagnostics ────────────────────────────────
  console.log('[STEP 3] Waiting for textDocument/publishDiagnostics...\n');

  const diagnostics = await new Promise<Json[]>((resolve) => {
    parser.onNotification('textDocument/publishDiagnostics', (params) => {
      const found = jsonAt(params, 'diagnostics'), list = Array.isArray(found) ? found : [];
      console.log('[DIAGNOSTICS RECEIVED]');
      console.log(`  URI: ${jsonAt(params, 'uri')}`);
      console.log(`  Count: ${list.length}`);
      console.log('');

      for (const d of list) {
        const severity = jsonAt(d, 'severity'), data = jsonAt(d, 'data');
        console.log(`  [${severity === 1 ? 'ERROR' : severity === 2 ? 'WARN' : 'INFO'}] ${place(d)}`);
        console.log(`    message: ${jsonAt(d, 'message')}`);
        console.log(`    code: ${jsonAt(d, 'code')}`);
        console.log(`    source: ${jsonAt(d, 'source')}`);
        if (data) console.log(`    data: ${JSON.stringify(data)}`);
        console.log('');
      }
      if (list.length > 0) resolve(list);
    });
  });

  // ── Step 4: Request codeActions for each error diagnostic ───────
  const errorDiags = diagnostics.filter(d => jsonAt(d, 'severity') === 1);
  console.log(`\n[STEP 4] Requesting codeActions for ${errorDiags.length} error diagnostics...\n`);

  for (let i = 0; i < errorDiags.length; i++) {
    const diag = errorDiags[i];
    console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`[CODEACTION REQUEST ${i + 1}/${errorDiags.length}]`);
    console.log(`  Diagnostic: "${jsonAt(diag, 'message')}" (code: ${jsonAt(diag, 'code')})`);
    console.log(`  Range: ${place(diag)}`);

    const codeActionResult = await sendRequest('textDocument/codeAction', {
      textDocument: { uri: TEST_URI },
      range: jsonAt(diag, 'range'),
      context: {
        diagnostics: [diag],
        only: ['quickfix'],
        triggerKind: 1, // Invoked
      },
    });

    console.log(`\n  [CODEACTION RESPONSE]:`);
    const failure = jsonAt(codeActionResult, '__lspError');
    if (failure) {
      console.log(`  ERROR: ${JSON.stringify(failure, null, 2)}`);
    } else if (!Array.isArray(codeActionResult) || codeActionResult.length === 0) {
      console.log(`  ⚠ EMPTY — No code actions returned.`);
    } else {
      console.log(`  ✓ ${codeActionResult.length} code action(s) returned:`);
      for (const action of codeActionResult) {
        console.log(`\n    ─── Action ───`);
        console.log(`    title: "${jsonAt(action, 'title')}"`);
        console.log(`    kind:  ${jsonAt(action, 'kind')}`);
        for (const part of ['command', 'edit', 'data']) {
          const value = jsonAt(action, part);
          if (value) console.log(`    ${part}: ${JSON.stringify(value, null, 6)}`);
        }
        if (jsonAt(action, 'isPreferred')) {
          console.log(`    isPreferred: true`);
        }
        // Full verbatim dump
        console.log(`    [FULL JSON]:`);
        console.log(JSON.stringify(action, null, 4));
      }
    }
    console.log('');
  }

  // ── Step 5: Also try executeCommand for pyright.addMissingImport ─
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('[STEP 5] Checking executeCommandProvider commands...');
  const commands = jsonAt(initResult, 'capabilities', 'executeCommandProvider', 'commands');
  if (Array.isArray(commands)) {
    console.log('  Available commands:');
    for (const cmd of commands) {
      console.log(`    - ${cmd}`);
    }
  } else {
    console.log('  No executeCommandProvider advertised.');
  }

  // ── Step 6: Try codeAction without "only" filter ────────────────
  if (errorDiags.length > 0) {
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('[STEP 6] Re-requesting codeActions WITHOUT "only" filter for first error...');
    const diag = errorDiags[0];
    const unfilteredResult = await sendRequest('textDocument/codeAction', {
      textDocument: { uri: TEST_URI },
      range: jsonAt(diag, 'range'),
      context: {
        diagnostics: [diag],
        triggerKind: 1,
      },
    });

    console.log(`\n  [UNFILTERED CODEACTION RESPONSE]:`);
    const failure = jsonAt(unfilteredResult, '__lspError');
    if (failure) {
      console.log(`  ERROR: ${JSON.stringify(failure, null, 2)}`);
    } else if (!Array.isArray(unfilteredResult) || unfilteredResult.length === 0) {
      console.log(`  ⚠ EMPTY — No code actions returned (even without filter).`);
    } else {
      console.log(`  ✓ ${unfilteredResult.length} code action(s) returned:`);
      for (const action of unfilteredResult) {
        console.log(`    - [${jsonAt(action, 'kind')}] "${jsonAt(action, 'title')}"`);
        console.log(`      ${JSON.stringify(action, null, 6)}`);
      }
    }
  }

  // ── Cleanup ─────────────────────────────────────────────────────
  console.log('\n═══════════════════════════════════════════════════════');
  console.log('[DONE] Shutting down pyright-langserver...');
  
  await sendRequest('shutdown', null);
  sendNotification('exit', null);

  // Give pyright a moment to exit
  await new Promise(r => setTimeout(r, 1000));
  
  clearTimeout(timer);
  proc.kill();
  
  console.log('[COMPLETE] Diagnostic finished.');
  process.exit(0);
}

try {
  await main();
} catch (err) {
  console.error('[FATAL]', err);
  process.exit(1);
}
