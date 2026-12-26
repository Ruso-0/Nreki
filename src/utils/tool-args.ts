/**
 * Readers for tool arguments missing from a tool's input schema. A client has
 * no declared type to convert those to, so they may arrive as text ("true", "3"):
 * fast_grep ignore_case:true was dropped that way (field report 2026-11-30).
 */

import type { Json } from "./json.js";

export const optStr = (v: Json | undefined): string | undefined => (typeof v === "string" ? v : undefined);

export const optNum = (v: Json | undefined): number | undefined => {
    const n = typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

export const optBool = (v: Json | undefined): boolean | undefined => {
    if (typeof v === "boolean") return v;
    const s = typeof v === "string" ? v.trim().toLowerCase() : "";
    return s === "true" ? true : s === "false" ? false : undefined;
};
