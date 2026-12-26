import type { MockResult } from "vitest";

/** What a spied function gave back the first time. A test that asks before that, or after an exception, fails here. */
export function firstReturned<T>(spy: { mock: { results: ReadonlyArray<MockResult<T>> } }): T {
    const [first] = spy.mock.results;
    if (first?.type !== "return") throw new Error("The function has not returned");
    return first.value;
}
