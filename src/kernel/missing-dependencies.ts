/**
 * missing-dependencies.ts — errors TypeScript gives because packages are not installed, not because of the edit.
 *
 * In a fresh clone every type of a library is `any` or missing. A new `import { z } from "zod"`, declared in
 * package.json, was then a new error and batch_edit refused it; so was a callback given to a function of the library.
 */
import fs from "fs";
import path from "path";
import type { NrekiStructuredError } from "./types.js";

/** Missing packages, ambient globals, namespaces and JSX declarations. The others take the source tree: see ts-missing-types.ts. */
const ENVIRONMENT_CODES = new Set([
    "TS2307", "TS2664", "TS2792", "TS2882", "TS2875", "TS7016", "TS2688",
    "TS2354", "TS2503", "TS2580", "TS2582", "TS2584", "TS2591", "TS2593",
    "TS7026",
]);

/** An error that asks for a package, by its TypeScript code. */
export const asksForPackage = (code: number): boolean => ENVIRONMENT_CODES.has(`TS${code}`);

const NODE = ["@types/node", "@types/bun", "bun-types"];
/** What the types of some packages declare for every file. TypeScript has some of it too, with the types of a browser. */
const GLOBALS = [
    { packages: NODE, names:
        "AbortController AbortSignal AllowSharedBuffer AsyncDisposable Blob BroadcastChannel BufferConstructor BufferEncoding " +
        "ByteLengthQueuingStrategy CompressionStream Console CountQueuingStrategy CustomEvent DOMException DecompressionStream Disposable " +
        "Event EventListenerOptions EventSource EventTarget File FormData Headers MessageChannel MessageEvent MessagePort Navigator NodeJS " +
        "NodeModule NodeRequire NonSharedBuffer PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver " +
        "PerformanceObserverEntryList PerformanceResourceTiming QueuingStrategy ReadableByteStreamController ReadableStream " +
        "ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader " +
        "ReadableWritablePair RelativeIndexable Request RequestInit RequireResolve Response ResponseInit Storage TextDecoder " +
        "TextDecoderStream TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController URL URLSearchParams WebSocket " +
        "WritableStream WritableStreamDefaultController WritableStreamDefaultWriter __dirname __filename atob btoa clearImmediate " +
        "clearInterval clearTimeout crypto.getRandomValues crypto.randomUUID crypto.subtle exports fetch gc global localStorage navigator " +
        "performance queueMicrotask sessionStorage setImmediate setInterval setTimeout structuredClone" },
    { packages: ["@types/bun", "bun-types"], names: "Bun" },
    { packages: ["@cloudflare/workers-types"], names:
        "Ai AnalyticsEngineDataset D1Database D1PreparedStatement D1Result DurableObject DurableObjectId DurableObjectNamespace " +
        "DurableObjectState DurableObjectStorage DurableObjectStub ExecutionContext ExportedHandler Fetcher ForwardableEmailMessage " +
        "HTMLRewriter Headers Hyperdrive KVNamespace MessageBatch PagesFunction Queue R2Bucket R2Object R2ObjectBody Request Response " +
        "ScheduledController ScheduledEvent TextDecoder TextEncoder URL URLSearchParams VectorizeIndex WebSocketPair atob btoa caches " +
        "clearTimeout crypto.randomUUID crypto.subtle fetch setTimeout structuredClone" },
    { packages: ["@types/chrome"], names: "chrome" },
    { packages: ["@types/express", "@types/express-serve-static-core"], names: "Express" },
    { packages: ["@types/google.maps"], names: "google" },
    { packages: ["@types/jquery"], names: "$ JQuery JQueryStatic jQuery" },
    { packages: ["cypress"], names: "Cypress cy" },
    { packages: ["@types/jest"], names: "afterAll afterEach beforeAll beforeEach expect fdescribe fit jest xdescribe xit xtest" },
    { packages: ["@types/jasmine"], names: "afterAll afterEach beforeAll beforeEach expect expectAsync fail fdescribe fit jasmine pending spyOn xdescribe xit" },
    { packages: ["@types/mocha"], names: "after afterEach before beforeEach context setup specify suiteSetup suiteTeardown teardown xcontext xdescribe xit xspecify" },
    { packages: ["vitest/globals"], names:
        "afterAll afterEach aroundAll aroundEach assert assertType beforeAll beforeEach chai expect expectTypeOf onTestFailed onTestFinished vi vitest" },
].map(({ packages, names }) => ({ packages, names: new Set(names.split(" ")) }));
/** The members of its `NodeJS`, that a project can add to, and the ones that Node's types add to TypeScript's own types. */
const NODE_MEMBERS = new Map([
    ["ErrorConstructor", "captureStackTrace prepareStackTrace stackTraceLimit"],
    ["ImportMeta", "dirname filename main resolve url"],
    ["NodeJS",
        "Architecture ArrayBufferView AsyncIterator BeforeExitListener BufferEncoding CallSite CpuUsage Dict DisconnectListener " +
        "EmitWarningOptions ErrnoException EventEmitter ExitListener HRTime Immediate Iterator MemoryUsage MemoryUsageFn MessageListener " +
        "Module MultipleResolveListener MultipleResolveType NonSharedArrayBufferView NonSharedTypedArray NonSharedUint8Array Platform " +
        "Process ProcessConfig ProcessEnv ProcessFeatures ProcessPermission ProcessRelease ProcessReport ProcessVersions ReadOnlyDict " +
        "ReadStream ReadWriteStream ReadableStream RefCounted RejectionHandledListener Require RequireExtensions RequireResolve " +
        "RequireResolveOptions ResourceUsage Signals SignalsListener Socket Timeout Timer TypedArray UncaughtExceptionListener " +
        "UncaughtExceptionOrigin UnhandledRejectionListener WarningListener WorkerListener WritableStream WriteStream"],
    ["SymbolConstructor", "asyncDispose dispose"],
].map(([owner, names]): [string, Set<string>] => [owner, new Set(names.split(" "))]));

