import { expect, it, vi } from "vitest";
import { computeAudit } from "../src/audit.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

it("deep audit reports measured type density, coupling and the local risk around a spectral gap collapse", async () => {
    // A ring has a repeated first nonzero eigenvalue. Each node has just
    // two neighbours, so the local report should name three files.
    const files: string[] = [];
    for (let i = 0; i < 12; i++) files.push("ring" + i + ".ts");
    const graph = {
        importedBy: new Map(files.map((file, i) => [file, new Set([files[(i + 1) % files.length]])])),
        inDegree: new Map(files.map(file => [file, 1])),
        tiers: new Map<string, "core" | "logic" | "leaf">(),
    };
    const kernel = new NrekiKernel();
    vi.spyOn(kernel, "isBooted").mockReturnValue(true);
    vi.spyOn(kernel, "countProjectErrors").mockResolvedValue({
        before: 3, errors: 2, hidden: 0, files: files.length, config: "tsconfig.json",
    });
    const report = await computeAudit(graph, files, process.cwd(), kernel);
    expect(report.mode).toBe("deep");
    const details = report.components.map(component => component.detail);
    expect(details).toContain("Error density: 2 errors / 12 files");
    expect(details.some(value => value.includes("Coupling Ratio: 0.134"))).toBe(true);
    const gap = report.issues.find(issue => issue.type === "eigengap_collapse");
    expect(gap?.detail).toContain("blanket: 3 files");
});
