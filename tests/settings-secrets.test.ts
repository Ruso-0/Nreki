/**
 * The secret values of settings, data and documents in what the tools show. `context` hid some of them, in
 * text files only: 74 of 93 usual ways to write one stayed in view, all of them in fast_grep, and JSON was
 * shown as it is. Code the index parses still is: an agent edits the exact line.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { partialNavigation } from "../src/engine/partial-navigation.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleDefinition, handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";
import { SessionOutput } from "../src/session-output.js";
import { HIDDEN_NOTE, shownText } from "../src/utils/settings-secrets.js";
import type { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";

const VALUE = "Qw7e7Rt7yu";
/** `%V` is the secret: it goes, and every other character stays. */
const hidden = (file: string, text: string) => {
    expect(shownText(file, text.replaceAll("%V", VALUE)).slice(), text).toBe(text.replaceAll("%V", "<redacted>"));
};
const same = (file: string, text: string) => expect(shownText(file, text).slice(), text).toBe(text);

describe("settings beside context excerpts", () => {
    const redactSettings = (text: string) => shownText("settings.yml", text).slice();

    it("redacts inline JSON and YAML settings without consuming their neighbors", () => {
        const input = [
            '{"url": "local", "credentials": {"api_key": "sample1, extra", "port": 8080}}',
            "db: {password: abc12345, timeout: 30, token: another5value}",
        ].join("\n");
        expect(redactSettings(input)).toBe([
            '{"url": "local", "credentials": {"api_key": "<redacted>", "port": 8080}}',
            "db: {password: <redacted>, timeout: 30, token: <redacted>}",
        ].join("\n"));
    });

    it("blanks the entire quoted value including spaces, delimiters and escaped quotes", () => {
        expect(redactSettings('password: "sample123 \\"extra\\" # tail, more" # keep')).toBe('password: "<redacted>" # keep');
        expect(redactSettings("token: 'sample;1''s tail'")).toBe("token: '<redacted>'");
        expect(redactSettings('api_key: "sample123 tail\nport: 8080')).toBe('api_key: "<redacted>\nport: 8080');
    });

    it("preserves references, ordinary text, and translations in a flow mapping", () => {
        const input = 'db: {token: "${BOT_TOKEN_2026}", from_secret: AWS_S3_BUCKET, password: "Contraseña", max_tokens: 4096}';
        expect(redactSettings(input)).toBe(input);
    });
});

