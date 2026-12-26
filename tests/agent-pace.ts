/** agent-pace.ts — time for the tests whose calls stand for the turns of an agent, which reads each answer before the next call. */
import { vi } from "vitest";

/** The clock moves on two seconds whenever it is read. Returns what puts it back, for `beforeEach` or `onTestFinished`. */
export function atAgentPace(): () => void {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 2_000));
    return () => clock.mockRestore();
}
