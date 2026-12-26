/**
 * checked-json.ts — the JSON files that the scripts work on.
 *
 * Each script says which shape it needs. The first value without it ends the script with the file, the line and the field,
 * instead of giving figures that mean nothing.
 */
import fs from "node:fs";
import type { z } from "zod";
import { messageOf } from "../src/utils/errors.js";

function checked<T>(text: string, shape: z.ZodType<T>, where: string): T {
    try {
        return shape.parse(JSON.parse(text.trim())); // without the mark that some Windows programs write at the start
    } catch (err) {
        throw new Error(`Malformed JSON at ${where}: ${messageOf(err)}`);
    }
}

export const readJsonAs = <T>(file: string, shape: z.ZodType<T>): T => checked(fs.readFileSync(file, "utf-8"), shape, file);

/** One value per line; empty lines do not count. */
export const readJsonLinesAs = <T>(file: string, shape: z.ZodType<T>): T[] =>
    fs.readFileSync(file, "utf-8").split(/\r?\n/).flatMap((line, i) => line.trim() ? [checked(line, shape, `${file}:${i + 1}`)] : []);
