// lets a replayed request use the real token without it ever leaving the page.
// the recorded copy only has [redacted], we put the last real one back
import { REDACTED, isSecretHeader } from "../shared/redact";

export class SecretMemory {
  /** origin, then header name, then the last value we saw */
  private seen = new Map<string, Map<string, string>>();

  remember(url: string, headers: Record<string, string>, base: string): void {
    const origin = originOf(url, base);
    if (!origin) return;
    for (const [k, v] of Object.entries(headers)) {
      if (!isSecretHeader(k) || v === REDACTED) continue;
      if (!this.seen.has(origin)) this.seen.set(origin, new Map());
      this.seen.get(origin)!.set(k.toLowerCase(), v);
    }
  }

  /**
   * Swaps [redacted] for the real value, only for the site it came from so an
   * edited URL can't send it somewhere else. `missing` is what we had no value for.
   */
  fill(url: string, headers: Record<string, string>, base: string): { headers: Record<string, string>; missing: string[] } {
    const known = this.seen.get(originOf(url, base) ?? "");
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const [k, v] of Object.entries(headers)) {
      if (v !== REDACTED) {
        out[k] = v;
        continue;
      }
      const real = known?.get(k.toLowerCase());
      if (real) out[k] = real;
      else missing.push(k);
    }
    return { headers: out, missing };
  }
}

function originOf(url: string, base: string): string | undefined {
  try {
    return new URL(url, base).origin;
  } catch {
    return undefined;
  }
}

/** "name: value" lines from the editor, blank and broken lines skipped */
export function parseHeaderLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    if (name) out[name] = line.slice(i + 1).trim();
  }
  return out;
}

export function headerLines(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}
