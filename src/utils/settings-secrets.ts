/**
 * settings-secrets.ts - the secret values of settings, data and documents, blanked where an answer
 * shows their lines (context, fast_grep, search, definition).
 *
 * An agent that looks for a port or for the name of a variable gets the lines beside it, passwords
 * included, and they stay in its conversation. A value goes when its name says secret and it looks
 * like one, when the syntax leaves no doubt (`IDENTIFIED BY '…'`, `ana:…@host`) or by its shape alone
 * (`ghp_…`, a private key). Names, references (`${DB_PASSWORD}`), paths and translations stay.
 *
 * Code the index parses is shown as it is, since an agent edits the exact line, and so is a file it
 * asks to read. This keeps secrets out of answers about something else; it is no access control.
 */
import path from "node:path";
import { TOKEN_SHAPES } from "./imports.js";
import { DEFAULT_EXTENSIONS } from "./project-filter.js";

type Range = [from: number, to: number];
/** In a program a bare value is an expression, so only its quoted literals are judged. Nobody writes a translation in an INI file. */
type Kind = "settings" | "ini" | "program";

const PROGRAMS: ReadonlySet<string> = new Set([
    ".vue", ".svelte", ".astro", ".scss", ".sass", ".less", ".gradle", ".graphql", ".gql", ".proto", ".prisma",
    ".rb", ".php", ".swift", ".lua", ".r", ".pl", ".scala", ".dart", ".cs", ".fs", ".vb", ".ex", ".exs", ".erl",
    ".hs", ".ml", ".clj", ".zig", ".nim", ".jl", ".groovy", ".m", ".mm", ".cmake", ".nix",
]);

/** What `file` holds, or null for the code the index parses (JSON is data). */
function kindOf(file: string): Kind | null {
    const ext = path.extname(file).toLowerCase();
    if (ext !== ".json" && DEFAULT_EXTENSIONS.includes(ext)) return null;
    return PROGRAMS.has(ext) ? "program" : /^\.(?:ini|conf|cfg|cnf|toml|tfvars)$/.test(ext) ? "ini" : "settings";
}

// ─── Names ──────────────────────────────────────────────────────────

/** A part of a name that may hold a secret. The whole run of name characters around it is judged once. */
const HINT = /pass|pwd|secret|token|credential|key|salt|masterauth|contrase[nñ]a|clave|senha/gi;
/** How the name of a secret ends: DB_PASSWORD, smtpPass, clientSecret, X-Api-Key, SECRET_KEY_BASE, claveSol. */
const SECRET_NAME = /(?:passw(?:or[dt]|d)|passphrase|passcode|pwd|secret|token|credential|secret_key_base|masterauth|contrase[nñ]a|senha|mot_?de_?passe|(?:api|app|access|account|private|secret|signing|encryption|master|role|shared|preshared|auth|logged_in|nonce|jwt|hmac)[_-]?key|(?:^|[_.-]|password|auth|hash|secret)salt|clave[_-]?(?:de[_-]?)?(?:sol|secreta|privada|acceso|api)|(?:sol|db|bd|smtp|admin|correo|usuario|certificado)[_-]?clave|(?:^|[_.-]|db|smtp|mail|user|admin|root|ftp|ssh|redis|mysql|pg|store|key|require)pass)$/i;
const PASSWORD = /pass|pwd|contrase|masterauth|senha/i;
/** `POSTGRES_PASSWORD`, of an environment. */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
/** A name that may also be that of an identifier, so its value has to look like nothing else: `--key=…`, `sse_c_key`, `clave: …`. */
const VAGUE_NAME = /(?<!(?:pub(?:lic)?|publishable|site|host|authorized|recv)[_-]?)keys?$|(?:^|[_.-])clave$/i;
const NAME_CHAR = /[\w.-]/;

/** The names of secrets in `text`, with where each starts and ends. */
function* secretNames(text: string): Generator<{ name: string; start: number; end: number }, void, void> {
    let done = 0;
    for (const m of text.matchAll(HINT)) {
        if (m.index < done) continue;
        let start = m.index, end = start + m[0].length;
        while (start > done && NAME_CHAR.test(text[start - 1])) start--;
        while (end < text.length && NAME_CHAR.test(text[end])) end++;
        done = end;
        while (text[end - 1] === "." || text[end - 1] === "-") end--;
        const name = text.slice(Math.max(start, end - 80), end);
        if (SECRET_NAME.test(name) || VAGUE_NAME.test(name)) yield { name, start, end };
    }
}

