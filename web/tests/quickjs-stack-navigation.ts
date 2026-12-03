import type { Page } from "playwright";
import { openPlaygroundPage, type PlaygroundPageOptions } from "./playground-navigation";

export async function openQuickjsStackPage(page: Page, url: string, options: Pick<PlaygroundPageOptions, "reportDirectory"> = {}): Promise<void> {
  await openPlaygroundPage(page, `${url}?engine=quickjs&prompt=off`, {
    ...options,
    readyTimeout: 90_000,
    diagnostic: {
      prefix: "quickjs-stack-navigation", title: "QuickJS stack navigation",
      fields: { budget: process.env.QUICKJS_STACK_KIB ?? "default" },
    },
  });
}