describe("secret values, in the ways files write them", () => {
    it("YAML and Kubernetes", () => {
        for (const text of [
            "password: %V\nport: 80",
            "environment:\n  - POSTGRES_PASSWORD=%V\n  - PORT=80",
            "env:\n  - name: DB_PASSWORD\n    value: %V\n  - name: LOG_FORMAT\n    value: json2024lines",
            "env:\n  - name: DB_PASSWORD\n    value: \"%V\"",
            "env: [{ name: DB_PASSWORD, value: \"%V\" }, { name: LOG_FORMAT, value: json2024 }]",
            "password: |\n  %V\nport: 80",
            "password: >-\n  %V\nport: 80",
            "password:\n  %V\nport: 80",
            "apiVersion: v1\nkind: Secret\nmetadata:\n  name: base2026\ndata:\n  host: %V\n  user: %V\ntype: Opaque",
            "kind: Secret\nstringData:\n  config.ini: |\n    %V\n---\nkind: ConfigMap\ndata:\n  region: eu2024west",
            "usuario: ana\nclave: %V",
            "ssh_passphrase: %V\nsenha: %V",
        ]) hidden("deploy.yml", text);
        // Digits alone, or few characters, are enough for a password.
        expect(shownText("a.yml", "password: 48151623\ndb_pass: luna42").slice()).toBe("password: <redacted>\ndb_pass: <redacted>");
    });

    it("JSON, which the index parses as code", () => {
        for (const text of [
            '{\n  "clientSecret": "%V",\n  "port": 80\n}',
            '{"db":{"host":"x","password":"%V"},"port":80}',
            '{ "ConnectionStrings": { "Default": "Server=.;User Id=sa;Password=%V;Database=x" } }',
            '{ "environment": [\n    {\n      "name": "DB_PASSWORD",\n      "value": "%V"\n    }\n] }',
            '{ "environment": [{ "value": "%V", "name": "DB_PASSWORD" }] }',
            '{ "scripts": { "start": "API_KEY=%V node ." } }',
            '{\n  "kind": "Secret",\n  "data": {\n    "host": "%V"\n  }\n}',
            '{ "auths": { "ghcr.io": { "auth": "%V" } } }',
        ]) hidden("config.json", text);
    });

    it("TOML, INI, properties, Terraform and XML", () => {
        hidden("a.toml", 'db = { user = "x", password = "%V" }');
        hidden("a.ini", "db_password = %V\nSUNAT_CLAVE_SOL=%V\nDB_PASS=%V");
        hidden("application.properties", "spring.datasource.password=%V\nurl=jdbc:mysql://h/db?user=x&password=%V&ssl=1");
        hidden("application.properties", "spring.datasource.password=${DB_PASSWORD:%V}");
        hidden("main.tf", 'variable "db_password" {\n  type    = string\n  default = "%V"\n}');
        for (const text of [
            "<password>%V</password>", '<password type="plain">%V</password>', '<user name="ana" password="%V"/>', '<add key="DbPassword" value="%V"/>',
            '<entry key="db.password">%V</entry>', '<string name="maps_api_key">%V</string>',
        ]) hidden("a.xml", text);
    });

    it("SQL, whatever the password looks like", () => {
        for (const text of [
            "CREATE USER app WITH PASSWORD '%V';",
            "CREATE USER 'app'@'%' IDENTIFIED BY '%V';",
            "SET PASSWORD FOR 'root'@'localhost' = PASSWORD('%V');",
            "UPDATE users SET password = '%V' WHERE id = 1;",
            "INSERT INTO users (email, password, age) VALUES ('ana@x.com', '%V', 30), ('eva@x.com', '%V', 31);",
        ]) hidden("seed.sql", text);
        expect(shownText("a.sql", "ALTER ROLE app PASSWORD 'onlyletters';").slice()).toBe("ALTER ROLE app PASSWORD '<redacted>';");
    });

    it("commands, Dockerfiles and addresses", () => {
        for (const text of [
            'docker run -e "DB_PASSWORD=%V" image', "cd x && PGPASSWORD=%V psql -h host", "mysql --password=%V -u root", "tool --token %V --verbose",
            "mysqldump -u root -p%V shop", "curl -u ana:%V https://host/x", 'curl -H "Authorization: Bearer %V" x', "curl -H 'X-Api-Key: %V' x",
            'curl -d "{\\"password\\":\\"%V\\"}" x', "curl -d '{\"password\":\"%V\"}' x", '$env:DB_PASSWORD = "%V"', "setx API_KEY %V",
            "url: postgres://ana:%V@host/db", "git clone https://%V:@host/x.git",
        ]) hidden("a.sh", text);
        hidden("Dockerfile", "ENV API_KEY %V\nENV PORT=80 API_KEY=%V");
        hidden("httpd.conf", "SetEnv DB_PASSWORD %V");
        hidden("redis.conf", "requirepass %V");
    });

    it("documents, and the languages the index does not parse", () => {
        for (const text of [
            "Use `password: %V` to sign in", "Password: `%V`", "- **Password:** %V", "| Name | Value |\n|---|---|\n| `API_KEY` | `%V` |", "Contraseña: %V",
        ]) hidden("a.md", text);
        hidden("config.php", "return ['password' => '%V', 'port' => 80];\ndefine('DB_PASSWORD', '%V');\n$x['passwordsalt'] = '%V';");
        hidden("a.rb", "config.secret_key = '%V'\nENV['API_KEY'] = '%V'");
        hidden("A.cs", 'var password = "%V";');
        hidden("build.gradle", 'storePassword "%V"');
    });

    it("a value that hangs from the name", () => {
        hidden("params.json", '{ "adminPassword": { "value": "%V" }, "size": { "value": "large2024x" } }');
        hidden("schema.json", '{ "password": { "type": "string", "default": "%V" } }');
        hidden("a.yml", "adminPassword:\n  description: used by the panel\n  value: %V\nsize: large2024x");
    });

    it("a password of letters alone, where it can be no translation", () => {
        const word = (file: string, text: string) =>
            expect(shownText(file, text.replaceAll("%W", "sunflower")).slice(), text).toBe(text.replaceAll("%W", "<redacted>"));
        word("compose.yml", "environment:\n  POSTGRES_PASSWORD: %W\n  A: ${DB_PASSWORD:-%W}\n  LOG_LEVEL: verbose");
        word("compose.yml", "env:\n  - name: DB_PASSWORD\n    value: %W\n  - name: MODE\n    value: fast");
        word("a.ini", "password = %W\nmode = fast");
        word("Dockerfile", "ENV DB_PASSWORD %W");
        word("wp-config.php", "define('DB_PASSWORD', '%W');");
        word("A.cs", 'var cs = "Server=.;User Id=sa;Password=%W;Database=x";\nvar c = new NetworkCredential("ana", "%W");');
        word("a.ps1", 'ConvertTo-SecureString "%W" -AsPlainText -Force');
        word("a.sh", [
            "docker login -u ana -p %W ghcr.io", "mongodump -h x -u ana -p %W", "sqlcmd -S . -U sa -P %W", "redis-cli -a %W ping", "mysql -u root -p%W shop",
            'curl "https://host.example/v2/x" -H "A: true" -u "ana:%W"', "echo machine host login ana password %W > x",
        ].join("\n"));
    });

    it("tokens and keys that show by their shape, whatever they are called", () => {
        const letters = "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1fG3hI5jK7lM9nO1pQ3r";
        // Written in two parts: a scanner of secrets would stop the push of a whole one.
        for (const [prefix, rest] of [
            ["glpat-", letters.slice(0, 20)], ["hf_", letters.slice(0, 34)], ["GOCSPX-", letters.slice(0, 28)], ["dckr_pat_", letters.slice(0, 27)],
            ["whsec_", letters.slice(0, 32)], ["shpat_", "0123456789abcdef".repeat(2)], ["AGE-SECRET-KEY-1", letters.toUpperCase().slice(0, 58)],
            ["712345678:", `A${letters.slice(0, 34)}`], ["APP_USR-", `1234567890123456-122226-${"0123456789abcdef".repeat(2)}-123456789`],
            ["LS0tLS1CRUdJTiBSU0Eg", `UFJJVkFURSBLRVktLS0tLQ${letters}`], ["$2y$10$", letters.slice(0, 53)],
            ["$apr1$", `abcdefgh$${letters.slice(0, 22)}`], ["pbkdf2_sha256$", `600000$abc123$${letters.slice(0, 43)}=`],
        ]) expect(shownText("a.yml", `x: ${prefix}${rest}\n`).slice(), prefix).toBe("x: <redacted>\n");
        expect(shownText("a.sh", `curl https://api.telegram.org/bot712345678:A${letters.slice(0, 34)}/sendMessage`).slice()).toBe("curl https://api.telegram.org/bot<redacted>/sendMessage");
        // A long value made by a machine, under a name that says little.
        for (const line of ["  key: %V", "php artisan env:encrypt --key=%V", "sse_c_key: '%V'"]) {
            expect(shownText("a.yml", line.replace("%V", letters.slice(0, 40))).slice()).toBe(line.replace("%V", "<redacted>"));
        }
        const key = `tls: |\n  -----BEGIN ${"PRIVATE"} KEY-----\n  MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n  -----END ${"PRIVATE"} KEY-----\nport: 80`;
        expect(shownText("a.yml", key).slice()).toBe("tls: |\n  <redacted>\nport: 80");
        // Without its header, up to the last of its lines.
        const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
        expect(shownText("a.txt", `pay:\n${line}\n${letters}\n${letters.slice(0, 22)}==\nspring_datasource_url: x`).slice()).toBe("pay:\n<redacted>\nspring_datasource_url: x");
    });
});

