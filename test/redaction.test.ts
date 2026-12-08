import test from "node:test";
import assert from "node:assert/strict";

import { REDACTED, redactString, redactValue } from "../src/redaction.ts";
import { shapePayload } from "../src/utils.ts";

test("redacts common secrets recursively before telemetry upload", () => {
  const fakeProviderKey = ["sk", "ant", "api03", "fake-test-abcdefghijklmnop"].join("-");
  const payload = {
    prompt: `use ${fakeProviderKey}`,
    headers: {
      Authorization: "Bearer ghp_abcdefghijklmnopqrstuvwxyz123456",
      Cookie: "session=super-secret",
    },
    nested: [
      "LANGFUSE_SECRET_KEY=sk-lf-1234567890abcdef",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    ],
  };

  const redacted = redactValue(payload) as typeof payload;

  assert.equal(redacted.prompt, "use [REDACTED_SECRET]");
  assert.equal(redacted.headers.Authorization, "[REDACTED_SECRET]");
  assert.equal(redacted.headers.Cookie, "[REDACTED_SECRET]");
  assert.equal(redacted.nested[0], "LANGFUSE_SECRET_KEY=[REDACTED_SECRET]");
  assert.equal(redacted.nested[1], "[REDACTED_SECRET]");
});

test("hashes local absolute paths without exposing user or repository names", () => {
  const redacted = redactString("Wrote /Users/alice/work/private-repo/.env");

  assert.match(redacted, /Wrote \[PATH_HASH:[a-f0-9]{12}\]\/\.env/);
  assert.doesNotMatch(redacted, /alice|private-repo/);
});

test("shapePayload applies redaction while preserving truncation and circular handling", () => {
  const payload: Record<string, unknown> = {
    token: "ghp_abcdefghijklmnopqrstuvwxyz123456",
    cwd: "/Users/alice/work/private-repo",
  };
  payload.self = payload;

  const shaped = shapePayload(payload) as Record<string, unknown>;

  assert.equal(shaped.token, "[REDACTED_SECRET]");
  assert.match(String(shaped.cwd), /^\[PATH_HASH:[a-f0-9]{12}\]$/);
  assert.equal(shaped.self, "[circular]");
});

test("redacts camelCase credential field names", () => {
  const redacted = redactValue({
    apiKey: "plain-provider-key",
    accessToken: "plain-access-token",
    refreshToken: "plain-refresh-token",
    nested: {
      secretKey: "plain-secret-key",
    },
  }) as Record<string, unknown>;

  assert.deepEqual(redacted, {
    apiKey: "[REDACTED_SECRET]",
    accessToken: "[REDACTED_SECRET]",
    refreshToken: "[REDACTED_SECRET]",
    nested: {
      secretKey: "[REDACTED_SECRET]",
    },
  });
});

const R = REDACTED;
const hex = (n: number) => Array.from({ length: n }, (_, i) => "0123456789abcdef"[(i * 7) % 16]).join("");
const alnum = (n: number) =>
  Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[(i * 11) % 62]).join("");
