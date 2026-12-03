import { Wasi } from "waffle/adapter/worker";
import { noFilesystem } from "../../web/scripts/no-filesystem.ts";
import { adoptLinkPlan, instantiateLinkPlan, type SharedLinkPlan } from "waffle/adapter/host";

export function linkedFixtureValue(shared: SharedLinkPlan | undefined): number {
  if (!shared) throw new Error("Fixture lost its shared link plan");
  const wasi = new Wasi({ args: [], env: {}, fs: noFilesystem, preopens: {}, stdout() {}, stderr() {}, sleep() {}, namespaces: { runtime_proc: { signal: () => 0 } } });
  const group = instantiateLinkPlan(adoptLinkPlan(shared), { wasi, checkActive() {} });
  try {
    group.initialize();
    const value = group.entry.exports.value;
    if (typeof value !== "function") throw new Error("Fixture value export missing");
    return value();
  } finally { group.dispose(); wasi.descriptors.dispose(); }
}
