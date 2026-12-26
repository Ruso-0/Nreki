/**
 * What the libraries of TypeScript and Node give as `any` to code that does not ask for it, with its type. These come
 * before theirs, so they are the ones that count: what goes into a map says what comes out of it, a promise fails with an
 * Error, and whoever catches it looks at what it got, as in a catch. As with json.d.ts, the types of the package must not
 * change them for whoever uses it.
 */
export {};

declare module "readline" {
    interface Interface {
        /** Not in Node's documentation: what the terminal shows of what is typed goes through here. */
        _writeToOutput(text: string): void;
    }
}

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
    interface Promise<T> {
        then<A = T, B = never>(onfulfilled: ((value: T) => A | PromiseLike<A>) | null | undefined, onrejected: (reason: unknown) => B | PromiseLike<B>): Promise<A | B>;
        catch<B = never>(onrejected: (reason: unknown) => B | PromiseLike<B>): Promise<T | B>;
    }
}
