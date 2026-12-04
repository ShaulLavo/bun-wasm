/**
 * What the preview bar tells assistive technology about who serves the preview: the tab that owns
 * the workspace, on its engine. The visible bar shows only the preview link.
 */
export function previewOwnerText(engineName: string): string {
  return `served by this tab on ${engineName}`;
}
