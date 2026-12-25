/**
 * fast_grep's caps, in a module of their own so a test can lower them (vi.mock).
 */

/** Hits a grouped search (group_by count, file or match) collects; past it, its total is partial. */
export const GROUP_BY_HIT_CAP: number = 100_000;
