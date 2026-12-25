/** suspects-file.ts — the types that eval-type-ledger-accuracy.ts found too many or too few, as it writes them. */
import { z } from "zod";
import { readJsonAs } from "./checked-json.js";

const names = z.array(z.string());

const suspect = z.object({
    file: z.string(),
    symbol: z.string(),
    line: z.number(),
    tsx_consumes: names,
    tsx_produces: names,
    tsc_consumes: names,
    tsc_produces: names,
    spurious_consumes: names,
    spurious_produces: names,
});
export type Suspect = z.infer<typeof suspect>;

const suspectsFile = z.object({ corpus: z.string(), zone: z.string(), total_suspects: z.number(), suspects: z.array(suspect) });

export const readSuspects = (file: string): z.infer<typeof suspectsFile> => readJsonAs(file, suspectsFile);
