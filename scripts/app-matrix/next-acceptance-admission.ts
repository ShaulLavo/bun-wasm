import assert from "node:assert/strict";

export function assertPreviewPageOrigin(pageUrl: string, previewUrl: string): void {
  assert.notEqual(pageUrl, "about:blank", "Preview request page must be admitted before probes");
  assert.equal(new URL(pageUrl).origin, new URL(previewUrl).origin, "Preview request page has the wrong origin");
}
