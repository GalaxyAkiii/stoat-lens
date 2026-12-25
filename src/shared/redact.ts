// runs in the page before anything is sent anywhere,
// so tokens never end up stored or in exported reports

export const REDACTED = "[redacted]";

const SECRET_HEADERS = new Set([
  "x-session-token",
  "x-bot-token",
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
]);

const SECRET_KEYS = new Set([
  "token",
  "session_token",
  "password",
  "new_password",
  "current_password",
  "totp_code",
  "recovery_code",
  "mfa_ticket",
  "secret",
  "access_token",
  "refresh_token",
  "client_secret",
]);

const SECRET_QUERY = new Set(["token", "access_token", "session_token", "code"]);

/** Links with a one time code in the path, e.g. email verification */
const SECRET_PATHS = [
  /(\/login\/(?:verify|reset)\/)[^/?#]+/,
  /(\/auth\/account\/verify\/)[^/?#]+/,
  /(\/auth\/account\/delete\/)[^/?#]+/,
];

export function isSecretHeader(name: string): boolean {
  return SECRET_HEADERS.has(name.toLowerCase());
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SECRET_HEADERS.has(k.toLowerCase()) ? REDACTED : v;
  }
  return out;
}

export function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, typeof location !== "undefined" ? location.href : "http://localhost");
  } catch {
    return url;
  }
  let changed = false;
  for (const re of SECRET_PATHS) {
    const next = parsed.pathname.replace(re, `$1${REDACTED}`);
    if (next !== parsed.pathname) {
      parsed.pathname = next;
      changed = true;
    }
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (SECRET_QUERY.has(key.toLowerCase())) {
      parsed.searchParams.set(key, REDACTED);
      changed = true;
    }
  }
  return changed ? parsed.toString().replace(/%5Bredacted%5D/gi, REDACTED) : url;
}

/** Copy of a JSON value with secret keys blanked out */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.has(k.toLowerCase()) ? REDACTED : redactValue(v, depth + 1);
  }
  return out;
}
