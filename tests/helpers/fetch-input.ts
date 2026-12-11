/** The URL a `fetch` call names, whether it was given a string, a URL or a Request. */
export function fetchInputUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}
