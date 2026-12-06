import { describe, expect, it } from "vitest";
import { detectFileSignatureRegressions } from "../src/kernel/ttrd.js";

describe.each([".py", ".pyi"])("Python contract comparison (%s)", ext => {
    const check = (before: string, after: string) => detectFileSignatureRegressions(before, after, ext);

    it("compares annotations independently from literal values, defaults and comments", () => {
        const before = "def drop_na(rows: list[str]) -> list[str]: ...";
        const after = [
            "def drop_na(",
            "    rows: list[str],  # server's host, ip, or socket)",
            '    how: Literal["any", "Any", "#"] = "any",',
            '    context: Annotated[str, "Any"] = "Any",',
            "    predicate = any,",
            ') -> list[str]: ...',
        ].join("\n");
        expect(check(before, after)).toEqual([]);
        expect(check(after, after.replace("rows: list[str]", "rows"))[0]?.reason).toMatch(/'rows'/);
        expect(check(after, after.replace("-> list[str]", "-> list[Any]"))[0]?.reason).toMatch(/Any/);
        expect(check(after, after.replace("rows: list[str]", 'rows: list["Any"]'))[0]?.reason).toMatch(/Any/);
    });

    it("matches retained names across insertions and reordering, and detects annotation loss on a rename", () => {
        const before = "def log(msg: str, event: int) -> None: ...";
        const after = 'def log(*args, event: int, msg: str = "", **kwargs) -> None: ...';
        expect(check(before, after)).toEqual([]);
        expect(check(before, after.replace("msg: str", "msg"))[0]?.reason).toMatch(/'msg'/);
        expect(check(before, before.replace("msg: str", "message"))[0]?.reason).toMatch(/'message'/);
    });

    it.each(["*args", "**kwargs"])("does not match a new %s against an annotated receiver", variadic => {
        const before = "class Copier:\n    def clone(self: Self, deep: bool = False) -> None: ...";
        const params = variadic === "*args" ? "*args, deep: bool = False" : "deep: bool = False, **kwargs";
        const after = `class Copier:\n    def clone(self, ${params}) -> None: ...`;
        expect(check(before, after)).toEqual([]);
        expect(check(before, after.replace("deep: bool", "deep"))[0]?.reason).toMatch(/'deep'/);
        expect(check(before, after.replace(variadic, variadic + ": Any"))[0]?.reason).toMatch(/Any/);
    });

    it.each(["*", "**"])("detects a dropped annotation on a renamed %s parameter", prefix => {
        const before = `def log(${prefix}values: str) -> None: ...`;
        expect(check(before, `def log(${prefix}args) -> None: ...`)[0]?.reason).toContain(prefix + "args");
    });
});
