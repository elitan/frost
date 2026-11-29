import { describe, expect, test } from "bun:test";
import { redactErrorMessage, redactSecrets } from "./redact";

describe("redactSecrets", () => {
  test("redacts an explicit 53-character Cloudflare token embedded in Caddy errors", () => {
    const token = "cfut_1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJ12";
    expect(token.length).toBe(53);

    const caddyError = `loading new config: loading tls app module: provision tls: provisioning automation policy 0: loading issuer 0: loading dns provider module: API token '${token}' appears invalid; ensure it's correctly entered`;
    const redacted = redactSecrets(caddyError, [token]);

    expect(redacted).not.toContain(token);
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("provisioning automation policy 0");
  });

  test("redacts arbitrary unprefixed tokens passed explicitly", () => {
    const activeToken = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-AaBbCcDdEeFfGgH";
    const candidateToken =
      "ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKkJjIiHhGgFfEeDdCcBbAa1";
    const raw = `error with ${activeToken} and ${candidateToken}`;

    const redacted = redactSecrets(raw, [activeToken, candidateToken]);
    expect(redacted).not.toContain(activeToken);
    expect(redacted).not.toContain(candidateToken);
    expect(redacted).toBe("error with [REDACTED] and [REDACTED]");
  });

  test("redacts api_token JSON fields, Bearer headers, and cfut_/cfat_ tokens even without explicit list", () => {
    const raw =
      '{"api_token":"secret_json_value_123456"} Authorization: Bearer bearer_tok_9876543210 cfut_AbCdEfGhIjKlMnOpQrStUvWxYz01234567890123456789';
    const redacted = redactSecrets(raw);

    expect(redacted).not.toContain("secret_json_value_123456");
    expect(redacted).not.toContain("bearer_tok_9876543210");
    expect(redacted).not.toContain("cfut_AbCdEfGh");
    expect(redacted).toContain('"api_token":"[REDACTED]"');
    expect(redacted).toContain("Bearer [REDACTED]");
  });

  test("redactErrorMessage handles Error instances and strips secrets", () => {
    const token = "cfut_token_value_that_must_never_leak_anywhere_123456";
    const err = new Error(`Failed with API token "${token}"`);

    const msg = redactErrorMessage(err, [token], "fallback");
    expect(msg).not.toContain(token);
    expect(msg).toContain("[REDACTED]");
  });
});
