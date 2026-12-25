// A module of a build of NREKI, this one or another, with the types of its source, or a module of a node_modules folder.
// import() of a path that the code does not write gives `any`, and the types of dist/ do not say what the private members are.

/**
 * @typedef {{
 *     "@modelcontextprotocol/sdk/dist/esm/client/index.js": typeof import("@modelcontextprotocol/sdk/client/index.js"),
 *     "@modelcontextprotocol/sdk/dist/esm/client/stdio.js": typeof import("@modelcontextprotocol/sdk/client/stdio.js"),
 *     "@modelcontextprotocol/sdk/dist/esm/types.js": typeof import("@modelcontextprotocol/sdk/types.js"),
 *     "database.js": typeof import("../src/database.js"),
 *     "engine.js": typeof import("../src/engine.js"),
 *     "handlers/context-pack.js": typeof import("../src/handlers/context-pack.js"),
 *     "handlers/navigate.js": typeof import("../src/handlers/navigate.js"),
 *     "index.js": typeof import("../src/index.js"),
 *     "init/init-runner.js": typeof import("../src/init/init-runner.js"),
 *     "native/accelerator.js": typeof import("../src/native/accelerator.js"),
 *     "session-output.js": typeof import("../src/session-output.js"),
 *     "utils/logger.js": typeof import("../src/utils/logger.js"),
 *     "utils/regex-worker.js": typeof import("../src/utils/regex-worker.js"),
 *     "utils/safe-read.js": typeof import("../src/utils/safe-read.js"),
 * }} Modules
 */

/**
 * @template {keyof Modules} Name
 * @param {string | URL} dist The folder of the build or of the packages, as a URL that ends in "/", or any file of it.
 * @param {Name} name
 * @returns {Promise<Modules[Name]>}
 */
export const load = (dist, name) => import(new URL(name, dist).href);

/**
 * A variable of the environment that the measurement needs.
 * @param {string} name
 */
export function setting(name) {
    const value = process.env[name];
    if (!value) throw Error("Set " + name + " first");
    return value;
}
