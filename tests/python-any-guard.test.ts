import { afterAll, describe, expect, it } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { findNewAnys } from "../src/utils/any-guard.js";

const sandbox = new AstSandbox();
afterAll(() => sandbox.shutdown());
const scan = (source: string, before = "") => findNewAnys("model.pyi", before, source, sandbox);

describe("Python typing.Any imports and forward references", () => {
    it("counts aliased Any in signatures, variables and casts, not the import", async () => {
        const source = [
            "from typing import (Any as Loose, cast as coerce)",
            "from typing_extensions import Any as Dynamic",
            "import typing as T",
            "def load(row: list[Loose]) -> Dynamic:",
            "    fallback: T.Any = None",
            "    return coerce(Loose, row)",
        ].join("\n");
        expect((await scan(source)).map(r => [r.line, r.column])).toEqual([[4, 20], [4, 31], [5, 17], [6, 19]]);
        expect(await scan("\n" + source, source)).toEqual([]);
    });

    it("reports the source positions of forward annotations, including nested aliases", async () => {
        const source = [
            "from typing import Any as A",
            'def f(x: "Any") -> "dict[str, A]": ...',
            "response: list['typing.Any']",
        ].join("\n");
        expect((await scan(source)).map(r => [r.line, r.column])).toEqual([[2, 11], [2, 31], [3, 24]]);
    });

    it("does not treat metadata, literal strings or normal attributes as type references", async () => {
        const source = [
            "from typing import Any as A, Literal as L, Annotated as Note",
            "import typing as t",
            'message = "typing.Any"',
            'x: L["Any"] = "Any"',
            'y: Note[int, "A"] = 1',
            'z: t.Annotated[str, "Any"] = ""',
            "v = obj.A",
            "w = obj.Any",
            "def accept(A: int): return A",
            "def foo():",
            "    from typing import Any as Local",
            "    return any([True])  # Any",
            "def other(x: Local): ...",
        ].join("\n");
        expect(await scan(source)).toEqual([]);
        expect(await scan(source + '\nbad: Note["A", "meta"]')).toHaveLength(1);
    });

    it("finds aliased type arguments and casts inside attribute receivers", async () => {
        const source = [
            "from typing import Any as A, cast",
            "Rows = list[A]",
            "label = cast(A, record).name",
            'value = mapping["Any"]',
        ].join("\n");
        expect((await scan(source)).map(r => r.line)).toEqual([2, 3]);
    });

    it("does not let one parameter pay for another parameter or the return", async () => {
        const before = "def parse(a: Any, b: int) -> int: ...";
        expect(await scan("def parse(a: str, b: Any) -> int: ...", before)).toHaveLength(1);
        expect(await scan("def parse(a: str, b: int) -> Any: ...", before)).toHaveLength(1);
    });

    it("respects unrelated imports and local classes named Any", async () => {
        expect(await scan("from models import Any\nx: Any = Any()")).toEqual([]);
        expect(await scan("class Any: pass\nx: Any = Any()")).toEqual([]);
        expect(await scan("from .typing import Any as T\nx: T")).toEqual([]);
    });
});
