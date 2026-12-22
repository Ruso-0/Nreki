import { expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { isSecondaryPath } from "../src/utils/file-filter.js";

it("reuses only the same ordered partition and always filters live slots", () => {
    const root = path.resolve(os.tmpdir(), "literal-files");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    const cache = engine.fgCache;
    const add = (file: string) => cache.appendChunks([[cache.size + 1, file, "item", 1, "item()"]]);
    const [a, b, test, more] = ["a.ts", "b.ts", "a.test.ts", "tests/more.ts"].map(f => path.join(root, f));
    const order = (keep: (slot: number) => boolean = () => true) => engine["literalFiles"](keep);
    try {
        [test, a, more, b].forEach(add);
        expect(order()).toEqual([a, b, test, more]);
        const initial = engine["literalOrder"]!.files;
        cache.tombstoneByPath(b);
        add(b);
        expect(order(index => index < 4)).toEqual([a, test, more]);
        expect(engine["literalOrder"]!.files).toBe(initial);
        expect(order()).toEqual([a, b, test, more]);
        cache.tombstoneByPath(more);
        add(more);
        expect(order()).toEqual([a, b, test, more]);
        expect(engine["literalOrder"]!.files).toBe(initial);
        cache.tombstoneByPath(a);
        add(a);
        expect(order()).toEqual([b, a, test, more]);
        cache.tombstoneByPath(test);
        add(test);
        expect(order()).toEqual([b, a, more, test]);
        cache.tombstoneByPath(more);
        add(path.join(root, "new.ts"));
        cache.compact();
        expect(order()).toEqual([b, a, path.join(root, "new.ts"), test]);
        const next = path.dirname(root);
        vi.spyOn(engine, "getProjectRoot").mockReturnValue(next);
        const all = [...cache.slotsByFile().keys()];
        const group = (f: string) => isSecondaryPath(path.relative(next, f));
        expect(order()).toEqual([...all.filter(f => !group(f)), ...all.filter(group)]);
        expect(engine["literalOrder"]?.root).toBe(next);
        cache.clear();
        expect(order()).toEqual([]);
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
    }
});
