/** Loaded before the built server: says on its stderr each time that a parser sandbox shuts down. */
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @type {Promise<typeof import("../../src/ast-sandbox.js")>} */
const loaded = import(pathToFileURL(path.join(path.dirname(process.argv[1]), "ast-sandbox.js")).href);
const { AstSandbox } = await loaded;
const { shutdown } = AstSandbox.prototype;
AstSandbox.prototype.shutdown = function () {
    process.stderr.write("[t3-test] sandbox shutdown\n");
    return shutdown.call(this);
};
