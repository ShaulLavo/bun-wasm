import { afterEach, expect, test } from "bun:test";
import { models } from "./ui-model-helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test("the docked preview frame is inert while hidden, so Tab cannot reach the loading page's links", async () => {
  const page = await models();
  cleanups.push(page.cleanup);
  const playground = new page.Playground("");
  const url = "https://example.test/__preview/5173/";
  playground.dockedPreview = { url, link: url, port: 5173, key: 1, launch: undefined };
  const markup = await page.renderPlayground(playground);
  const dock = markup.slice(markup.indexOf('aria-label="Server preview"'));
  expect(dock).toContain('data-frame="waiting"');
  const frame = /<iframe[^>]*>/.exec(dock)?.[0];
  expect(frame).toContain(`src="${url}"`);
  expect(frame).toMatch(/\sinert(?:=""|\s|>)/);
});
