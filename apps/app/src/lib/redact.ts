const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/("api_token"\s*:\s*")([^"]*)(")/gi, `$1${REDACTED}$3`],
  [/(api_token\s*[=:]\s*["'`]?)([^"'`\s,;}\]]+)(["'`]?)/gi, `$1${REDACTED}$3`],
  [/(API\s+token\s+["'`]?)([^"'`\s,;}\]]+)(["'`]?)/gi, `$1${REDACTED}$3`],
  [/(Bearer\s+)([^\s"'`,;}\]]+)/gi, `$1${REDACTED}`],
  [/\bcf[a-z]{2}_[A-Za-z0-9_-]{16,}\b/g, REDACTED],
];

export function redactSecrets(
  text: string,
  secrets: ReadonlyArray<string | null | undefined> = [],
): string {
  if (!text) return text;

  let result = text;

  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    for (const candidate of [secret, trimmed]) {
      if (candidate.length < 4) continue;
      variants.add(candidate);
      const jsonEscaped = JSON.stringify(candidate).slice(1, -1);
      if (jsonEscaped.length >= 4) variants.add(jsonEscaped);
      const urlEncoded = encodeURIComponent(candidate);
      if (urlEncoded.length >= 4) variants.add(urlEncoded);
    }
  }

  const orderedSecrets = Array.from(variants).sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of orderedSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }

  return result;
}

export function redactErrorMessage(
  error: unknown,
  secrets: ReadonlyArray<string | null | undefined> = [],
  fallback = "Unexpected error",
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : fallback;
  const cleaned = redactSecrets(raw || fallback, secrets);
  return cleaned || fallback;
}
