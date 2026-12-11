// Live mode: the smoke's cases on the deployed site itself, in iPhone Safari, with no injected
// script. Each case opens the real sandbox URL (`<site>?template=<id>&engine=<engine>`), so the page
// runs on its real origin and its previews on their real preview origins. Every signal comes from
// Safari's accessibility tree through the bound agent-device command: the sandbox's status line
// for startup, install and dev, the preview bar's note that this tab serves the preview on the
// case's engine, the preview's own heading for render, and a native tap on the preview's counter
// for click. Cleanup closes the one tab the case opened.
import { boxId, type Box, type Framework } from "../goals-matrix/catalog";
import { ENGINES, isEngine } from "../../web/src/engine-loader";
import { previewOwnerText } from "../../sandbox/src/preview-owner";
import type { Phase, PhaseResult } from "../goals-matrix/model";
import { object } from "../goals-matrix/evidence";
import { iphoneSafari } from "../goals-matrix/iphone-setup";
import { ordinarySnapshot } from "../goals-matrix/iphone-tab-snapshot";
import type { NativeCommand } from "../goals-matrix/iphone-cleanup";
import { admit, Scope, within, type Admission } from "../goals-matrix/scope";
import { deviceUDID } from "./options";
import { smokePhases } from "./cases";
import type { SmokeCase } from "./model";

/** The sandbox page's own title, which names its Safari tab card. */
export const sandboxTitle = "Sandbox · bun.wasm";
const nativeCapabilities = { browserName: "safari", platformName: "iOS", "safari:useSimulator": true, "safari:deviceUDID": deviceUDID, transport: "visible-safari-xctest", injection: "none" } as const;

export type Node = Record<string, unknown>;
/** `root` marks the site root case, which opens the sandbox as a visitor would, without a template. */
export interface NativeLiveCase { box: Box; framework: Framework; url: string; root?: boolean }
export interface NativeLimits { phaseMs: number; installMs: number; cleanupMs: number; pollMs?: number }

/** The sandbox URL for a case: the deployed root with the case's template and engine. */
export function sandboxCaseURL(site: string, framework: Framework, engine: string): string {
  const url = new URL(site);
  url.searchParams.set("template", framework.template);
  url.searchParams.set("engine", engine);
  return url.href;
}

/** Every label and value in a snapshot, in tree order. */
function nodeTexts(nodes: readonly Node[]): string[] {
  return nodes.flatMap(node => [node.label, node.value].filter((text): text is string => typeof text === "string" && text.length > 0));
}

/** The sandbox's status line, when the page shows it (phones hide it once the preview is ready). */
function sandboxStatus(nodes: readonly Node[]): string | undefined {
  const index = nodes.findIndex(node => node.label === "application status" && node.kind === "other");
  if (index < 0) return;
  const owner = nodes[index]!.index;
  const text = nodes.find(node => node.parentIndex === owner && typeof node.label === "string");
  return typeof text?.label === "string" ? text.label : undefined;
}

/** A status the sandbox shows only after it gave up. */
function failedStatus(status: string | undefined): boolean {
  return status !== undefined && /^(?:preview failed|could not load|this page is not cross-origin isolated|startup failed)/.test(status);
}

/** Everything below the first node labelled `label`. */
function subtree(nodes: readonly Node[], label: string): Node[] {
  const root = nodes.find(node => node.label === label);
  if (!root) return [];
  const inside = new Set<unknown>([root.index]);
  return nodes.filter(node => {
    if (!inside.has(node.parentIndex)) return false;
    inside.add(node.index);
    return true;
  });
}

/** The preview bar's server text: install and dev progress, then the listening address. */
export function serverText(nodes: readonly Node[]): string | undefined {
  const bar = subtree(nodes, "Preview, region").find(node => node.kind === "text" && typeof node.label === "string");
  return typeof bar?.label === "string" ? bar.label : undefined;
}

/** Every text in the sandbox's own preview bar: the server text, then who serves the preview. Never the app's. */
function barTexts(nodes: readonly Node[]): string[] {
  const app = new Set(subtree(nodes, "App preview").map(node => node.index).concat(nodes.filter(node => node.label === "App preview").map(node => node.index)));
  return nodeTexts(subtree(nodes, "Preview, region").filter(node => node.kind === "text" && !app.has(node.index)));
}