describe("what is no secret stays as it is", () => {
    it("references, templates and paths", () => {
        for (const text of [
            "password: ${DB_PASSWORD_2}", "password: {{ .Values.password1234 }}", 'password: "{{ vault_password_1 }}"', "api_key: YOUR_API_KEY", "password: *shared_2026",
            "token: ${{ secrets.NPM_TOKEN_2 }}\nkey: node-20-cache2026", "private_key: ./certs/server2026.key", "private_key: /etc/ssl/private/server2026.pem",
            "secret: arn:aws:secretsmanager:us-east-1:123456789012:secret:db", "POSTGRES_PASSWORD_FILE: /run/secrets/db2026", "secretName: app-tls-2026",
            "env:\n  - name: DB_PASSWORD\n    valueFrom:\n      secretKeyRef:\n        name: db-secret-01\n        key: password01",
            "secrets:\n  db_password:\n    file: ./secrets/db2026.txt", "kind: Secret\ndata:\n  password: {{ .Values.password | b64enc }}",
        ]) same("a.yml", text);
        same("main.tf", "password = var.db_password_v2\nvalue = random_bytes.jwt_secret.base64");
        same("a.sh", 'mysql --password=$MYSQL_PASSWORD1 -u root\npwd=$(pwd)\ncurl -H "Authorization: Bearer $TOKEN_2024" x\nkSecret="AWS4$AWS_SECRET_ACCESS_KEY"');
        same("a.md", "`--token <token>`, `Authorization: Bearer <token>`, `password: <your password>`, `connect(password=password.result, token=db_token)`");
        same("a.sh", 'A="${DB_PASSWORD:-$(read_it DB_PASSWORD)}"\nB=${DB_PASSWORD:?missing}\nC=${DB_PASSWORD:0:4}\nD=${DB_PASSWORD:-${OTHER_PASSWORD}}');
        same("a.conf", "password = %{ldap:userPassword}\npassword = %(db_pass)s\npasswd: files systemd");
        same("a.lua", 'header("Authorization", "Basic " .. encode(req.user .. ":" .. req.password))');
        same("A.cs", 'var a = "password=" + user2.pass1 + "&x=1";\nvar b = "x?token="+user2.token256+"&y";');
        same("a.php", '$url = "x?token=" . $token256 . "&y=1";\n$dsn = "mysql:password=" . getenv("DB_PASS_1");');
        same("secret.yaml", "kind: Secret\ndata:\n  user-{{ $i }}: {{ $e.name | b64enc }}\n  password: {{ $e.value | b64enc }}");
    });

    it("commands with the same options, and certificates", () => {
        same("a.sh", 'docker run -p 8080:80 image\ndocker login -u ana -p $TOKEN\ncurl "https://host.example/v2/597996" -H "A: true" -u "admin:password"');
        same("a.txt", `-----BEGIN ${"CERTIFICATE"}-----\nMIIBfTCCASKgAwIBAgIRAMAZttlRlkcuSun0yV0z4RwwCgYIKoZIzj0EAwIwHDEa\n-----END ${"CERTIFICATE"}-----`);
    });

    it("types, limits, rules and queries", () => {
        same("a.yml", "max_tokens: 4096\ntoken_type: bearer2023\npassword: varchar(255)\ntokenizer: cl100k_base\ntokens: [a1b2c3d4, b2c3d4e5]");
        same("schema.json", '{"password": "^(?=.*[A-Z])(?=.*[0-9]).{8,64}$", "token": "https://oauth2.googleapis.com/token"}');
        same("a.sql", "CREATE TABLE users (password VARCHAR(255) NOT NULL, api_key CHAR(64));\nSELECT password FROM users WHERE id = 12345678 AND token = :token12345;");
        same("a.php", "return ['password' => 'required|string|min:8|max:255', 'token' => Str::random(10)];\n$password = $_POST['password1'];");
        same("a.toml", "regex = '''(?i)(?:key|api|token|secret2024x|password)(?:[0-9a-z\\-_]{8,40})'''");
        same("nginx.conf", "fastcgi_pass unix:/var/run/php/php8.3-fpm.sock;\nuwsgi_pass 127.0.0.1:3031;\nproxy_pass backend2024;");
        same("a.sh", "pass=0\npass=$((pass+1))\nPASS=12\nopenssl pkey -passin pass:2>/dev/null");
        same("a.yml", "- ORACLE_RANDOM_PASSWORD=yes\n- MYSQL_PASSWORD=xxx");
    });

    it("words: translations, tables and prose", () => {
        same("es.json", '{"password": "Debe tener al menos 8 caracteres", "forgot_password": "Olvidaste tu clave", "clave": "PROD-2024-001"}');
        same("es.yml", 'password: Contraseña\ntoken: "Usa una clave de 256-bit para firmar"\nresalta: Salta2024Norte');
        same("es.json", '{"CONFIRM_PASSWORD": "Confirmar", "NEW_PASSWORD": "Escribe la nueva", "WRONG_PASSWORD": "auth/wrong-password"}');
        same("ja.yml", "password: 少なくとも8文字は入力してください\ntfa_secret: 2FA（双因素身份验证）");
        same("a.md", "| `token` | `string` | Expires in 24 hours |\n\nThe token lasts 24 hours and the password reset expires in 30 minutes. Keep the login and password for later.");
    });

    it("names that are not those of a secret, and code", () => {
        const publicKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6";
        same("a.yml", `key: 7RwVrquB5dPmfbrI1rcWy\ncacheKey: v2-npm-MyVeryLongCamelCaseSettingNameNumber2\npublicKey: ${publicKey}\npubkey: ${publicKey}\nhost_key: ${publicKey}`);
        same("a.sh", "gpg --recv-keys B42F6819007F00F88E364FD4036A9C25BF357DD4");
        same("a.yml", "kind: ConfigMap\ndata:\n  user: UXdFclR5\n---\nkind: SecretStore\ndata:\n  region: us-east-1");
        for (const file of ["a.ts", "a.py", "a.go", "a.css"]) same(file, `password = "${VALUE}"`);
    });
});

