/**
 * What the preview bar tells assistive technology about who serves the preview. A tab that opens a
 * workspace already running in another tab shows that tab's dev server, possibly on another engine;
 * the visible bar looks the same either way, and the terminal note says so only on screen.
 */
export function previewOwnerText(engineName: string | null): string {
  return engineName === null ? "served by another tab" : `served by this tab on ${engineName}`;
}