/** The note a tab serving its own preview on `engine` gives assistive technology. */
export function ownerNote(engine: string): string {
  if (!isEngine(engine)) throw new Error(`Unknown engine ${engine}`);
  return previewOwnerText(ENGINES[engine].name);
}

/** Texts the app renders inside the preview frame. */
export function previewTexts(nodes: readonly Node[]): string[] {
  return nodeTexts(subtree(nodes, "App preview"));
}

/**
 * The preview's counter showing `count`, with the button to tap. Vite React labels its button
 * "count is N"; Hono shows N in an `<output>` next to an "Increment" button.
 */
export function counter(nodes: readonly Node[], count: number): { button: Node; text: string } | undefined {
  const preview = subtree(nodes, "App preview");
  const buttons = preview.filter(node => node.kind === "button" && node.enabled !== false);
  const labelled = buttons.find(node => typeof node.label === "string" && /count is \d+/.test(node.label));
  if (labelled) return labelled.label === `count is ${count}` ? { button: labelled, text: String(labelled.label) } : undefined;
  const output = preview.find(node => node.label === `${count}, application status`);
  if (!output || buttons.length !== 1) return;
  return { button: buttons[0]!, text: String(count) };
}

function ref(node: Node): string {
  if (typeof node.ref !== "string" || !/^e\d+(?:~s\d+)?$/.test(node.ref)) throw new Error("Snapshot node has no ref");
  return "@" + node.ref;
}

function snapshotNodes(output: string): Node[] {
  const answer = object(JSON.parse(output));
  const data = object(answer.data);
  if (answer.success !== true || data.appBundleId !== "com.apple.mobilesafari" || !Array.isArray(data.nodes)) throw new Error("Missing Safari snapshot");
  return data.nodes.map(object);
}

type Read = (admission: Admission) => Promise<Node[]>;

async function until<T>(read: Read, accept: (nodes: Node[]) => T | undefined, admission: Admission, pollMs: number, describe: (nodes: Node[]) => string): Promise<T> {
  let last: Node[] = [];
  for (;;) {
    try { admit(admission); }
    catch (error) { throw new Error(`${String(error)}; last saw: ${describe(last)}`, { cause: error }); }
    last = await read(admission);
    const value = accept(last);
    if (value !== undefined) return value;
    await Bun.sleep(pollMs);
  }
}

async function phase(name: Phase, timeoutMs: number, signal: AbortSignal | undefined, run: (admission: Admission) => Promise<unknown>): Promise<PhaseResult> {
  const startedAt = new Date().toISOString(), started = performance.now();
  const scope = Scope.open(timeoutMs, signal);
  try {
    const evidence = await scope.run(run);
    return { phase: name, startedAt, durationMs: Math.round(performance.now() - started), timeoutMs, status: "pass", evidence };
  } catch (error) {
    return { phase: name, startedAt, durationMs: Math.round(performance.now() - started), timeoutMs, status: "fail", error: error instanceof Error ? error.message : String(error) };
  } finally { scope.close(); }
}

type Tabs = { count: number; labels: string[] };
/** The group before the case, and whether the case dispatched its `open`. */
type Recorded = Tabs & { opening: boolean };

function ordinaryTabs(nodes: readonly Node[]): Tabs & { cards: ReturnType<typeof ordinarySnapshot>["buttons"]; buttons: ReturnType<typeof ordinarySnapshot>["buttons"] } {
  const overview = ordinarySnapshot(nodes.slice());
  if (overview.group !== "ordinary") throw new Error("Safari ordinary tab group is not selected");
  const cards = overview.buttons.filter(button => button.identifier?.startsWith("TabOverviewItemView?"));
  return { count: overview.count, labels: cards.map(card => card.label), cards, buttons: overview.buttons };
}

/**
 * Runs one case in one new Safari tab. `open` always adds a tab at the end of the selected group,
 * and the tab overview shows the end of the group, so the case's tab is the group's last card.
 */
