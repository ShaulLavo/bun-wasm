import { expect, test } from "bun:test";
import { options } from "./run";
import { validateMemoryObservationOptions } from "./iphone-memory-observation";

const base = ["--browsers=iphone-safari", "--engines=spidermonkey", "--frameworks=tanstack-start",
  "--timeout-ms=90000", "--asset-source=/diagnostic/asset-source.json",
  "--device-udid=99A393DC-CDEC-4B17-A138-3202D9817838",
  "--iphone-control-url=http://127.0.0.1:59781/__goals_iphone/" + "a".repeat(64),
  "--iphone-agent-command=/diagnostic/agent-device"];

function parse(extra: readonly string[]) {
  const keys = new Set(extra.map(arg => arg.split("=")[0]));
  return options(base.filter(arg => !keys.has(arg.split("=")[0])).concat(extra));
}

test("real options parser normalizes omitted and explicit split profiles for the diagnostic", () => {
  for (const args of [[], ["--profile=split"]]) {
    const parsed = parse(args);
    expect(parsed.profile).toBe("split");
    expect(() => validateMemoryObservationOptions(parsed)).not.toThrow();
  }
});

test("real options parser and diagnostic validator reject changed profiles, bounds and work", () => {
  const cases = [["--profile=shared-group"], ["--timeout-ms=90001"],
    ["--install-timeout-ms=tanstack-start:90001"], ["--retry-failures"], ["--resume"],
    ["--frameworks=astro"], ["--frameworks=astro,tanstack-start"], ["--engines=quickjs"], ["--browsers=chrome"]];
  for (const args of cases) expect(() => validateMemoryObservationOptions(parse(args))).toThrow();
});