// ─── From a name to its value ───────────────────────────────────────
// Read from where the name ends (sticky) or up to where it starts.

/** `password: `, `"password": `, `PASSWORD=`, `'API_KEY'] = `, `'password' => `, `**Password:** `, `\"password\":`. */
const ASSIGNED = /\\?["'`]?\]?\*{0,2}[ \t]*(?::=?|={1,3}>?)\*{0,2}[ \t]*(?:N(?='))?/y;
/** `PASSWORD 'x'`, `PASSWORD('x')`, `storePassword "x"`. */
const THEN_LITERAL = /[ \t]*(?:\([ \t]*|[ \t])(?=["'])/y;
/** `define('DB_PASSWORD', 'x')`, `["--password", "x"]`. */
const NEXT_ARGUMENT = /["'][ \t]*,[ \t]*(?=["'])/y;
const SETTER = /\b(?:define|set|put|add|header|append)\w*\([ \t]*["']$/i;
/** `<password>x<`, `<password type="…">x<`, `<password value="x"/>`. */
const ELEMENT = /(?:[ \t][^<>\r\n]{0,200}?\bvalue[ \t]*=[ \t]*(?=["'])|(?:[ \t][^<>\r\n]*)?>)/y;
/** `<entry key="db.password">x<`. */
const NAMED_ELEMENT = /["'][^<>\r\n]{0,200}>/y;
/** `name: DB_PASSWORD⏎ value: x`, `"name": "DB_PASSWORD", "value": "x"`, `key="DbPassword" value="x"`; never into the next pair. */
const PAIRED = /\\?["']?(?:(?!\b(?:name|key|id)\b)[^{}<>]){0,200}?\b(?:parameter)?value\\?["']?[ \t]*[:=][ \t]*/iy;
const PAIR_NAME = /\b(?:name|key|id|variable|parameterkey)\\?["']?[ \t]*[:=][ \t]*\\?["']?$/i;
/** `"value": "x", "name": "DB_PASSWORD"`, up to the name. */
const PAIR_BEFORE = /\bvalue["']?[ \t]*[:=][ \t]*(["']?)([^\s"',]+)\1[,\s]{1,20}["']?(?:name|key)["']?[ \t]*[:=][ \t]*["']?$/i;
/** `"adminPassword": { "value": "x" }`, `variable "db_password" { type = string⏎ default = "x" }`. */
const NESTED = /["']?[ \t]*[:=]?\s*\{[^{}]{0,600}?\b(?:value|default(?:value)?)["']?[ \t]*[:=][ \t]*/iy;
/** `| DB_PASSWORD | x |`, not the alternatives of a pattern (`key|token|secret`). */
const CELL = /(?:^[ \t>]*|[ \t])\|[ \t`*]*$/;
const NEXT_CELL = /[`*]*[ \t]*\|[ \t]*/y;
/** `ENV API_KEY x`, `requirepass x`: a line that holds nothing else. */
const DIRECTIVE = /^[ \t]*(?:(?:env|arg|setx?|setenv|export|fastcgi_param)[ \t]+)?$/i;
const ALONE = /[ \t]+(?=\S+[ \t]*;?[ \t]*(?:\r?\n|$))/y;
/** `fastcgi_pass 127.0.0.1:9000;` says where nginx sends a request. */
const NGINX = /^(?:fastcgi|proxy|uwsgi|scgi|grpc|memcached)_pass$/;
const SPACES = /[ \t]+/y;
/** `password: |`, `password: >-` or `password:`, with its text on the lines below. */
const BLOCK_START = /["']?[ \t]*:[ \t]*(?:[|>][+-]?\d?[+-]?)?[ \t]*(?:#[^\r\n]*)?\r?\n/y;
/** `ALTER ROLE app PASSWORD`, `UPDATE users SET password`: up to the name. */
const PASSWORD_STATEMENT = /\b(?:create|alter)\s+(?:user|role|login|group)\b[^;]*$|\bset\s+(?:password\b[^;]*)?$/i;

/** One pass over the text for all of them. */
const anyOf = (...patterns: RegExp[]): RegExp => new RegExp(patterns.map(p => p.source).join("|"), "gi");
/** `https://ana:x@host`, from its `://`. */
const ADDRESS = /:\/\/[^\s:/?#@"'`<>]*:(?=[^\s/?#"'`<>]*@)/g;
/** Syntax that leads to a password without naming it, whatever the password looks like. */
const PASSWORD_NEXT = anyOf(
    /\bidentified(?:[ \t]+with[ \t]+\S+)?[ \t]+by[ \t]+(?:password[ \t]+)?(?=["'])/,
    /\b(?:create|alter)[ \t]+user\b[^;\r\n]{1,200}?\bidentified[ \t]+by[ \t]+/,
    /\bsshpass[ \t]+-p[ \t]*/,
    /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\r\n|;&]{0,200}?[ \t]-p(?=[^\s=])/,
    /\bcurl\b[^\r\n|;&]{0,300}?[ \t](?:-u|--user)[ \t=]+["']?[^\s:"']{1,64}:/,
    /\b(?:(?:docker|podman)[ \t]+login|mongo(?:sh|dump|restore|import|export)?|sqlcmd|bcp)\b[^\r\n|;&]{0,200}?[ \t]-p[ \t=]+/,
    /\bredis-cli\b[^\r\n|;&]{0,200}?[ \t]-a[ \t]+/,
    // `.netrc`, PowerShell and .NET.
    /\b(?:machine[ \t]+\S+|default)[ \t]+login[ \t]+\S+[ \t]+password[ \t]+/,
    /\bConvertTo-SecureString[ \t]+(?:-String[ \t]+)?(?=["'])/,
    /\bNetworkCredential\([ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*')[ \t]*,[ \t]*(?=["'])/,
);
/** Syntax that leads to a credential, or to something else. */
const CREDENTIAL_NEXT = anyOf(
    // Not `"Bearer " + token`: the quote there closes.
    /\bauthorization\\?["']?[ \t]*(?:[:,]|=>?)[ \t]*\\?["'`]?(?:(?:bearer|basic|token|apikey|digest|bot|[\w-]+-hmac-sha\d+)[ \t]+(?!["'`]))?/,
    /["'`](?:bearer|basic|token)[ \t]+(?!["'`])/,
    // `"auth": "dXNlcjpwYXNz"` of Docker, `_auth=…` of npm.
    /(?:"auth"[ \t]*:|\b_auth[ \t]*=)[ \t]*/,
    /[?&](?:sig|signature|x-amz-signature)=/,
);

// ─── Values ─────────────────────────────────────────────────────────

/** A quoted literal (also `\"…\"`, inside another one), up to its closing quote or the end of the line. */
const QUOTED = /("""|''')([\s\S]{0,4000}?)\1|(\\["'])((?:(?!\3)[^\r\n])*)|(")((?:\\.|[^"\\\r\n])*)|(')((?:''|\\.|[^'\\\r\n])*)|(`)([^`\r\n]*)/y;
/** A bare word. A comma, semicolon or ampersand is part of it unless a space or another setting follows, and a quote if the word goes on. */
const BARE = /(?:[^\s"'`<,;&]|["'](?=\w)|,(?!\s|$|["'{]?[\w.-]+["']?[ \t]*[:=])|;(?!\s|$|[\w .-]+=)|&(?!(?:amp;)?[\w.-]+=))+/y;
/** `${DB_PASSWORD:-x}`, `${DB_PASSWORD:x}`: the value is the default. Not `${DB_PASSWORD:?missing}` nor `${DB_PASSWORD:0:4}`. */
const DEFAULT = /:?[-=]|:(?![?+ ]|-?\d{1,3}[:}])/y;
const WITH_DEFAULT = new RegExp(`^\\$\\{[\\w.]+(?:${DEFAULT.source})([^$\{}]+)\\}?$`);

/** A reference to a secret kept elsewhere, an address, a template or a pattern: not the secret. */
const REFERENCE = /^(?:[$<{(^]|#\{|\d?>|\\[([$dws]|%\w+%|%[({]\w|%[sdv]\b|arn:|projects\/|vault:|ENC\[|[a-z][\w+.-]*:\/\/|(?:process|env|os|var|local|data|module|secrets?|vars|config|settings|self|this|req|request|user|options|props|ctx|context|params|args|state|form)\.[a-z_])/i;
/** `*anchor`, `:parameter`, `!Ref`, `createToken(…)`, `Str::random(…)`. */
const BARE_REFERENCE = /^[*&!@:[]|^[a-z_$](?:[\w$.]|::|->)*\(/i;
/** `db_password`, `dbPassword`: the name of another variable. */
const ENDS_IN_ONE = /(?:_|[a-z](?=[A-Z]))(?:[Pp]assword|PASSWORD|[Pp]asswd|PASSWD|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Kk]ey|KEY)$/;
const PATH = /^(?:\.{1,2}[\\/]|~[\\/]|[A-Za-z]:[\\/]|\/(?:[a-z][\w.-]*\/)+[\w.-]+$)|\.(?:pem|key|crt|cer|p12|pfx|jks|json|ya?ml|txt|env)$/;
/** `varchar(255)`, `sha256`, `required|min:8`. */
const TYPE_OR_RULE = /^[a-z_]+\(\d[\d, ]*\)!?$|^(?:sha-?(?:1|2|3|224|256|384|512)|md-?[45]|(?:hs|rs|es|ps)(?:256|384|512)|aes-?(?:128|192|256)(?:-\w{3})?|rsa-?\d{4}|utf-?(?:8|16|32)|base-?(?:32|58|62|64|85)|argon2(?:id|i|d)?|pbkdf2|ed25519)$|(?:^|\|)(?:required|nullable|sometimes|string|confirmed|(?:min|max):\d+)(?:\||$)/i;
/** The name of the variable that holds a secret (`from_secret: AWS_S3_BUCKET`) or a number in hex. A password may look like either. */
const NAME_OR_NUMBER = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|0x[\da-fA-F]{1,8})$/;
/** What a program fills in: `AWS4$AWS_SECRET_KEY`, `v1-#{token}`. */
const FILLED_IN = /[$#%]\{[^{}]*\}|\{\{[^{}]*\}\}|\$[A-Z]+(?:_[A-Z0-9]+)+/g;
/** What stands for a value in a signature, a form or a manual, a counter (`pass=0`), and a translation (`login.password=Contraseña`). */
const KEYWORD = /^(?:\w|\d{1,3}|x{3,}|yes|no|on|off|true|false|null|none|nil|string|str|text|number|integer|int|bool(?:ean)?|bytes?|object|required|optional|hidden|password|passwd|pass|secret|token|default)$/i;
const TRANSLATION = /^\p{Lu}\p{Ll}+$/u;
/** Sentences of languages that put no spaces between words. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

/** `db_password`, and what a secret's name is part of: `random_password.db.result`, `jwtSecret.base64`. */
const namesOne = (value: string): boolean =>
    /^[A-Za-z_][\w.]*$/.test(value) && (ENDS_IN_ONE.test(value) || (value.includes(".") && value.split(".").some(part => SECRET_NAME.test(part))));

/** What is between two literals: `"password=" + pass1 + "&x"`. */
const JOINS = /^\s*(?:[+&.,)]|\.\.|\|\|)\s|^([+.&]).*\1$/;

const isReference = (value: string, quoted: boolean): boolean =>
    REFERENCE.test(value) || PATH.test(value) || (quoted ? JOINS.test(value) : BARE_REFERENCE.test(value) || namesOne(value));

/** Long and made by a machine: in hex, or in a base64 that goes from small to capital letters and digits all the time, as no name does. */
function looksRandom(value: string): boolean {
    const body = value.replace(/^base64:/, "").replace(/=+$/, "");
    if (body.length < 32 || !/\d/.test(body) || !/[a-z]/i.test(body)) return false;
    return /^(?:[\da-f]+|[\dA-F]+)$/.test(body) ||
        (/^[\w+/-]+$/.test(body) && (body.match(/[a-z](?![a-z])|[A-Z](?![A-Z])|\d(?!\d)/g) ?? []).length >= body.length / 2);
}

/** Letters and digits, long enough. "Al menos 8 caracteres" is a sentence: one of its words must mix them. */
function looksSecret(name: string, value: string, quoted: boolean): boolean {
    const password = PASSWORD.test(name);
    if (isReference(value, quoted) || TYPE_OR_RULE.test(value) || UNSPACED.test(value)) return false;
    if (name && !SECRET_NAME.test(name)) return looksRandom(value) || (/clave$/i.test(name) && /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])\S{8,}$/.test(value));
    value = value.replace(FILLED_IN, "");
    if (value.length < (password ? 6 : 8) || !/\d/.test(value)) return false;
    if (!/\p{L}/u.test(value)) return password && /^\d+$/.test(value);
    if (!password && NAME_OR_NUMBER.test(value)) return false;
    return !/\s/.test(value) || value.split(/\s+/).some(word =>
        word.length >= 6 && /\d/.test(word) && /\p{L}/u.test(word) && !/^\d+-?\p{L}+\W?$/u.test(word));
}

/** Where the syntax says it is a password: any value but a reference, or a word that stands for one (`wrong_password`). */
const surelySecret = (value: string, quoted: boolean): boolean =>
    /[\p{L}\d]/u.test(value) && !isReference(value, quoted) && !KEYWORD.test(value) && !TRANSLATION.test(value) &&
    !UNSPACED.test(value) && !/^[a-z/_-]+[/_-]password$/i.test(value);

function after(pattern: RegExp, text: string, at: number): number {
    pattern.lastIndex = at;
    return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Without the punctuation after it, nor a bracket it did not open. */
function trimmed(word: string): string {
    for (;;) {
        const last = word.at(-1) ?? "", open = last === ")" ? "(" : last === "]" ? "[" : last === "}" ? "{" : "";
        if (!/[)\]}.,:;*|]/.test(last) || (open && word.includes(open))) return word;
        word = word.slice(0, -1);
    }
}

/** The value that starts at `at`, without its quotes; null when there is none, or a bare one that is not allowed. */
function valueAt(text: string, at: number, bare: boolean): { from: number; to: number; quoted: boolean } | null {
    QUOTED.lastIndex = at;
    const literal = QUOTED.exec(text);
    if (literal) {
        const i = [1, 3, 5, 7, 9].find(group => literal[group] !== undefined) ?? 1, from = at + literal[i].length;
        return { from, to: from + literal[i + 1].length, quoted: true };
    }
    if (!bare) return null;
    BARE.lastIndex = at;
    const word = trimmed(BARE.exec(text)?.[0] ?? "");
    return word ? { from: at, to: at + word.length, quoted: false } : null;
}

// ─── Search ─────────────────────────────────────────────────────────

/** The lines from `at` on that are indented deeper than `indent`: where the words of each start, and the words. */
function* linesBelow(text: string, at: number, indent: number): Generator<{ from: number; words: string }, void, void> {
    while (at < text.length) {
        let end = text.indexOf("\n", at);
        if (end === -1) end = text.length;
        const line = text.slice(at, end).trimEnd(), own = line.length - line.trimStart().length;
        if (line && own <= indent) return;
        if (line) yield { from: at + own, words: line.slice(own) };
        at = end + 1;
    }
}

/** The text on the lines below a YAML key, or the `value:` or `default:` there when they hold keys of their own. */
function blockSecrets(name: string, text: string, at: number, indent: number, found: Range[]): void {
    let lines = 0, keys = false;
    for (const { from, words } of linesBelow(text, at, indent)) {
        if (++lines > 60 || words.startsWith("- ")) return;
        const key = /^["']?([\w.-]+)["']?:(?:[ \t]+|$)/.exec(words);
        keys ||= key !== null;
        const value = !keys ? { from, to: from + words.length, quoted: false }
            : key && /^(?:value|default)$/i.test(key[1]) ? valueAt(text, from + key[0].length, true) : null;
        if (value && looksSecret(name, text.slice(value.from, value.to).replace(/^(["'])(.*)\1$/, "$2"), value.quoted)) found.push([value.from, value.to]);
    }
}

const SECRET_KIND = /^[ \t]*(?:- )?["']?kind["']?[ \t]*:[ \t]*["']?Secret["']?[ \t]*,?[ \t]*(?:#.*)?\r?$/gm;
const SECRET_DATA = /^([ \t]*)["']?(?:data|stringData)["']?[ \t]*:[ \t]*\{?[ \t]*(?:#.*)?\r?\n/gm;
const ENTRY = /^["']?(?:[\w.-]|\{\{[^{}]*\}\})+["']?[ \t]*:[ \t]*(?:[|>][+-]?\d?[+-]?[ \t]*$)?/;

/** `kind: Secret`, of Kubernetes: every value under its `data` is one, whatever its name. */
function kubernetesSecrets(text: string, found: Range[]): void {
    if (!text.includes("Secret")) return;
    let done = 0;
    for (const { index } of text.matchAll(SECRET_KIND)) {
        if (index < done) continue;
        // The document that holds it, between two `---`.
        const next = text.indexOf("\n---", index), base = Math.max(done, text.lastIndexOf("\n---", index) + 1);
        done = next === -1 ? text.length : next;
        const doc = text.slice(base, done);
        for (const data of doc.matchAll(SECRET_DATA)) {
            for (const { from, words } of linesBelow(doc, data.index + data[0].length, data[1].length)) {
                if (words.startsWith("#")) continue;
                // `password: x`, or a line of the text of `config: |`.
                const entry = ENTRY.exec(words)?.[0].length;
                const value = entry ? valueAt(doc, from + entry, true) : { from, to: from + words.length, quoted: false };
                if (value && surelySecret(doc.slice(value.from, value.to), value.quoted)) found.push([base + value.from, base + value.to]);
            }
        }
    }
}

/** The values of the settings whose name holds a secret. */
function namedSecrets(text: string, kind: Kind, found: Range[]): void {
    const bare = kind !== "program";
    for (const { name, start, end } of secretNames(text)) {
        const lead = text.slice(Math.max(0, start - 300), start), before = lead.slice(lead.lastIndexOf("\n") + 1);
        const password = PASSWORD.test(name), statement = password && PASSWORD_STATEMENT.test(lead);
        /** `POSTGRES_PASSWORD: sunflower`: a plain word is a password here, and not a translation. */
        const word = password && (kind === "ini" || ENV_NAME.test(name)) ? "word" : false;
        /** Judges the value at `at`; true when there is one, secret or not. `sure`: a password whatever it looks like, or any word. */
        const judge = (at: number, sure: boolean | "word" = false, bareToo = bare): boolean => {
            const value = at === -1 ? null : valueAt(text, at, bareToo);
            if (!value) return false;
            const content = text.slice(value.from, value.to), shown = WITH_DEFAULT.exec(content)?.[1] ?? content;
            if (sure === true || (sure === "word" && !/\s/.test(shown)) ? surelySecret(shown, value.quoted) : looksSecret(name, shown, value.quoted)) {
                const from = value.from + content.lastIndexOf(shown);
                found.push([from, from + shown.length]);
            }
            return true;
        };
        if (PAIR_NAME.test(before)) {
            if (judge(after(PAIRED, text, end), word) || judge(after(NAMED_ELEMENT, text, end), false, true)) continue;
            const back = PAIR_BEFORE.exec(lead);
            if (back && (word ? surelySecret(back[2], back[1] !== "") : looksSecret(name, back[2], back[1] !== ""))) {
                const from = start - back[0].length + back[0].indexOf(back[2], back[0].search(/[:=]/));
                found.push([from, from + back[2].length]);
            }
        }
        const below = bare ? after(BLOCK_START, text, end) : -1;
        if (below !== -1) {
            blockSecrets(name, text, below, before.length - before.trimStart().length, found);
            continue;
        }
        if (before.endsWith("${")) {
            judge(after(DEFAULT, text, end), word, true);
            continue;
        }
        if (judge(after(NESTED, text, end), word)) continue;
        const assigned = after(ASSIGNED, text, end);
        if (assigned !== -1) {
            // `--password=x`, `db.password=x`. In a program, only inside a literal: `"Server=.;Password=x;"`.
            const joined = text[assigned - 1] === "=" && NAME_CHAR.test(text[assigned - 2]) && (bare || /[;?&"'`][ \t]*$/.test(before));
            // `passwd: files systemd` of nsswitch.conf is a list.
            const list = kind === "ini" && text.slice(end, assigned).includes(":");
            judge(assigned, statement || (joined && password ? "word" : bare && !list && word), bare || joined);
            continue;
        }
        const flag = name.startsWith("-");
        if (/<(?:[\w-]+:)?$/.test(before) && judge(after(ELEMENT, text, end), false, true)) continue;
        if (judge(after(THEN_LITERAL, text, end), statement || (bare && word), false)) continue;
        if ((flag || SETTER.test(before)) && judge(after(NEXT_ARGUMENT, text, end), word, false)) continue;
        if (!bare) continue;
        if (CELL.test(before) && judge(after(NEXT_CELL, text, end), word)) continue;
        if (flag) judge(after(SPACES, text, end));
        else if (DIRECTIVE.test(before) && !NGINX.test(name)) judge(after(ALONE, text, end), word);
    }
}

const INSERT = /\binsert\s+into\s+[\w."`[\]]+\s*\(([^()]{1,2000})\)\s*values\s*(?=\()/gi;
const FIELD = /\s*(?:N?'((?:''|\\.|[^'\\])*)'|(?:[^,()']|\([^()]*\))*)\s*([,)])/y;
const NEXT_ROW = /\s*,\s*(?=\()/y;

/** `INSERT INTO users (email, password) VALUES ('…', '…'), (…)`: the literals of the columns that hold a secret. */
function insertedSecrets(text: string, found: Range[]): void {
    for (const m of text.matchAll(INSERT)) {
        const secret = m[1].split(",").map(column => SECRET_NAME.test(column.trim().replace(/["`\]]$/, "")));
        if (!secret.includes(true)) continue;
        for (let at = m.index + m[0].length; at !== -1; at = after(NEXT_ROW, text, at)) {
            at++;
            for (let i = 0, close = ""; close !== ")"; i++) {
                FIELD.lastIndex = at;
                const field = FIELD.exec(text);
                if (!field) return;
                if (field[1] && secret[i] && surelySecret(field[1], true)) {
                    const from = at + field[0].indexOf("'") + 1;
                    found.push([from, from + field[1].length]);
                }
                at = FIELD.lastIndex;
                close = field[2];
            }
        }
    }
}

/** A private key, whole, or its first lines when its end is not in the text. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,8000}?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|(?:(?:\\n|\s)*[A-Za-z0-9+/=]{16,})+)/g;
/** A private key without its header. In base64 its bytes start in one of these ways, and those of a certificate or a public key do not. */
const KEY_BYTES = /\b(?:MII[\w+/]{3}IBA(?:DAN|AK[BC])|MIG[\w+/]AgE(?:AMB[AM]G|BBD)|MH[cQ]CAQEEI|MC4CAQAwBQYDK2Vw|b3BlbnNzaC1rZXktdjE)[A-Za-z0-9+/=]{16,}(?:[ \t]*(?:\\n|\r?\n)[ \t]*[A-Za-z0-9+/]{16,}={0,2}(?=[ \t]*(?:["'\\\r\n]|$)))*/g;
/** Password hashes: bcrypt, argon2, crypt, Apache's and Django's. */
const HASH = /\$2[abxy]\$\d\d\$[./A-Za-z0-9]{53}|\$argon2(?:id|i|d)\$[^\s"'`]{20,}|\$(?:[156]|apr1)\$[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{22,86}|\$y\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+\$[./A-Za-z0-9]{40,}|\bpbkdf2_sha\d+\$\d+\$\w+\$[\w+/=]{20,}/g;

/** Where the secret values of `text` are, in order and apart. */
function secretRanges(text: string, kind: Kind): Range[] {
    const found: Range[] = [];
    namedSecrets(text, kind, found);
    if (kind !== "program") {
        insertedSecrets(text, found);
        kubernetesSecrets(text, found);
    }
    for (const lead of [ADDRESS, PASSWORD_NEXT, CREDENTIAL_NEXT]) {
        for (const m of text.matchAll(lead)) {
            const value = valueAt(text, m.index + m[0].length, true);
            if (!value) continue;
            let content = text.slice(value.from, value.to);
            if (lead === ADDRESS) {
                // The password of an address may hold an unencoded "@": the last one before the host closes it.
                content = content.slice(0, content.lastIndexOf("@"));
                // `https://9f8a7b…:x-oauth-basic@host`: the name is the secret.
                const user = m[0].slice(3, -1);
                if (looksSecret("", user, false)) found.push([value.from - 1 - user.length, value.from - 1]);
            }
            if (lead === CREDENTIAL_NEXT ? looksSecret("", content, value.quoted) : surelySecret(content, value.quoted)) found.push([value.from, value.from + content.length]);
        }
    }
    for (const shape of [TOKEN_SHAPES, PRIVATE_KEY, KEY_BYTES, HASH]) {
        for (const m of text.matchAll(shape)) found.push([m.index, m.index + m[0].length]);
    }
    found.sort((a, b) => a[0] - b[0]);
    const apart: Range[] = [];
    for (const [from, to] of found) {
        const last = apart.at(-1);
        if (last && from <= last[1]) last[1] = Math.max(last[1], to);
        else apart.push([from, to]);
    }
    return apart;
}

// ─── What answers show ──────────────────────────────────────────────

/** A long file is judged by stretches, with the text around each, and only those an answer shows. */
const STRETCH = 32_768, AROUND = 8_192;

/** A file's text as answers show it: slices of it, without its secret values. */
export class ShownText {
    /** Did a slice leave a value out? */
    hid = false;
    private readonly judged = new Map<number, Range[]>();

    constructor(readonly text: string, private readonly kind: Kind | null) {}

    slice(from = 0, to = this.text.length): string {
        if (!this.kind) return this.text.slice(from, to);
        let out = "", at = from;
        for (let i = Math.floor(from / STRETCH); i * STRETCH < to; i++) {
            for (const [start, end] of this.stretch(i, this.kind)) {
                // A value across two stretches is in both.
                if (end <= at || start >= to) continue;
                out += `${this.text.slice(at, Math.max(at, start))}<redacted>`;
                at = Math.min(to, end);
                this.hid = true;
            }
        }
        return out + this.text.slice(at, to);
    }

    /** `part` of the text, or something made of its lines (a window, a folded body): what the whole text shows to be secret goes too. */
    hideIn(part: string): string {
        if (!this.kind) return part;
        const at = this.text.indexOf(part);
        if (at !== -1) return this.slice(at, at + part.length);
        let out = new ShownText(part, this.kind).slice();
        for (let i = 0; i * STRETCH < this.text.length; i++) {
            for (const [from, to] of this.stretch(i, this.kind)) if (to - from >= 8) out = out.replaceAll(this.text.slice(from, to), "<redacted>");
        }
        return out;
    }

    private stretch(i: number, kind: Kind): Range[] {
        let ranges = this.judged.get(i);
        if (!ranges) {
            const base = Math.max(0, i * STRETCH - AROUND), text = this.text.slice(base, (i + 1) * STRETCH + AROUND);
            ranges = secretRanges(text, kind)
                .map(([from, to]): Range => [from + base, to + base])
                .filter(([from, to]) => to > i * STRETCH && from < (i + 1) * STRETCH);
            this.judged.set(i, ranges);
        }
        return ranges;
    }
}

export const shownText = (file: string, text: string): ShownText => new ShownText(text, kindOf(file));
/** For a caller that holds a chunk of `file`: the whole of it says more, so it is read, unless it is code. */
export function shownChunk(file: string, chunk: string, readFile: () => string): ShownText {
    const kind = kindOf(file);
    try {
        return new ShownText(kind ? readFile() : chunk, kind);
    } catch {
        return new ShownText(chunk, kind);
    }
}
/** For the end of an answer that left a value out. */
export const HIDDEN_NOTE = "<redacted>: a secret value, hidden here. Read the file if you need it.";