export async function runNativeLiveCase(command: NativeCommand, item: NativeLiveCase, limits: NativeLimits, signal?: AbortSignal): Promise<SmokeCase> {
  const { box, framework, url } = item;
  const owner = ownerNote(box.engine);
  const pollMs = limits.pollMs ?? 1500;
  const startedAt = new Date().toISOString();
  const phases: PhaseResult[] = [];
  const read: Read = async admission => snapshotNodes(await command(["snapshot", "--json"], admit(admission), admission.signal));
  const describe = (nodes: Node[]) => JSON.stringify(serverText(nodes) === undefined ? nodeTexts(nodes).slice(0, 12) : barTexts(nodes));
  const server = (accept: (text: string) => boolean) => (nodes: Node[]) => {
    const text = serverText(nodes), status = sandboxStatus(nodes);
    if (failedStatus(status)) throw new Error(`Sandbox failed: ${status}`);
    return text !== undefined && accept(text) ? text : undefined;
  };
  let before: Tabs | undefined;
  /** Set before `open` is dispatched: from then on Safari may add the case's tab, even if the command fails. */
  let opening = false;
  const steps: [Phase, number, (admission: Admission) => Promise<unknown>][] = [
    ["startup", limits.phaseMs, async admission => {
      before = await prepareOrdinary(command, admission);
      opening = true;
      await command(["open", "com.apple.mobilesafari", url], admit(admission), admission.signal);
      return { url, server: await until(read, server(() => true), admission, pollMs, describe) };
    }],
    // The sandbox runs `bun install` to completion before it starts the dev server.
    ["install", limits.installMs, async admission => ({ server: await until(read, server(text => !text.startsWith("installing") && !/^(?:loading|checking|waiting)/.test(text)), admission, pollMs, describe) })],
    // A tab can show the dev server of another tab on the same workspace, on any engine; the case
    // counts only a server this tab runs on the requested engine.
    ["dev", limits.phaseMs, async admission => ({ owner, url: await until(read, nodes => barTexts(nodes).includes(owner) ? server(text => listening.test(text))(nodes) : undefined, admission, pollMs, describe) })],
    ["render", limits.phaseMs, async admission => ({ text: await until(read, nodes => previewTexts(nodes).find(text => text === framework.text), admission, pollMs, describe) })],
    ["click", limits.phaseMs, async admission => {
      const start = await until(read, nodes => counter(nodes, 0), admission, pollMs, describe);
      const press = object(JSON.parse(await command(["press", ref(start.button), "--json"], admit(admission), admission.signal)));
      if (press.success !== true) throw new Error("Native tap on the counter failed");
      const end = await until(read, nodes => counter(nodes, 1), admission, pollMs, describe);
      return { before: start.text, after: end.text, trusted: true, inputMethod: "agent-device press" };
    }],
  ];
  for (const [name, timeoutMs, run] of steps) {
    const result = await phase(name, timeoutMs, signal, run);
    phases.push(result);
    if (result.status === "fail") break;
  }
  phases.push(await phase("cleanup", limits.cleanupMs, undefined, admission => closeCaseTab(command, before && { ...before, opening }, admission, pollMs)));
  return nativeCase(box, phases, startedAt);
}

/** A listening dev server's address, as the preview bar shows it. */
const listening = /^localhost:\d+\/$/;

/**
 * Records the ordinary group before the case opens its tab. Card titles are all Safari shows, so
 * the case refuses to start when the newest tab already has the sandbox's title: its own tab would
 * then look the same as that one.
 */
async function prepareOrdinary(command: NativeCommand, admission: Admission): Promise<Tabs> {
  const safari = iphoneSafari(command, admission);
  const nodes = await safari.ordinary(await safari.overview());
  const { count, labels } = ordinaryTabs(nodes);
  await safari.finish(nodes);
  if (labels.at(-1) === sandboxTitle) throw new Error(`The newest Safari tab is already "${sandboxTitle}", so the case's tab could not be told apart from it; close or move that tab first`);
  return { count, labels };
}

/** Whether the shorter list is the end of the longer one: the overview shows only the group's newest cards. */
function sameTail(seen: readonly string[], recorded: readonly string[]): boolean {
  const length = Math.min(seen.length, recorded.length);
  return JSON.stringify(seen.slice(seen.length - length)) === JSON.stringify(recorded.slice(recorded.length - length));
}

/**
 * Closes the tab the case opened and proves the group is back to what it was. `open` adds one tab
 * at the end of the group, so the case's tab is the newest card when there is exactly one more
 * tab, the cards before it are the recorded ones, and the newest title differs from the recorded
 * newest one (an insertion anywhere else would leave that title last). Its title does not matter,
 * so a tab whose page failed to load closes the same way. The overview is closed even when this fails.
 */
