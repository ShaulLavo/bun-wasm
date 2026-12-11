/**
 * Readable text for a thrown or rejected value: an Error's own `toString`, a string as is, and
 * anything else as JSON, so a plain object never collapses to "[object Object]".
 */
export function thrownText(value: unknown): string {
  if (value instanceof Error) return value.toString();
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    // BigInts and cyclic objects have no JSON form.
    return typeof value;
  }
}
