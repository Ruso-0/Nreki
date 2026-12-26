import { readFileSync } from "node:fs";

/** Executed in the audited document by Runtime.evaluate. Returns only counts and small samples. */
export const auditLayout = `(${readFileSync(new URL("../../templates/audit-layout.js", import.meta.url), "utf8")})()`;
