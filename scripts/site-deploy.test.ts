import { expect, test } from "bun:test";
import { restore, type Versions, type Worker } from "../site/deploy";

const prior: Record<Worker, string> = { preview: "preview-old", site: "site-old" };

function versions(live: Partial<Record<Worker, string | Error>>, failActivate?: Worker) {
  const activated: [Worker, string][] = [];
  const fake: Versions = {
    async live(worker) {
      const value = live[worker];
      if (value instanceof Error) throw value;
      return value ?? "unknown";
    },
    async activate(worker, version) {
      if (worker === failActivate) throw new Error(`${worker} activation failed`);
      activated.push([worker, version]);
    },
  };
  return { fake, activated };
}

test("a failed preview check restores the preview even when the untouched site cannot report its version", async () => {
  const { fake, activated } = versions({ preview: "preview-new", site: new Error("status failed") });
  await restore(prior, new Set<Worker>(["preview"]), fake);
  expect(activated).toEqual([["preview", "preview-old"]]);
});

test("a Worker whose status cannot be read is still moved back when this run activated it", async () => {
  const { fake, activated } = versions({ preview: "preview-new", site: new Error("status failed") });
  await restore(prior, new Set<Worker>(["preview", "site"]), fake);
  expect(activated).toEqual([["site", "site-old"], ["preview", "preview-old"]]);
});

test("one failed restore never skips the other, and the run reports it", async () => {
  const { fake, activated } = versions({ preview: "preview-new", site: "site-new" }, "site");
  await expect(restore(prior, new Set<Worker>(["preview", "site"]), fake)).rejects.toThrow("restore them by hand");
  expect(activated).toEqual([["preview", "preview-old"]]);
});

test("a Worker already on its recorded version is left alone", async () => {
  const { fake, activated } = versions({ preview: "preview-old", site: "site-new" });
  await restore(prior, new Set<Worker>(["preview", "site"]), fake);
  expect(activated).toEqual([["site", "site-old"]]);
});