/** What a file of JSON can hold. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The packages that the package.json of a folder declares. */
function packagesDeclaredIn(dir: string): string[] {
    try {
        const manifest: Json = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
        if (!manifest || typeof manifest !== "object") return [];
        return Object.entries(manifest).flatMap(([key, value]) =>
            /dependencies$/i.test(key) && !!value && typeof value === "object" ? Object.keys(value) : []);
    } catch {
        return []; // no manifest here
    }
}

/** Whether a file would have the types of one of these packages: its tsconfig asks for them, or asks for none and a package.json from there up has them. */
function hasTypesOf(packages: readonly string[], file: string, types?: readonly string[]): boolean {
    if (types) return packages.some(name => types.includes(name.replace("@types/", "")));
    for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
        if (packagesDeclaredIn(dir).some(name => packages.includes(name))) return true;
        if (path.dirname(dir) === dir) return false;
    }
}

/** Whether one of the packages of a file declares this name for every file. */
export const isGlobalOfPackage = (name: string, file: string, types?: readonly string[]): boolean =>
    GLOBALS.some(({ packages, names }) => names.has(name) && hasTypesOf(packages, file, types));

export const hasNodeTypes = (file: string, types?: readonly string[]): boolean => hasTypesOf(NODE, file, types);

/** Whether Node's types, for a file that would have them, give this member to `NodeJS` or to one of TypeScript's own types. */
export const isMemberOfNode = (owner: string, name: string, file: string, types?: readonly string[]): boolean =>
    (NODE_MEMBERS.get(owner)?.has(name) ?? false) && hasNodeTypes(file, types);

/** The package `file` belongs to declares dependencies, and no node_modules from there up holds any. */
export function dependenciesMissing(file: string, root: string): boolean {
    const top = path.resolve(root);
    let declares = false;
    for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, "node_modules"))) return false;
        declares ||= packagesDeclaredIn(dir).length > 0;
        // node_modules above the project still serves it (a monorepo opened at one package).
        if (path.dirname(dir) === dir) return declares;
        if (dir === top && !declares) return false;
    }
}

/** The local module that an error cannot find is there: an image, a style sheet or a `./page.txt?raw`, that gets its types from a package (`vite/client`). */
function isLocalAsset({ code, message }: NrekiStructuredError, dir: string): boolean {
    const [, module] = /^Cannot find module .*?'(\.{1,2}\/[^'?]+)[^']*'/.exec(message) ?? [];
    if (code === "TS7016" || module === undefined || /\.[cm]?[jt]sx?$/i.test(module)) return false; // code that the edit takes out is still on disk
    return fs.statSync(path.resolve(dir, module), { throwIfNoEntry: false })?.isFile() ?? false;
}

/** `errors` without the ones an installed node_modules would not give. A missing local module is always the edit's. */
export function withoutEnvironmentErrors(errors: readonly NrekiStructuredError[], root: string): NrekiStructuredError[] {
    const missing = new Map<string, boolean>();
    return errors.filter(e => {
        const file = path.resolve(root, e.file);
        const dir = path.dirname(file);
        if (!ENVIRONMENT_CODES.has(e.code) || (/'\.{1,2}\//.test(e.message) && !isLocalAsset(e, dir))) return true;
        let answer = missing.get(dir);
        if (answer === undefined) missing.set(dir, answer = dependenciesMissing(file, root));
        return !answer;
    });
}
