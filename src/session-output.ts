import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { dropOldest } from "./utils/drop-oldest.js";

type DeliveredRange = { start: number; end: number; hash: string };
export type DeliveredCode = { file: string; start: number; body: string };

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const linesOf = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n");

/** A receipt refers to one response in one workspace connection. Without it,
 * a read must be complete: MCP does not signal every client-side compaction. */
export class SessionOutput {
    private prefix = randomBytes(5).toString("hex");
    private sequence = 0;
    private receipts = new Map<string, Map<string, DeliveredRange[]>>();
    private lastHints = new Map<string, string>();

    changed(key: string, value: string): boolean {
        const previous = this.lastHints.get(key);
        this.lastHints.set(key, value);
        return previous !== value;
    }

    remember(code: DeliveredCode[]): string {
        const files = new Map<string, DeliveredRange[]>();
        for (const { file, start, body } of code) {
            const key = path.resolve(file);
            const ranges = files.get(key) ?? [];
            const lines = linesOf(body);
            ranges.push({ start, end: start + lines.length - 1, hash: digest(lines.join("\n")) });
            files.set(key, ranges);
        }
        const id = `${this.prefix}-${++this.sequence}`;
        this.receipts.set(id, files);
        if (this.receipts.size > 64) dropOldest(this.receipts);
        return id;
    }

    /** Return all unseen lines verbatim and label the exact ranges already held.
     * A moved, edited or partially displayed line fails the range hash and is sent. */
    delta(id: string, file: string, current: string): string | undefined {
        const ranges = this.receipts.get(id)?.get(path.resolve(file));
        if (!ranges?.length) return;
        const lines = linesOf(current);
        const confirmed = ranges.filter(r => r.end <= lines.length &&
            digest(lines.slice(r.start - 1, r.end).join("\n")) === r.hash).sort((a, b) => a.start - b.start);
        let next = 1;
        const result: string[] = [];
        for (const { start, end } of confirmed) {
            if (end < next) continue;
            if (start > next) result.push(lines.slice(next - 1, start - 1).join("\n"));
            result.push(`[L${Math.max(next, start)}–L${end} unchanged since ${id}]`);
            next = end + 1;
        }
        if (next === 1) return;
        if (next <= lines.length) result.push(lines.slice(next - 1).join("\n"));
        return result.join("\n");
    }
}
