/**
 * sql-cells.ts — the cells of the index, each as the type that its column declares. The tables are NREKI's own: a cell of
 * another type means that the file is damaged, and that is said instead of going on as something that it is not.
 */
import type { SqlValue } from "sql.js";

type Cell = SqlValue | undefined;

const damaged = (wanted: string, cell: Cell): Error =>
    new Error(`The index is damaged: ${cell === null || cell === undefined ? "nothing" : `a ${typeof cell}`} where a ${wanted} goes`);

export function textCell(cell: Cell): string {
    if (typeof cell === "string") return cell;
    throw damaged("text", cell);
}

export function numberCell(cell: Cell): number {
    if (typeof cell === "number") return cell;
    throw damaged("number", cell);
}

export function bytesCell(cell: Cell): Uint8Array {
    if (cell instanceof Uint8Array) return cell;
    throw damaged("blob", cell);
}
