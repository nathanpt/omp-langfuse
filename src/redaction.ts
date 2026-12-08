/**
 * Secret + path redaction for everything that leaves the machine.
 *
 * String rules run in order: private key blocks, known token formats, auth schemes, URL
 * credentials, `key: value` / `key=value` assignments (the key is judged by `secretKeyWord`),
 * command flags, then local paths. Every rule tolerates a secret cut by truncation.
 */
import { createHash } from "node:crypto";

export const REDACTED = "[REDACTED_SECRET]";

export interface RedactOptions {
  maxDepth: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxStringLength: number;
}

const DEFAULT_OPTIONS: RedactOptions = {
  maxDepth: 6,
  maxArrayItems: 50,
  maxObjectKeys: 80,
  maxStringLength: 12_000,
};

/** Appended by every truncation in this extension (see `truncate` in utils.ts); a secret cut by one ends right in front of it. */
const TRUNCATED = "... [truncated]";

// ============================================
// Key names
// ============================================

/** Words that name a credential when they end a key, fused forms included (`accesstoken`, `secretkey`). */
const SECRET_SUFFIX =
  /(?:secrets?|token|password|passwd|pwd|passphrase|(?:db|database|smtp|ssh|mysql|ftp)pass|credentials?|cookies?|bearer|jwt|authorization|apikey|(?:api|access|account|storage|private|signing|encryption|secret)key)$/;
/** `auth` names a credential only alone or after the protocol it authenticates — never as a property (`always-auth`). */
const AUTH_CONTEXT =
  /^(?:x|proxy|basic|digest|http|https|db|database|smtp|imap|ssh|mysql|postgres|redis|mongo|mongodb|git|npm|netrc|tls|ssl|kubernetes|docker|registry)$/;
/** `pass` names a password only after what it opens (`smtp_pass`, `db_pass`); bare `PASS=` is a status. */
const PASS_CONTEXT = /^(?:db|database|smtp|imap|ssh|mysql|postgres|redis|mongo|ftp|sftp|vpn|sudo|root|admin|login)$/;
/** A token that is measured, paged or a framework type is not a credential: `timeToFirstToken`, `nextToken`, `CancellationToken`. */
const METRIC_TOKEN = /^(?:first|last|next|previous|prev|per|max|min|time|ttft|latency|cancellation|continuation)$/;
/** `key` needs a modifier that says what it opens: `api_key`, `privateKey`, `account_key`. */
const KEY_MODIFIER =
  /^(?:api|access|account|storage|private|signing|encryption|encrypt|secret|shared|master|license|service|jwt|session|client|admin)$/;
/** A leading word that turns the name into a flag *about* a credential: `isPassword`, `withCredentials`, `useApiKey`. */
const FLAG_WORD =
  /^(?:is|has|have|use|uses|used|using|with|without|no|not|enable|enabled|disable|disabled|allow|allowing|require|required|requires|need|needs|should|can|supports|supported|support|skip|skips|include|includes|exclude|excludes)$/;
/** A trailing version or generic `value` word does not change what a key names. */
const KEY_FILLER = /^(?:v?\d+|value|val|string)$/;
/** Cheap gate before word-splitting a key. */
const KEY_HINT = /secret|token|pass|pwd|api|key|auth|cookie|credential|bearer|jwt/i;

/** Split a key into words across snake, kebab, dotted, camel and letter/digit boundaries. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The credential word a key ends with (`accessToken` → `token`), or undefined for any other key. */
function secretKeyWord(key: string): string | undefined {
  if (!KEY_HINT.test(key)) return undefined;
  const words = keyWords(key);
  while (words.length > 1 && KEY_FILLER.test(words[words.length - 1])) words.pop();
  const last = words[words.length - 1];
  const before = words[words.length - 2];
  // a `public` word marks an identifier (`publicKey`, `publicKeyToken`), never a credential
  if (!last || FLAG_WORD.test(words[0]) || words.includes("public")) return undefined;
  if (last === "token" && before !== undefined && METRIC_TOKEN.test(before)) return undefined;
  const secret =
    SECRET_SUFFIX.test(last) ||
    (last === "auth" && (before === undefined || AUTH_CONTEXT.test(before))) ||
    (last === "pass" && before !== undefined && PASS_CONTEXT.test(before)) ||
    (last === "key" && before !== undefined && KEY_MODIFIER.test(before));
  return secret ? last : undefined;
}

// ============================================
// Value shapes
// ============================================

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
/** A key block cut before its END line (tool output caps, payload truncation). */
const PRIVATE_KEY_CUT = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]+/g;