describe("a part of a file", () => {
    it("shows what a slice cuts through as hidden, and says whether one left a value out", () => {
        const text = `port: 80\npassword: ${VALUE}\nuser: ana\n`, at = text.indexOf(VALUE), file = shownText("a.yml", text);
        expect(file.slice(0, at)).toBe("port: 80\npassword: ");
        expect(file.hid).toBe(false);
        expect(file.slice(at + 3, at + 5)).toBe("<redacted>");
        expect(file.slice(at + 3)).toBe("<redacted>\nuser: ana\n");
        expect(file.hid).toBe(true);
    });

    it("is judged with the rest of the file, also where a long one is cut to be read", () => {
        const pod = '{\n  "kind": "Secret",\n  "data": {\n    "host": "UXdFclR5"\n  }\n}\n';
        expect(shownText("a.json", pod).hideIn('"data": {\n    "host": "UXdFclR5"\n  }')).toBe('"data": {\n    "host": "<redacted>"\n  }');
        expect(shownText("a.json", pod).hideIn('4 |     "host": "UXdFclR5" // …')).toBe('4 |     "host": "<redacted>" // …');
        for (let shift = -30; shift <= 30; shift++) {
            const before = "a: b\n".repeat(6_552).padEnd(32_768 + shift, "#"), file = shownText("a.yml", `${before}\npassword: ${VALUE}\nport: 80\n`);
            expect(file.slice().slice(before.length), String(shift)).toBe("\npassword: <redacted>\nport: 80\n");
        }
    });

    it("takes a time in proportion to its length, whatever it holds", () => {
        const n = 100_000;
        for (const unit of [
            "a", " ", ",", "{", "secret_", "secret ", "- ", ",a.b-c_d", "a://", "| password ", "<password ", "password:\n  a b\n", "create user password ", "curl a -u ", "mysql a -p ",
            '"name":"DB_PASSWORD",', 'variable "password" { a ', '"password": { a ', "machine a login b ", "redis-cli a ", "docker login ", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n", `-----BEGIN ${"PRIVATE"} KEY-----\n`, "insert into t (password) values (", "kind: Secret\ndata:\n",
        ]) {
            const text = unit.repeat(Math.ceil(n / unit.length)), started = performance.now();
            shownText("a.yml", text).slice();
            expect(performance.now() - started, unit).toBeLessThan(700);
        }
    });
});

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

async function project(files: Record<string, string>) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-settings-secrets-")));
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => { engine.shutdown(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
    await engine.ensureIndexed();
    const registerFocusedSymbols = vi.fn<CognitiveEnforcer["registerFocusedSymbols"]>(), registerRawRead = vi.fn<CognitiveEnforcer["registerRawRead"]>();
    const deps = { engine, sessionOutput: new SessionOutput(), enforcer: { registerFocusedSymbols, registerRawRead } } as unknown as RouterDependencies;
    const handlers = { context: handleContext, fast_grep: handleFastGrep, search: handleSearch, definition: handleDefinition };
    const ask = async (action: keyof typeof handlers, params: Partial<NavigateParams>) =>
        (await handlers[action]({ action, ...params }, deps)).content.map(c => c.text).join("\n");
    /** The names of `file` that count as read after the questions so far. */
    const read = (file: string) => registerFocusedSymbols.mock.calls.filter(([f]) => f.replace(/\\/g, "/").endsWith(file)).flatMap(([, names]) => names);
    return { root, ask, read, registerRawRead };
}

const settings = {
    "config/app.yml": `# landmark\nport: 8080\npassword: ${VALUE}\nmode: fast\n`,
    "config/app.json": `{\n  "landmark": 1,\n  "database": {\n    "port": 8080,\n    "password": "${VALUE}"\n  }\n}\n`,
    "config/open.json": '{\n  "listener": {\n    "port": 9090\n  }\n}\n',
    "src/app.ts": `export const landmark = 1;\nexport const password = "${VALUE}";\n`,
};

describe("what the tools show", () => {
    it("fast_grep: the lines, their neighbours and the values it groups", async () => {
        const { ask } = await project(settings);
        const lines = await ask("fast_grep", { query: "password" });
        expect(lines).toContain("config/app.yml :: <text> (L3): password: <redacted>");
        expect(lines).toContain('(L5): "password": "<redacted>"');
        // The code is shown as it is, and the note comes once.
        expect(lines).toContain(`(L2): export const password = "${VALUE}";`);
        expect(lines.split(HIDDEN_NOTE)).toHaveLength(2);

        const near = await ask("fast_grep", { query: "landmark", path: "config", context_lines: 4 });
        expect(near).toContain("  L2 | port: 8080\n  L3 | password: <redacted>\n  L4 | mode: fast");
        expect(near).toContain('  L5 |     "password": "<redacted>"\n  L6 |   }');
        expect(near).not.toContain(VALUE);

        const values = await ask("fast_grep", { query: "password.*", regex: true, path: "config", group_by: "match" });
        expect(values).toContain('"password: <redacted>" — 1×');
        expect(values).toContain(HIDDEN_NOTE);
        expect(values).not.toContain(VALUE);

        expect(await ask("fast_grep", { query: "8080" })).not.toContain("<redacted>");
    });

    it("fast_grep: a line that several files repeat", async () => {
        const text = settings["config/app.yml"], { ask } = await project({ "a/x.yml": text, "b/x.yml": text, "c/x.yml": text });
        const answer = await ask("fast_grep", { query: "password" });
        expect(answer).toContain("[3× same line] password: <redacted> — a/x.yml L3; b/x.yml L3; c/x.yml L3");
        expect(answer).toContain(HIDDEN_NOTE);
        expect(answer).not.toContain(VALUE);
    });

    it("fast_grep: a match far along a long line", async () => {
        const wide = `{"a":"${"x".repeat(300)}","password":"${VALUE}","landmark":1,"b":"${"y".repeat(300)}"}\n`;
        const { ask } = await project({ "config/wide.json": wide });
        const text = await ask("fast_grep", { query: "landmark" });
        expect(text).toContain('","password":"<redacted>","landmark":1,"b":"yyy');
        expect(text).not.toContain(VALUE);
    });

    it("fast_grep: a private key keeps its line numbers", async () => {
        const body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", "VJTUt9Us8cKjMzEfYyjiWA4R4k0bN5rVv2sCkUeN8PqLx3dTz1Aa"];
        const { ask } = await project({ "tls.yml": `# landmark\ntls: |\n  -----BEGIN ${"PRIVATE"} KEY-----\n  ${body.join("\n  ")}\n  -----END ${"PRIVATE"} KEY-----\nport: 80\n` });
        const text = await ask("fast_grep", { query: "landmark", context_lines: 7 });
        expect(text).toContain("  L3 |   <redacted>\n  L4 | <redacted>\n  L5 | <redacted>\n  L6 | <redacted>\n  L7 | port: 80");
        for (const line of body) expect(text).not.toContain(line.slice(0, 20));
    });

    it("answers given while the index is being built", async () => {
        const { root } = await project(settings);
        const [text] = await partialNavigation(root, [], [".json"], [path.join(root, "config/app.json")], [], { terms: ["landmark"], contextLines: 4 }, Date.now() + 2_000);
        expect(text).toContain('"password": "<redacted>"');
        expect(text).not.toContain(VALUE);
    });

    it("context, with terms and without, and what counts as read after it", async () => {
        const { ask, read, registerRawRead } = await project(settings);
        const asked = await ask("context", { query: "the app starts in the wrong mode", terms: ["mode: fast"], path: "config" });
        expect(asked).toContain(`port: 8080\npassword: <redacted>\nmode: fast\n\`\`\`\n${HIDDEN_NOTE}`);

        const named = await ask("context", { query: "change the database settings", path: "config/app.json" });
        expect(named).toContain('"port": 8080,\n    "password": "<redacted>"');
        expect(named).toContain(HIDDEN_NOTE);
        expect(named).not.toContain("whole file");
        expect(named).not.toContain("Read receipt");
        expect(read("config/app.json")).toEqual([]);

        const open = await ask("context", { query: "change the listener settings", path: "config/open.json" });
        expect(open).toContain('"port": 9090');
        expect(open).not.toContain("<redacted>");
        expect(read("config/open.json").length + registerRawRead.mock.calls.length).toBeGreaterThan(0);
        for (const text of [asked, named]) expect(text).not.toContain(VALUE);
    });

    it("search and definition", async () => {
        const { ask, read } = await project({ ...settings, "config/cache.json": `{ "cache": { "password": "${VALUE}", "port": 8081 } }\n` });
        for (const [action, params] of [
            ["search", { query: "cache" }], ["search", { query: "database", include_raw: true }], ["definition", { symbol: "database" }],
        ] as const) {
            const text = await ask(action, { ...params, path: "config" });
            expect(text, action).toContain('"password": "<redacted>"');
            expect(text, action).toContain(HIDDEN_NOTE);
            expect(text, action).not.toContain(VALUE);
        }
        expect(read("config/app.json")).toEqual([]);
        await ask("definition", { symbol: "listener" });
        expect(read("config/open.json")).toEqual(["listener"]);
    });
});