async function closeCaseTab(command: NativeCommand, before: Recorded | undefined, admission: Admission, pollMs: number): Promise<unknown> {
  const safari = iphoneSafari(command, admission);
  // A native command can outlast its timeout (FIFO admission and execution each get it, then
  // reaping), so waiting for a late tab gets a quarter of cleanup and leaving the overview keeps the rest.
  const waiting = iphoneSafari(command, within(admission, admit(admission) / 4, new Error("cleanup's wait for the case tab ran out")));
  const errors: unknown[] = [];
  let nodes: Node[] | undefined;
  let closed: string | null = null;
  try {
    nodes = await safari.ordinary(await safari.overview());
    if (before?.opening) nodes = await awaitCaseTab(waiting, nodes, before, pollMs);
  } catch (error) {
    errors.push(error);
    // A tab that landed after the wait still closes when this read shows it.
    nodes = await safari.overview().then(safari.ordinary).catch((read: unknown) => { errors.push(read); return undefined; });
  }
  if (nodes && before?.opening) {
    try { ({ nodes, closed } = await closeIdentified(safari, nodes, before)); }
    catch (error) { errors.push(error); }
  }
  try { await safari.finish(nodes ?? await safari.snapshot()); }
  catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `Case tab cleanup failed: ${errors.map(String).join("; ")}`);
  return { browserClosed: true, foregroundStopped: true, previewClosed: true, tabClosed: closed };
}

/**
 * Once the case dispatched `open`, Safari may add the tab after the command returned or failed,
 * so cleanup waits for it. Only a case that never dispatched `open` has no tab.
 */
async function awaitCaseTab(safari: ReturnType<typeof iphoneSafari>, nodes: Node[], before: Recorded, pollMs: number): Promise<Node[]> {
  const unchanged = (seen: Node[]) => {
    const tabs = ordinaryTabs(seen);
    return tabs.count === before.count && sameTail(tabs.labels, before.labels);
  };
  try {
    while (unchanged(nodes)) {
      await Bun.sleep(pollMs);
      nodes = await safari.ordinary(await safari.overview());
    }
  } catch (error) {
    throw new Error(`The case's Safari tab never appeared after its open, which may still add it: ${String(error)}`, { cause: error });
  }
  return nodes;
}

async function closeIdentified(safari: ReturnType<typeof iphoneSafari>, nodes: Node[], before: Recorded): Promise<{ nodes: Node[]; closed: string }> {
  const opened = ordinaryTabs(nodes);
  const last = opened.cards.at(-1);
  if (opened.count !== before.count + 1 || !last || last.label === before.labels.at(-1) || !sameTail(opened.labels.slice(0, -1), before.labels)) {
    throw new Error(`Cannot identify the case's Safari tab: ${before.count} tabs before, ${opened.count} now, newest ${JSON.stringify(before.labels.at(-1))} before and ${JSON.stringify(last?.label)} now`);
  }
  const close = opened.buttons.filter(button => button.label === "Close" && button.parentIndex === last.index);
  if (close.length !== 1) throw new Error("Cannot identify the case tab's Close button");
  const after = await safari.batch(close[0]!.ref);
  const left = ordinaryTabs(after.nodes);
  if (left.count !== before.count || !sameTail(left.labels, before.labels)) throw new Error("Safari tabs did not return to their state before the case");
  return { nodes: after.nodes, closed: last.label };
}

/** A case is green only with every smoke phase passing, in order, and a native tap that changed the counter. */
export function nativeCase(box: Box, phases: PhaseResult[], startedAt: string): SmokeCase {
  const failures: { phase: string; error: string }[] = phases.flatMap(result => result.status === "fail" ? [{ phase: result.phase, error: result.error }] : []);
  const click = phases.find(result => result.phase === "click");
  if (!failures.length && phases.map(result => result.phase).join() !== smokePhases.join()) failures.push({ phase: "evidence", error: "Smoke requires startup, install, dev, render, click and cleanup, in order" });
  if (!failures.length && (click?.status !== "pass" || object(click.evidence).trusted !== true)) failures.push({ phase: "evidence", error: "Smoke requires a native tap with a verified counter change" });
  const cleanup = phases.find(result => result.phase === "cleanup") ?? null;
  return { id: boxId(box), box, source: null, status: failures.length ? "fail" : "pass", phases, cleanup, failures,
    attempt: { startedAt, finishedAt: new Date().toISOString(), phases, browser: { ...nativeCapabilities } } };
}