/** Token formats that carry a secret by shape alone: vendor prefixes, JWTs, webhook URLs. */
const KNOWN_TOKEN = new RegExp(
  `\\b(?:${[
    "sk-(?:ant|proj|or-v1|lf)-[A-Za-z0-9_-]{8,}", // Anthropic, OpenAI projects, OpenRouter, Langfuse
    "sk-[A-Za-z0-9]{20,}", // OpenAI legacy, DeepSeek, Moonshot
    "pk-lf-[A-Za-z0-9_-]+", // Langfuse public key: harmless to hide, costly if the prefix ever hides a secret
    "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}", // Stripe
    "whsec_[A-Za-z0-9]{16,}", // Stripe webhook signatures
    "gh[pousr]_[A-Za-z0-9]{20,}", // GitHub
    "github_pat_[A-Za-z0-9_]{30,}", // GitHub fine-grained
    "glpat-[A-Za-z0-9_-]{16,}", // GitLab
    "npm_[A-Za-z0-9]{30,}", // npm
    "pypi-[A-Za-z0-9_-]{40,}", // PyPI
    "hf_[A-Za-z0-9]{30,}", // Hugging Face
    "gsk_[A-Za-z0-9]{30,}", // Groq
    "xai-[A-Za-z0-9]{20,}", // xAI
    "key-[0-9a-f]{32}", // Mailgun
    "shpat_[0-9a-f]{32}", // Shopify
    "dop_v1_[0-9a-f]{64}", // DigitalOcean
    "AKIA[0-9A-Z]{16}", // AWS access key id
    "AIza[0-9A-Za-z_-]{30,}", // Google API
    "ya29\\.[0-9A-Za-z_-]{20,}", // Google OAuth access token
    "1//[0-9A-Za-z_-]{40,}", // Google OAuth refresh token
    "xox[baprs]-[0-9A-Za-z-]{10,}", // Slack
    "SG\\.[0-9A-Za-z_-]{16,}\\.[0-9A-Za-z_-]{16,}", // SendGrid
    `hooks\\.slack\\.com/services/[^\\s"'?#]+`, // Slack webhooks: the path is the secret
    `discord(?:app)?\\.com/api/webhooks/[^\\s"'?#]+`, // Discord webhooks
    "AGE-SECRET-KEY-1[0-9A-Za-z_-]{20,}", // age
    "[0-9]{8,10}:[0-9A-Za-z_-]{35}", // Telegram bots
    "[0-9a-f]{32}\\.[0-9A-Za-z]{16}", // Zhipu
    "eyJ[0-9A-Za-z_-]{10,}(?:\\.[0-9A-Za-z_-]+){2}", // JWTs
  ].join("|")})`,
  "g",
);
/** A real bearer/Basic credential carries a digit or separator; a prose word after the scheme does not. */
const BEARER = /\bBearer (?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{12,}/g;
const BASIC = /\bBasic (?=[A-Za-z0-9+/=]*[0-9+/])[A-Za-z0-9+/]{16,}={0,2}/g;

/** `scheme://user:password@host`, and the same password cut by truncation (a port is 1-5 digits). */
const USERINFO_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:)([^@\s'"]+)@/g;
const USERINFO_PASSWORD_CUT = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:)(?!\d{1,5}(?:\/|$))([^@\s'"]+)$/;

/** `key`, `sig`, `token` query parameters carry credentials; the generic names only when the value is long enough. */
const QUERY_SECRET = /([?&])([\w.-]*(?:key|sig|signature|token|secret|password|passwd|code)=)([^&\s"'#]+)/g;
const QUERY_GENERIC = /(?:key|code)$/;

/** `mysql -u app -p<password>`: the one short flag whose attached value is a password. */
const MYSQL_PASSWORD = /(\bmysql(?:dump|admin|show|slap)?\b[^\n|;&]*?\s-p)[^\s-][^\s"']*/g;

/** `--password hunter2`, `--api-key abc` (the `=` form is an assignment). */
const FLAG = /(?<![\w-])(--[A-Za-z][\w-]*)(\s+)(["']?)([^\s"']+)/g;

/** `key: value`, `key=value`, `key => value`; key and value may be quoted. */
const ASSIGNMENT = /(?<![\w$.-])(["']?)((?:--?)?[A-Za-z_][\w.-]*?)(\1)(\s*(?:=>|[:=])\s*)(["']?)/g;
/** Characters that may end an unquoted value. */
const VALUE_STOP = /[\s,;&)`\]"']/g;
/** The next assignment starts here: a separator, then an optionally quoted `name:`/`name=`. */
const NEXT_ASSIGNMENT = /[\s(&]{1,4}\(?\[?["']?-{0,2}[A-Za-z_][\w.-]*["']?\s*[:=]/y;
/** Type annotations and literals are not credentials: `token: string`, `password = None`. */
const LITERAL_VALUE =
  /^(?:(?:string|str|number|int|integer|bool|boolean|bytes|float|double|long|char|any|unknown|object|none|null|undefined|true|false|list|dict|map|array|optional|required|readonly|default)|-?\d+\.\d+)$/;
/** Values that only name an auth scheme. */
const SCHEME_WORD = /^(?:basic|digest|bearer|negotiate|ntlm|oauth2?)$/;

const ABSOLUTE_PATH_RE =
  /(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|\/private\/tmp|\/tmp|[A-Za-z]:\\Users\\[^\\\s]+)(?:[^\s"'`]*)/g;

export function hashPath(path: string): string {
  return `[PATH_HASH:${createHash("sha256").update(path).digest("hex").slice(0, 12)}]`;
}

function truncate(value: string, maxStringLength: number): string {
  return value.length > maxStringLength ? `${value.slice(0, maxStringLength)}${TRUNCATED}` : value;
}

/** Index of the quote closing the value opened at `from`, or -1 when a line break or the string ends first. */
function closingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === quote) return i;
    else if (c === "\n") return -1;
  }
  return -1;
}

/** End of an unquoted value: the rest of the line, cut where a separator, a quote or the next assignment starts. */
function unquotedEnd(text: string, from: number, word: string): number {
  if (word === "authorization" || word === "cookie" || word === "cookies") {
    // header material runs to the end of the line, or to the quote embedding it
    const quote = text.indexOf('"', from);
    const line = text.indexOf("\n", from);
    if (quote !== -1 && (quote < line || line === -1)) return quote;
    return line === -1 ? text.length : line;
  }
  const newline = text.indexOf("\n", from);
  const line = newline === -1 ? text.length : newline;
  VALUE_STOP.lastIndex = from;
  for (let stop = VALUE_STOP.exec(text); stop && stop.index < line; stop = VALUE_STOP.exec(text)) {
    // a value an earlier rule already marked: its marker's `]` does not end it
    if (text[stop.index] === "]" && text.startsWith(REDACTED, stop.index + 1 - REDACTED.length)) continue;
    // whitespace and `&` end it only where another assignment or parameter follows
    if (text[stop.index] === " " || text[stop.index] === "\t" || text[stop.index] === "&") {
      NEXT_ASSIGNMENT.lastIndex = stop.index;
      if (!NEXT_ASSIGNMENT.exec(text)) continue;
    }
    return stop.index;
  }
  return line;
}

/** Cookie header: every pair's value goes, its name and the standard attributes stay. */
function cookieValue(text: string, from: number, to: number): string {
  return text
    .slice(from, to)
    .replace(/((?<![A-Za-z0-9_.-])(?!(?:Path|Domain|Expires|Max-Age|SameSite|Priority)=)[A-Za-z0-9_.-]+=)[^;\s"]*/g, `$1${REDACTED}`);
}

function redactAssignments(text: string): string {
  let out = "";
  let copied = 0;
  for (const m of text.matchAll(ASSIGNMENT)) {
    const word = secretKeyWord(m[2]);
    const start = m.index ?? 0;
    if (!word || start < copied) continue; // inside a value already redacted
    const from = start + m[0].length;
    const quote = m[5];
    const close = quote ? closingQuote(text, from, quote) : -1;
    // unterminated: a value cut by truncation, or a stray quote — read what follows as unquoted
    const end = close === -1 ? unquotedEnd(text, quote ? from + 1 : from, word) : close;
    if (end <= from) continue;
    const unquoted = !quote && close === -1;
    if (unquoted) {
      // judge the first word only: `password: str, port: int` is an annotation
      VALUE_STOP.lastIndex = from;
      const stop = VALUE_STOP.exec(text);
      const head = text.slice(from, stop ? stop.index : text.length).toLowerCase();
      if (LITERAL_VALUE.test(head) || (word === "auth" && SCHEME_WORD.test(head))) continue;
    } else if (close !== -1 && LITERAL_VALUE.test(text.slice(from, close).toLowerCase())) continue;
    const value = unquoted && (word === "cookie" || word === "cookies") ? cookieValue(text, from, end) : REDACTED;
    out += `${text.slice(copied, start)}${m[1]}${m[2]}${m[3]}${m[4]}${quote}${value}${close === -1 ? "" : quote}`;
    copied = end + (close === -1 ? 0 : quote.length);
  }
  return out + text.slice(copied);
}

function redactFlags(text: string): string {
  return text.replace(FLAG, (m, flag: string, gap: string, quote: string, value: string) =>
    // `--auth basic` names a scheme, `--api-key abc` carries a credential
    !secretKeyWord(flag.slice(2)) || (/^auth$/i.test(flag.slice(2)) && SCHEME_WORD.test(value.toLowerCase()))
      ? m
      : `${flag}${gap}${quote}${REDACTED}`,
  );
}

function redactUrls(text: string): string {
  const out = text
    .replace(MYSQL_PASSWORD, `$1${REDACTED}`)
    .replace(USERINFO_PASSWORD, `$1${REDACTED}@`)
    .replace(USERINFO_PASSWORD_CUT, `$1${REDACTED}`);
  return out.replace(QUERY_SECRET, (m, lead: string, name: string, value: string) =>
    QUERY_GENERIC.test(name) && value.length < 16 ? m : `${lead}${name}${REDACTED}`,
  );
}

function redactBody(text: string): string {
  // schemes first: `Bearer <token>` is one credential, whichever format the token has
  const shaped = text
    .replace(PRIVATE_KEY_BLOCK, REDACTED)
    .replace(PRIVATE_KEY_CUT, REDACTED)
    .replace(BEARER, REDACTED)
    .replace(BASIC, REDACTED)
    .replace(KNOWN_TOKEN, REDACTED);
  return redactFlags(redactAssignments(redactUrls(shaped))).replace(ABSOLUTE_PATH_RE, (path: string) => {
    const envSuffix = path.match(/([/\\]\.env(?:\.[A-Za-z0-9_-]+)?)$/)?.[1];
    return `${hashPath(envSuffix ? path.slice(0, -envSuffix.length) : path)}${envSuffix ?? ""}`;
  });
}

export function redactString(value: string, options: Partial<RedactOptions> = {}): string {
  const merged = { ...DEFAULT_OPTIONS, ...options };
  const truncated = truncate(value, merged.maxStringLength);
  // Keep our own truncation marker outside the redaction window: a secret cut in front of it
  // must not swallow it, and open-ended rules need the true end of the content.
  const body = truncated.endsWith(TRUNCATED) ? truncated.slice(0, -TRUNCATED.length) : truncated;
  const redacted = redactBody(body);
  return body === truncated ? redacted : `${redacted}${TRUNCATED}`;
}

function visit(value: unknown, options: RedactOptions, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "string") {
    return redactString(value, options);
  }

  if (typeof value === "function" || typeof value === "symbol") {
    return `[${typeof value}]`;
  }

  if (depth <= 0) {
    return `[max depth ${options.maxDepth} reached]`;
  }

  if (value instanceof Error) {
    return {
      name: redactString(value.name, options),
      message: redactString(value.message, options),
      stack: value.stack ? redactString(value.stack, options) : undefined,
    };
  }

  if (typeof value !== "object") {
    return redactString(String(value), options);
  }

  if (seen.has(value)) {
    return "[circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const output = value
      .slice(0, options.maxArrayItems)
      .map((item) => visit(item, options, depth - 1, seen));
    if (value.length > options.maxArrayItems) {
      output.push(`[${value.length - options.maxArrayItems} truncated items]`);
    }
    return output;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const output: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, options.maxObjectKeys)) {
    const word = secretKeyWord(key);
    // a type keyword or scheme name is an annotation, not a credential: `token: "string"`, `auth: "basic"`
    const name = typeof item === "string" ? item.trim().toLowerCase() : undefined;
    const literal = name !== undefined && (LITERAL_VALUE.test(name) || (word === "auth" && SCHEME_WORD.test(name)));
    output[key] = word && !literal ? REDACTED : visit(item, options, depth - 1, seen);
  }
  if (entries.length > options.maxObjectKeys) {
    output.__truncatedKeys = entries.length - options.maxObjectKeys;
  }
  return output;
}

export function redactValue(value: unknown, options: Partial<RedactOptions> = {}): unknown {
  const merged: RedactOptions = { ...DEFAULT_OPTIONS, ...options };
  return visit(value, merged, merged.maxDepth, new WeakSet<object>());
}
