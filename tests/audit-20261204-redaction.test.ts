/**
 * Audit 2026-12-04 M4: what the optional Voyage index could still send.
 * redactSecrets missed secret names ending in KEY (SERVICE_ROLE_KEY,
 * JWT_SIGNING_KEY), several token shapes and Azure connection-string keys;
 * isSensitivePath missed the usual service-account files, while .json is indexed.
 * Token-shaped values are assembled at run time from obviously fake parts.
 */
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/utils/imports.js";
import { isSensitivePath } from "../src/utils/path-jail.js";
import { VectorIndex } from "../src/search/vector-index.js";
import { NrekiDB } from "../src/database.js";

const CANARY = "c4nary0k";
const fill = (ch: string, n: number): string => ch.repeat(n);

describe("M4: redactSecrets", () => {
    it("blanks the value of a name ending in a secret key, on the same or the next line", () => {
        const cases = [
            `export const SUPABASE_SERVICE_ROLE_KEY = "srk-${CANARY}";`,
            `const JWT_SIGNING_KEY =\n  "jwt-${CANARY}";`,
            `settings.hmacKey = "hm-${CANARY}";`,
            `const serviceRoleKey = prod\n  ? "a-${CANARY}"\n  : "b-${CANARY}";`,
        ];
        for (const code of cases) {
            const out = redactSecrets(code);
            expect(out, code).not.toContain(CANARY);
        }
    });

    it("leaves keys that are not secrets alone", () => {
        const code = [
            "const primaryKey = \"id\";",
            "const cacheKey = \"user:\" + id;",
            "const sortKey = \"createdAt\";",
            "const h = crypto.createHmac(\"sha256\", macKey);",
            "<li key=\"row\">{label}</li>",
        ].join("\n");
        expect(redactSecrets(code)).toBe(code);
    });

    it("blanks JWT, Supabase secret, npm, SendGrid and Slack webhook shapes anywhere", () => {
        const jwt = ["eyJ" + fill("h", 20), "eyJ" + fill("p", 30), fill("s", 43)].join(".");
        const tokens = [
            jwt,
            "sb_" + "secret_" + fill("x", 32),
            "npm_" + fill("N", 36),
            ["SG", fill("g", 22), fill("G", 43)].join("."),
            "https://hooks." + "slack.com/services/T" + fill("0", 8) + "/B" + fill("1", 8) + "/" + fill("w", 24),
        ];
        for (const token of tokens) {
            const code = `fetch(url, { headers: { Authorization: "${token}" } }); // ${token}`;
            const out = redactSecrets(code);
            expect(out, token).not.toContain(token);
            expect(out).toContain("fetch(url");
        }
    });

    it("blanks Azure AccountKey= and SharedAccessKey= in connection strings, keeping the rest", () => {
        const key = fill("K", 40) + "+/" + CANARY + "==";
        const code = [
            `const storage = "DefaultEndpointsProtocol=https;AccountName=demoacct;AccountKey=${key};EndpointSuffix=core.windows.net";`,
            `const bus = "Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${key}";`,
        ].join("\n");
        const out = redactSecrets(code);
        expect(out).not.toContain(CANARY);
        expect(out).toContain("AccountName=demoacct");
        expect(out).toContain("SharedAccessKeyName=RootManageSharedAccessKey");
        expect(out).toContain("EndpointSuffix=core.windows.net");
    });

    it("the text VectorIndex embeds carries none of them", () => {
        const code = `export const SUPABASE_SERVICE_ROLE_KEY =\n  "srk-${CANARY}";\nexport const url = "https://hooks.` +
            `slack.com/services/T${fill("0", 8)}/B${fill("1", 8)}/${CANARY}${fill("w", 16)}";`;
        const index = new VectorIndex(new NrekiDB(), { apiKey: "synthetic-placeholder", model: "voyage-code-4" }, "/offline-repro", { env: {} });
        const embedded = index.embedText({ id: 1, path: "/offline-repro/src/supabase.ts", node_type: "variable", raw_code: code, symbol_name: "SUPABASE_SERVICE_ROLE_KEY", context_comment: "" }) ?? "";
        expect(embedded).toContain("SUPABASE_SERVICE_ROLE_KEY");
        expect(embedded).not.toContain(CANARY);
    });
});

describe("M4: isSensitivePath", () => {
    it("refuses service-account keys and Azure Functions local settings", () => {
        for (const p of [
            "serviceAccountKey.json",
            "config/service-account.json",
            "/repo/keys/my-project-service_account-prod.json",
            "C:\\repo\\secrets\\demo-firebase-adminsdk-ab12c-0123456789.json",
            "api/local.settings.json",
        ]) {
            expect(isSensitivePath(p), p).toBe(true);
        }
    });

    it("still allows ordinary settings and schemas", () => {
        for (const p of [
            "appsettings.json",
            "src/appsettings.Development.json",
            "settings.json",
            "src/services/account.ts",
            "docs/service-accounts.md",
        ]) {
            expect(isSensitivePath(p), p).toBe(false);
        }
    });
});
