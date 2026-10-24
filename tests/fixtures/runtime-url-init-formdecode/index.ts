import "./params.ts";

const url = new URL("https://example.test/path?a=%ED%A0%80&bom=%EF%BB%BF");
const held = url.searchParams;
function state(label: string) {
  console.log(`url ${label}`, JSON.stringify([held === url.searchParams, Array.from(held), url.href]));
}
state("initial");
held.append("plus", "+ ");
state("append");
url.search = "?a=%E2%82&good=%E2%82%AC&bad=%GG&plus=+%2B";
state("search reset");
held.set("a", "fixed");
state("set");
url.href = "https://example.test/other?%ED%A0%80=%F4%90%80%80&raw=é";
state("href reset");
held.sort();
state("sort");
url.search = "?a=\ud800";
state("search surrogate");
held.append("\ud800", "\udfff");
state("params surrogate");
