import { SharedFilesystem as Filesystem } from "../../node_modules/waffle/browser/shared-fs.ts";
export * from "../../node_modules/waffle/browser/shared-fs.ts";

const initialParams = new URLSearchParams(location.search);
const pause = initialParams.has("pause-startup") && !sessionStorage.getItem("startup-paused");
let writesUntilFailure: number | undefined;
const state = { paused: false, resume: () => {}, failWriteAfter: (count: number) => { writesUntilFailure = count; } };
Object.assign(globalThis, { startupFilesystem: state });

/** The page's real filesystem with test-controlled faults: a paused startup, a failed startup and a failed write. */
export class SharedFilesystem extends Filesystem {
  // Fault the real owner: page capabilities deliberately cannot be monkey-patched.
  override async writeFile(path: string, content: string | Uint8Array, options?: Parameters<Filesystem["writeFile"]>[2]): Promise<void> {
    if (writesUntilFailure !== undefined) {
      if (writesUntilFailure > 0) --writesUntilFailure;
      if (writesUntilFailure === 0) throw new Error("interrupted reset");
    }
    await super.writeFile(path, content, options);
  }
  override async mkdirp(path: string): Promise<void> {
    await super.mkdirp(path);
    if (path === "/tmp" && new URLSearchParams(location.search).has("fail-startup") && !sessionStorage.getItem("startup-failed")) {
      sessionStorage.setItem("startup-failed", "1");
      throw new Error("injected filesystem startup failure");
    }
    if (!pause || path !== "/tmp") return;
    sessionStorage.setItem("startup-paused", "1");
    state.paused = true;
    await new Promise<void>(resolve => { state.resume = resolve; });
    await this.flush();
  }
}