/** A PEM block assembled at runtime, so no key-shaped literal lives in this file. */
const pem = (label: string, lines: string[]) => [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
const PRIVATE_KEY = pem("PRIVATE KEY", Array.from({ length: 4 }, () => alnum(44)));

/** `[input, expected]` pairs through redactString. */
function assertRedacted(cases: [input: string, expected: string][]) {
  for (const [input, expected] of cases) assert.equal(redactString(input), expected, input);
}

test("redacts known token formats wherever they appear", () => {
  // `kept` is the public part a rule may leave in place of the token (the scheme of a webhook URL)
  const tokens: [name: string, token: string, kept?: string][] = [
    ["OpenAI legacy", `sk-${alnum(40)}`],
    ["OpenAI project", `sk-proj-${alnum(40)}`],
    ["OpenRouter", `sk-or-v1-${hex(48)}`],
    ["DeepSeek", `sk-${hex(32)}`],
    ["xAI", `xai-${alnum(32)}`],
    ["Groq", `gsk_${alnum(40)}`],
    ["Zhipu", `${hex(32)}.${alnum(16)}`],
    ["Google", `AIza${alnum(35)}`],
    ["GitHub fine-grained", `github_pat_${alnum(40)}`],
    ["GitHub App", `ghs_${alnum(36)}`],
    ["GitLab", `glpat-${alnum(20)}`],
    ["Hugging Face", `hf_${alnum(34)}`],
    ["npm", `npm_${alnum(36)}`],
    ["Stripe", `sk_live_${alnum(24)}`],
    ["Stripe webhook", `whsec_${alnum(32)}`],
    ["SendGrid", `SG.${alnum(22)}.${alnum(43)}`],
    ["Mailgun", `key-${hex(32)}`],
    ["Slack bot", `xoxb-12345678901-123456789012-${alnum(24)}`],
    ["Telegram", `1234567890:${alnum(35)}`],
    ["JWT", `eyJ${alnum(32)}.eyJ${alnum(48)}.${alnum(43)}`],
    ["age", `AGE-SECRET-KEY-1${alnum(30)}`],
    ["Shopify", `shpat_${hex(32)}`],
    ["DigitalOcean", `dop_v1_${hex(64)}`],
    // assembled at runtime: a literal webhook URL trips GitHub push protection
    ["Slack webhook", ["https://hooks.slack.com/services/T0A1B2C3D", "B0D4E5F6G", alnum(24)].join("/"), "https://"],
    ["Discord webhook", "https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz-0123456789", "https://"],
  ];
  for (const [name, token, kept = ""] of tokens) {
    assert.equal(redactString(`rotate the ${name} key ${token} before Friday`), `rotate the ${name} key ${kept}${R} before Friday`, name);
  }
});

test("redacts credentials assigned with any separator and keeps the key and what follows", () => {
  assertRedacted([
    ["API_KEY=abc123", `API_KEY=${R}`],
    ['export TOKEN="abc123"', `export TOKEN="${R}"`],
    ["password: hunter2", `password: ${R}`],
    ["DB_PASSWORD = correct horse battery staple\nNEXT=1", `DB_PASSWORD = ${R}\nNEXT=1`],
    ['{"client_secret": "abc123", "region": "us-east-1"}', `{"client_secret": "${R}", "region": "us-east-1"}`],
    ["'password' => 'hunter2'", `'password' => '${R}'`],
    ["token=abc123 op=login", `token=${R} op=login`],
    ["https://api.test/v1?access_token=abc123&limit=10", `https://api.test/v1?access_token=${R}&limit=10`],
    ["api_key=Tr0ub4dor&3", `api_key=${R}`],
    ['curl -H "X-Api-Key: abc123"', `curl -H "X-Api-Key: ${R}"`],
    ["//registry.npmjs.org/:_authToken=abc123\nalways-auth=true", `//registry.npmjs.org/:_authToken=${R}\nalways-auth=true`],
    ["PASSWORD=hunter2 # TOKEN=abcdefgh TOKEN=ijklmnop\nNEXT=1", `PASSWORD=${R} TOKEN=${R} TOKEN=${R}\nNEXT=1`],
  ]);
});

test("judges credential keys by whole words and leaves counters, flags and annotations alone", () => {
  const untouched = "tokens=136 TOTAL_TOKENS=42 author=Alice passes=12";
  assertRedacted([
    [untouched, untouched],
    ["auth_url=/login always-auth=true isPassword=true PASSWORDLESS=1", "auth_url=/login always-auth=true isPassword=true PASSWORDLESS=1"],
    ["token: string password = None api_key: Optional", "token: string password = None api_key: Optional"],
    ["accessToken=abc123", `accessToken=${R}`],
    ["aws_secret_access_key=abc123", `aws_secret_access_key=${R}`],
    ["x-auth-token: abc123", `x-auth-token: ${R}`],
    ["_authToken=abc123", `_authToken=${R}`],
    ["SMTP_PASS=abc123", `SMTP_PASS=${R}`],
    ["basic-auth=abc123", `basic-auth=${R}`],
  ]);
});

test("redacts a secret cut by truncation and keeps the truncation marker", () => {
  const marker = "... [truncated]";
  assert.equal(redactString(PRIVATE_KEY.slice(0, 200) + marker), `${R}${marker}`);
  assert.equal(redactString('{"apiKey": "sk-ABCDEFGHIJ' + marker), `{"apiKey": "${R}${marker}`);
  assert.equal(redactString("postgres://app:sk-ABCDEFGHIJ" + marker), `postgres://app:${R}${marker}`);
  assert.match(redactString("Authorization: Bearer sk-ABCDEFGHIJ..." + marker), /^Authorization:\s*\[REDACTED_SECRET\]\.\.\. \[truncated\]$/);
});

test("redacts JSON-escaped and PGP private keys but leaves public keys and certificates", () => {
  assert.equal(
    redactString(JSON.stringify({ type: "service_account", private_key: PRIVATE_KEY })),
    JSON.stringify({ type: "service_account", private_key: R }),
  );
  assert.equal(redactString(pem("PGP PRIVATE KEY BLOCK", ["Comment: test", "", alnum(60)])), R);
  const certificate = `-----BEGIN CERTIFICATE-----\n${alnum(60)}\n-----END CERTIFICATE-----`;
  assert.equal(redactString(certificate), certificate);
  const publicKey = certificate.replace(/CERTIFICATE/g, "PUBLIC KEY");
  assert.equal(redactString(publicKey), publicKey);
});

test("redacts credentials embedded in URLs, command lines and cookie headers", () => {
  assertRedacted([
    ["postgres://app:hunter2@db.internal:5432/app", `postgres://app:${R}@db.internal:5432/app`],
    ["https://alice:abc123@github.com/acme/widgets.git", `https://alice:${R}@github.com/acme/widgets.git`],
    [
      "https://maps.test/geocode?address=Berlin&key=abcdefghijklmnopqrstuvwxyz012345&region=de",
      `https://maps.test/geocode?address=Berlin&key=${R}&region=de`,
    ],
    ["mysql -u app -phunter2 -h db.internal", `mysql -u app -p${R} -h db.internal`],
    ["docker login --password hunter2", `docker login --password ${R}`],
    ["curl --auth basic https://api.test", "curl --auth basic https://api.test"],
    ["Cookie: session=abc123; Path=/; HttpOnly", `Cookie: session=${R}; Path=/; HttpOnly`],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", `Authorization: ${R}`],
    [`Authorization: Bearer ghp_${alnum(30)}`, `Authorization: ${R}`],
  ]);
});

test("redacts any credential-named object field and keeps lookalike fields", () => {
  const sensitive = {
    clientSecret: "abc123",
    secretAccessKey: "abc123",
    authToken: "abc123",
    user_password: "abc123",
    pwd: "abc123",
    passphrase: "abc123",
    credentials: "abc123",
    "set-cookie": "abc123",
    Authorization: "abc123",
  };
  const expected = Object.fromEntries(Object.keys(sensitive).map((key) => [key, R]));
  assert.deepEqual(redactValue({ ...sensitive, name: "acme" }), { ...expected, name: "acme" });

  const lookalikes = {
    tokenCount: 4,
    tokensUsed: 9,
    author: "alice",
    publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5",
    keyId: 7,
    sessionId: "s-1",
    isAuthenticated: true,
    tokenType: "Bearer",
    cookieDomain: "example.com",
    timeToFirstToken: 1.5,
  };
  assert.deepEqual(redactValue(lookalikes), lookalikes);
});

test("redacts each credential once, even when assignments are glued together", () => {
  const input = `${"TOKEN=".repeat(200)}abc123`;
  const out = redactString(input);
  assert.doesNotMatch(out, /abc123/);
  assert.ok(out.length <= input.length + R.length, `output grew from ${input.length} to ${out.length} chars`);
});

test("redacts credentials inside JSON text that shapePayload re-parses", () => {
  const output = shapePayload(`cat creds.json\n{"client_secret": "${alnum(32)}", "region": "us-east-1", "token_count": 7}\n`);
  assert.equal(output, `cat creds.json\n{"client_secret": "${R}", "region": "us-east-1", "token_count": 7}\n`);
});
