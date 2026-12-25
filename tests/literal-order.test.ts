import { expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import * as fileFilter from "../src/utils/file-filter.js";
import { defined } from "./defined.js";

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
        const initial = defined(engine["literalOrder"]).files;
        cache.tombstoneByPath(b);
        add(b);
        expect(order(index => index < 4)).toEqual([a, test, more]);
        expect(defined(engine["literalOrder"]).files).toBe(initial);
        expect(order()).toEqual([a, b, test, more]);
        cache.tombstoneByPath(more);
        add(more);
        expect(order()).toEqual([a, b, test, more]);
        expect(defined(engine["literalOrder"]).files).toBe(initial);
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
        const group = (f: string) => fileFilter.isSecondaryPath(path.relative(next, f));
        expect(order()).toEqual([...all.filter(f => !group(f)), ...all.filter(group)]);
        expect(engine["literalOrder"]?.root).toBe(next);
        cache.clear();
        expect(order()).toEqual([]);
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
    }
});

it("classifies only new paths across rotating edits and drops deleted paths and old roots", () => {
    const root = path.resolve(os.tmpdir(), "literal-rotation");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    const cache = engine.fgCache;
    const add = (file: string) => cache.appendChunks([[cache.size + 1, file, "item", 1, "item()"]]);
    const [a, b, test, more, c] = ["a.ts", "b.ts", "a.test.ts", "tests/more.ts", "c.ts"].map(f => path.join(root, f));
    const order = () => engine["literalFiles"](() => true);
    const classify = vi.spyOn(fileFilter, "isSecondaryPath");
    try {
        [test, more, a, b].forEach(add);
        expect(order()).toEqual([a, b, test, more]);
        classify.mockClear();
        cache.tombstoneByPath(a);
        add(a);
        expect(order()).toEqual([b, a, test, more]);
        cache.tombstoneByPath(test);
        add(test);
        expect(order()).toEqual([b, a, more, test]);
        expect(classify).not.toHaveBeenCalled();

        cache.tombstoneByPath(b);
        add(c);
        expect(order()).toEqual([a, c, more, test]);
        expect(classify).toHaveBeenCalledExactlyOnceWith("c.ts");
        expect(defined(engine["literalOrder"]).secondaryByFile.size).toBe(cache.slotsByFile().size);
        expect(defined(engine["literalOrder"]).secondaryByFile.has(b)).toBe(false);

        // more.ts is now at the project root and comes first in slot order.
        vi.spyOn(engine, "getProjectRoot").mockReturnValue(path.join(root, "tests"));
        expect(order()).toEqual([more, a, c, test]);
        cache.clear();
        expect(order()).toEqual([]);
        expect(defined(engine["literalOrder"]).secondaryByFile.size).toBe(0);
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
    }
});
