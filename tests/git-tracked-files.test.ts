/**
 * Files git tracks are project files, whatever .gitignore or a folder's name says.
 *
 * In 10 of 59 public projects NREKI never read some files of the repository: JSONata's rule
 * `jsonata.js` hid src/jsonata.js, its main source, and hono's build/ holds build.ts. git applies
 * .gitignore only to files it does not track yet.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import type { RouterDependencies } from "../src/router.js";
import { SessionOutput } from "../src/session-output.js";
import { GitIndex } from "../src/utils/git-tracked.js";
import { DEFAULT_EXTENSIONS, ProjectFilter, walkProjectFiles } from "../src/utils/project-filter.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function folder(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-tracked-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
    return dir;
}
function write(root: string, files: Record<string, string>): void {
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
}
function git(cwd: string, ...args: string[]): void {
    const run = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
}
async function walked(root: string, filter = new ProjectFilter(root)): Promise<string[]> {
    const files: string[] = [];
    for await (const file of walkProjectFiles(root, filter, { accept: f => DEFAULT_EXTENSIONS.includes(path.extname(f)) })) {
        files.push(path.relative(root, file).split(path.sep).join("/"));
    }
    return files.sort();
}
const code = (name: string) => `export function ${name}(): string { return "${name}"; }\n`;

describe("files git tracks are read whatever .gitignore names", () => {
    it("reads a tracked file or folder that a rule names, and nothing else the rule covers", async () => {
        const root = folder();
        write(root, {
            ".gitignore": "engine.js\ngenerated/\n*.local.ts\n",
            "src/engine.js": code("mainEngine"), "src/other.ts": code("other"),
            "generated/kept.ts": code("kept"), "src/a.local.ts": code("trackedLocal"),
        });
        git(root, "init", "-q");
        git(root, "add", "-A", "-f");
        // Built or written later, never added.
        write(root, { "engine.js": code("bundle"), "generated/output.ts": code("output"), "src/b.local.ts": code("untrackedLocal") });
        const filter = new ProjectFilter(root);
        expect(await walked(root, filter)).toEqual(["generated/kept.ts", "src/a.local.ts", "src/engine.js", "src/other.ts"]);
        for (const file of ["engine.js", "generated/output.ts", "src/b.local.ts"]) expect(filter.allowsPath(path.join(root, file)), file).toBe(false);
        for (const file of ["generated/kept.ts", "src/engine.js"]) expect(filter.allowsPath(path.join(root, file)), file).toBe(true);
    });

    it("reads sources in tracked build and coverage folders; outputs, dependencies and committed bundles stay out", async () => {
        const root = folder();
        write(root, {
            ".gitignore": "/packages/app/build/\n",
            "build/build.ts": code("buildScript"), "scripts/coverage/report.ts": code("report"),
            "dist/index.js": code("bundle"), "node_modules/pkg/index.js": code("dependency"),
            "go/go.mod": "module x\n", "go/vendor/lib/lib.go": "package lib\n", "go/main.go": "package main\n",
        });
        git(root, "init", "-q");
        git(root, "add", "-A", "-f");
        write(root, { "packages/app/build/out.js": code("out"), "packages/app/src/coverage/lcov.js": code("lcov"), "packages/app/src/index.ts": code("app") });
        write(root, {
            "build/local.js": code("generated"), "scripts/coverage/cache/output.js": code("lcovOutput"),
        });
        const filter = new ProjectFilter(root);
        expect(await walked(root, filter)).toEqual(["build/build.ts", "go/main.go", "packages/app/src/index.ts", "scripts/coverage/report.ts"]);
        expect(filter.allowsPath(path.join(root, "build/local.js"))).toBe(false);
        expect(filter.regularFilesIn(path.join(root, "build"))(path.join(root, "build/local.js"))).toBe(false);
    });

    it("keeps secrets, dot-folders and the index's own ignore list out also when tracked", async () => {
        const root = folder();
        write(root, {
            ".env": "TOKEN=1\n", "config/.env.production": "TOKEN=2\n", ".mcp.json": "{}\n", ".tooling/x.ts": code("x"),
            "types/api.d.ts": "export declare const a: number;\n", "public/app.min.js": code("min"), "src/ok.ts": code("ok"),
        });
        git(root, "init", "-q");
        git(root, "add", "-A", "-f");
        expect(await walked(root)).toEqual(["src/ok.ts"]);
    });

    it("applies the rules alone when there is no index, or none it can read", async () => {
        const files = { ".gitignore": "ignored/\n", "ignored/a.ts": code("a"), "build/b.ts": code("b"), "src/c.ts": code("c") };
        for (const index of [null, Buffer.alloc(0), Buffer.from("DIRC\0\0\0\u0009\0\0\0\u0001"), Buffer.from("not an index at all")]) {
            const root = folder();
            write(root, files);
            if (index) {
                fs.mkdirSync(path.join(root, ".git"));
                fs.writeFileSync(path.join(root, ".git", "index"), index);
            }
            expect(await walked(root), String(index)).toEqual(["src/c.ts"]);
        }
    });

    it("reads the index of a linked worktree, and of the repository around a subfolder", async () => {
        const root = folder(), linked = path.join(folder(), "linked");
        write(root, { ".gitignore": "*.gen.ts\n", "packages/app/.gitignore": "/hidden.ts\n", "packages/app/hidden.ts": code("hidden"), "packages/app/x.gen.ts": code("gen") });
        git(root, "init", "-q");
        git(root, "add", "-A", "-f");
        git(root, "commit", "-q", "-m", "start");
        git(root, "worktree", "add", "-q", linked);
        write(linked, { "packages/app/y.gen.ts": code("later") });
        expect(await walked(linked)).toEqual(["packages/app/hidden.ts", "packages/app/x.gen.ts"]);
        expect(await walked(path.join(root, "packages", "app"))).toEqual(["hidden.ts", "x.gen.ts"]);
    });

    it("never opens a network share that a .git file names", async () => {
        const root = folder();
        write(root, { ".git": "gitdir: //attacker.example/share/repo\n", ".gitignore": "ignored/\n", "ignored/a.ts": code("a"), "src/c.ts": code("c") });
        const asked: string[] = [];
        const { lstatSync, statSync, readFileSync } = fs;
        const note = (file: unknown) => { if (/attacker/.test(String(file))) asked.push(String(file)); };
        vi.spyOn(fs, "lstatSync").mockImplementation(((...a: Parameters<typeof lstatSync>) => { note(a[0]); return lstatSync(...a); }) as typeof lstatSync);
        vi.spyOn(fs, "statSync").mockImplementation(((...a: Parameters<typeof statSync>) => { note(a[0]); return statSync(...a); }) as typeof statSync);
        vi.spyOn(fs, "readFileSync").mockImplementation(((...a: Parameters<typeof readFileSync>) => { note(a[0]); return readFileSync(...a); }) as typeof readFileSync);
        try {
            expect(await walked(root)).toEqual(["src/c.ts"]);
            expect(asked).toEqual([]);
        } finally { vi.restoreAllMocks(); }
    });

    it("notices files added to the index later, also in a filter already in use", async () => {
        const root = folder();
        write(root, { ".gitignore": "*.gen.ts\n", "src/a.gen.ts": code("a"), "src/b.ts": code("b") });
        git(root, "init", "-q");
        git(root, "add", "-A");
        const filter = new ProjectFilter(root);
        const file = path.join(root, "src", "a.gen.ts");
        expect(filter.allowsPath(file)).toBe(false);
        git(root, "add", "-f", "src/a.gen.ts");
        expect(filter.allowsPath(file)).toBe(true);
        git(root, "rm", "-q", "--cached", "src/a.gen.ts");
        expect(filter.allowsPath(file)).toBe(false);
    });

    it("detects changes of tracked names under the watched root, not content or sibling changes", () => {
        const root = folder();
        write(root, { "app/a.ts": code("one"), "other/b.ts": code("two") });
        git(root, "init", "-q");
        const changed = GitIndex.around(path.join(root, "app"))!.membershipCheck(() => name => name !== "ordinary.ts");
        write(root, { "app/ordinary.ts": code("ordinary") });
        git(root, "add", "app/ordinary.ts");
        expect(changed()).toBe(false);
        git(root, "add", "other/b.ts");
        expect(changed()).toBe(false);
        git(root, "add", "app/a.ts");
        expect(changed()).toBe(true);
        expect(changed()).toBe(false);
        write(root, { "app/a.ts": code("another") });
        git(root, "add", "app/a.ts");
        expect(changed()).toBe(false);
        git(root, "rm", "-q", "--cached", "app/a.ts");
        expect(changed()).toBe(true);
    });

    it("refreshes live code and text after a Git index change without a working tree edit", async () => {
        const root = folder();
        write(root, {
            ".gitignore": "*.gen.ts\n*.sql\n",
            "src/a.gen.ts": code("trackedBefore"), "src/b.gen.ts": code("trackedAfter"),
            "db/a.sql": "select trackedBefore;\n", "db/b.sql": "select trackedAfter;\n",
        });
        git(root, "init", "-q");
        git(root, "add", "-f", "src/a.gen.ts", "db/a.sql");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        cleanups.push(() => engine.shutdown());
        await engine.ensureIndexed();
        await engine.startWatcher();
        await engine.loadTextFiles();
        const found = async (term: string) => (await engine.fastGrep(term, 20, { text: true }))
            .map(hit => path.basename(hit.path)).sort();
        expect(await found("trackedBefore")).toEqual(["a.gen.ts", "a.sql"]);
        expect(await found("trackedAfter")).toEqual([]);

        git(root, "rm", "-q", "--cached", "src/a.gen.ts", "db/a.sql");
        git(root, "add", "-f", "src/b.gen.ts", "db/b.sql");
        await vi.waitFor(async () => {
            expect(engine.hasFreshIndex()).toBe(true);
            expect(await found("trackedAfter")).toEqual(["b.gen.ts", "b.sql"]);
            expect(await found("trackedBefore")).toEqual([]);
        }, { timeout: 8000 });
        const result = await handleContext({
            action: "context", query: "which files are tracked", terms: ["trackedBefore", "trackedAfter"],
        }, { engine, sessionOutput: new SessionOutput() } as RouterDependencies);
        expect(result.content[0].text).toContain("src/b.gen.ts");
        expect(result.content[0].text).toContain("db/b.sql");
        expect(result.content[0].text).not.toMatch(/a\.gen\.ts|a\.sql/);
    });

    it("checks the project again only when a file staged or untracked was read, or left out, because of Git", async () => {
        const root = folder();
        write(root, { ".gitignore": "*.gen.ts\n", "src/a.ts": code("one"), "src/hidden.gen.ts": code("hidden") });
        git(root, "init", "-q");
        git(root, "add", "-A");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        cleanups.push(() => engine.shutdown());
        await engine.ensureIndexed();
        await engine.startWatcher();
        const restarted = vi.spyOn(engine, "startWatcher");
        const oneLook = () => new Promise(resolve => setTimeout(resolve, 1500));
        // The commits of every day: new files, settings, a lockfile, an image, and one that is not tracked any more.
        write(root, {
            "src/b.ts": code("two"), "docs/c.md": "three\n", ".github/ci.yml": "on: push\n", "package-lock.json": "{}\n", "build/icon.png": "png",
        });
        git(root, "add", "-A");
        await oneLook();
        git(root, "rm", "-q", "--cached", "src/a.ts");
        await oneLook();
        expect(restarted).not.toHaveBeenCalled();
        expect(engine.hasFreshIndex()).toBe(true);
        git(root, "add", "-f", "src/hidden.gen.ts");
        await vi.waitFor(async () => {
            expect(restarted).toHaveBeenCalled();
            expect(engine.hasFreshIndex()).toBe(true);
            expect((await engine.fastGrep("hidden", 20)).map(hit => path.basename(hit.path))).toContain("hidden.gen.ts");
        }, { timeout: 8000 });
    });

    it("keeps top-level routes and requested Git-tracked text in the same answer with LF and CRLF", async () => {
        const answers: string[] = [];
        for (const newline of ["\n", "\r\n"]) {
            const root = folder();
            const lines = [
                "import { app } from './app';", "", "app.post('/refund', refundHandler);", "app.listen(3000);", "",
                ...Array.from({ length: 70 }, (_, i) => "export function extra" + i + "() { return " + i + "; }"),
            ];
            write(root, {
                ".gitignore": "routes.ts\n*.sql\n",
                "src/routes.ts": lines.join(newline),
                "db/seed.sql": "-- " + "filler ".repeat(1500) + newline,
                "db/local.sql": "-- refundHandler" + newline,
            });
            git(root, "init", "-q");
            git(root, "add", "-f", "src/routes.ts", "db/seed.sql");
            const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
            cleanups.push(() => engine.shutdown());
            await engine.ensureIndexed();
            const answer = await handleContext({
                action: "context", query: "refund endpoint is not registered",
                terms: ["app.post('/refund'", "refundHandler", "db/seed.sql"],
            }, { engine, sessionOutput: new SessionOutput() } as RouterDependencies);
            const text = answer.content[0].text;
            expect(text).toContain("app.post('/refund', refundHandler);");
            expect(text).toMatch(/more candidates, best first:[\s\S]*\ndb\/seed\.sql/);
            expect(text).not.toMatch(/not in the .*:.*seed\.sql|local\.sql/);
            answers.push(text);
        }
        expect(answers[1]).toBe(answers[0]);
    });

    it("fast_grep and context find them, code and text files alike", async () => {
        const root = folder();
        write(root, {
            ".gitignore": "jsonata.js\nseed.sql\n",
            "src/jsonata.js": "export function evaluateChain(input) {\n  return input.map(staticFrameBind)\n}\n",
            "db/seed.sql": "insert into certificates (code) values ('SEED_ONLY_TOKEN');\n",
            "src/cli.js": "import { evaluateChain } from './jsonata.js'\nexport const run = () => evaluateChain([])\n",
        });
        git(root, "init", "-q");
        git(root, "add", "-A", "-f");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        cleanups.push(() => engine.shutdown());
        await engine.ensureIndexed();
        const paths = async (query: string) => (await engine.fastGrep(query, 20, { text: true })).map(hit => path.relative(root, hit.path).split(path.sep).join("/"));
        expect(await paths("staticFrameBind")).toEqual(["src/jsonata.js"]);
        expect(await paths("SEED_ONLY_TOKEN")).toEqual(["db/seed.sql"]);
        const answer = await handleContext({ action: "context", query: "the chain is evaluated twice", terms: ["staticFrameBind"] },
            { engine, sessionOutput: new SessionOutput() } as RouterDependencies);
        expect(answer.content[0].text).toContain("// src/jsonata.js:L1-L3");
    });
});
