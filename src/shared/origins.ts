/** Sites watched out of the box, others get added in settings */
export const DEFAULT_ORIGINS = [
  "https://stoat.chat/*",
  "https://*.stoat.chat/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
];

/**
 * Turn what someone typed, e.g. chat.example.com, into a match pattern
 */
export function toMatchPattern(input: string): string | undefined {
  let s = input.trim();
  if (!s) return undefined;
  if (/^[a-z*]+:\/\/[^/]+\/.*\*$/i.test(s) && !s.includes(" ")) {
    return /^(https?|\*):\/\//i.test(s) ? s : undefined;
  }
  if (!/^[a-z*]+:\/\//i.test(s)) s = `https://${s}`;
  const m = /^(https?|\*):\/\/((?:\*\.)?[a-z0-9.-]+|\*)(?::\d+)?(?:\/.*)?$/i.exec(s);
  if (!m) return undefined;
  // match patterns can't have ports, they match every port anyway
  return `${m[1].toLowerCase()}://${m[2].toLowerCase()}/*`;
}
