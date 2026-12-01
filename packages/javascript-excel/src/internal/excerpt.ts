/**
 * Short excerpts of file and cell text for warning, issue and error messages
 * (JSE-58). Internal.
 *
 * A message used to embed the whole value, so one long string referenced by
 * many cells built one copy per message: a 16,000,000-character shared
 * string in 10,000 cells exhausted a 4 GB heap through `importDataset`'s
 * TYPE issues alone. Text up to FULL_LENGTH characters is embedded as
 * before; longer text becomes its first EXCERPT_LENGTH characters, an
 * ellipsis and its full length. The two differ so that an excerpt is always
 * shorter than the text it stands for. The structured fields (`ref`, `sheet`,
 * `part`, `column`, `details`) are not shortened.
 */

/** Text up to this many characters (UTF-16 code units) is quoted in full. */
export const FULL_LENGTH = 128;
/** Characters kept of longer text. */
export const EXCERPT_LENGTH = 64;

function head(s: string): string {
  let end = EXCERPT_LENGTH;
  // Never cut a surrogate pair in half.
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end);
}

/** `s` itself when short; else its start, `…` and its length: `abc… (16000000 characters)`. */
export function excerpt(s: string): string {
  return s.length <= FULL_LENGTH ? s : `${head(s)}… (${s.length} characters)`;
}

/** `JSON.stringify(s)` when short; else the quoted start, `…` and its length: `"abc"… (16000000 characters)`. */
export function quoted(s: string): string {
  return s.length <= FULL_LENGTH ? JSON.stringify(s) : `${JSON.stringify(head(s))}… (${s.length} characters)`;
}
