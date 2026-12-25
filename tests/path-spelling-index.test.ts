import { expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";

it("looks up case-only renames without visiting unrelated file rows", async () => {
    const db = new NrekiDB(":memory:");
    await db.initialize();
    db.upsertFile("src/limpieza.ts", "a");
    db.upsertFile("src/Limpieza.ts", "b");
    const sql = db["db"];
    const prepare = vi.spyOn(sql, "prepare");
    try {
        for (const size of [10, 2_000]) {
            for (let i = 0; i < size; i++) db.upsertFile(`src/other${i}.ts`, "c");
            prepare.mockClear();
            expect(db.pathsSpelledOtherwise("src/Limpieza.ts")).toEqual(["src/limpieza.ts"]);
            expect(db.pathsSpelledOtherwise("src/absent.ts")).toEqual([]);
            expect(prepare).toHaveBeenCalledTimes(2);
            // Inspect the actual lookup, not a second copy of the SQL or a wall-clock threshold.
            for (const [query] of prepare.mock.calls.slice()) {
                const plan = sql.exec("EXPLAIN QUERY PLAN " + query)[0].values;
                expect(plan).toHaveLength(1);
                expect(plan[0][3]).toMatch(/^SEARCH files USING /);
            }
        }
    } finally {
        prepare.mockRestore();
        db.close();
    }
});
