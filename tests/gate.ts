/** gate.ts — a promise that the test settles when it wants: `await door.opened` waits, `door.open()` lets it go on. */
import { defined } from "./defined.js";

export interface Gate<T> { opened: Promise<T>; open: (value: T) => void }

export function gate<T = void>(): Gate<T> {
    const settle: { now?: (value: T) => void } = {};
    const opened = new Promise<T>(resolve => { settle.now = resolve; });
    return { opened, open: value => defined(settle.now)(value) };
}
