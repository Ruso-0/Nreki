/** Maps and sets keep the order in which things went in: takes out the first. */
export function dropOldest<K>(kept: { keys(): Iterable<K, void, void>; delete(key: K): boolean }): void {
    for (const oldest of kept.keys()) {
        kept.delete(oldest);
        return;
    }
}
