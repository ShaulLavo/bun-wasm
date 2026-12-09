/**
 * The longest each split-profile browser-guest check took in CI, in whole seconds: the most its
 * tests took in Chromium, Firefox or WebKit over eight main runs (47211922585 to 47330768934).
 * `scripts/ci-browser-coverage.ts` derives each batch's deadline from these, and CI fails
 * selection for a check without a row. A new check starts with a conservative estimate, such
 * as three times its local run; its PR's CI then runs it under that budget. Replace the
 * estimate with the slowest time that PR's browser-guest logs show for it, and remeasure a
 * check whose batch overruns.
 */
export const browserGuestSeconds: Readonly<Record<string, number>> = {
  "scripts/browser-import-rejections.test.ts": 11,
  "scripts/browser-module-records.test.ts": 22,
  "scripts/cjs-reread-browser.test.ts": 7,
  "scripts/deploy-upgrade-browser.test.ts": 63,
  // Measured on #1148's CI run 47435500010: 9.5 s in WebKit, 6.6 s in Chromium.
  "scripts/dev-html-actual-browser.test.ts": 10,
  "scripts/embed-browser.test.ts": 10,
  "scripts/engine-interruption-browser.test.ts": 310,
  "scripts/hot-run-browser.test.ts": 10,
  "scripts/install-download-browser.test.ts": 16,
  "scripts/installer-links-browser.test.ts": 163,
  "scripts/interrupted-persistence-browser.test.ts": 117,
  "scripts/isolated-preview-origins-browser.test.ts": 98,
  "scripts/jsc-parser-reserve-browser.test.ts": 38,
  "scripts/multitab-browser.test.ts": 94,
  "scripts/playground-demos-browser.test.ts": 97,
  "scripts/preview-websocket-headers-browser.test.ts": 80,
  "scripts/quickjs-stack-browser.test.ts": 213,
  "scripts/sandbox-fs-observation-browser.test.ts": 12,
  "scripts/sandbox-storage-browser.test.ts": 389,
  "scripts/shared-fresh-backing-browser.test.ts": 18,
  "scripts/spidermonkey-memory-browser.test.ts": 7,
  "scripts/subprocess-aliases-browser.test.ts": 320,
  "scripts/terminal-stdin-browser.test.ts": 9,
  "scripts/tools-integrity-browser.test.ts": 47,
  "scripts/typescript-language-server-browser.test.ts": 21,
  "scripts/webcrypto-browser.test.ts": 10,
  "scripts/worker-large-message-browser.test.ts": 9,
  "scripts/worker-modules-browser.test.ts": 34,
};
