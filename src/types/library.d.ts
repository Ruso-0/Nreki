/**
 * The constructors of TypeScript's own library that give `any` to code that does not ask for it, with their types. These
 * come before the library's, so they are the ones that count: what goes into a map says what comes out of it, and a
 * promise fails with an error. As with json.d.ts, the types of the package must not change them for whoever uses it.
 */
export {};

declare global {
    interface MapConstructor {
        new <K, V>(): Map<K, V>;
    }
    interface WeakMapConstructor {
        new <K extends WeakKey, V>(): WeakMap<K, V>;
    }
    interface ArrayConstructor {
        new <T>(arrayLength: number): T[];
        <T>(arrayLength: number): T[];
    }
    interface PromiseConstructor {
        new <T>(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason: Error) => void) => void): Promise<T>;
        reject<T = never>(reason: Error): Promise<T>;
    }
}
