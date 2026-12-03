import type { Runtime } from "waffle";
import type { RuntimeSupervisor } from "waffle/adapter/host";
import type { HostLauncher, HostProcessService } from "waffle/adapter/host";
import type { ProcessContext, ProcessExit } from "waffle/adapter/host";
import { ProcessError } from "waffle/adapter/host";
import { startFailureErrno } from "./package-start-diagnostic.js";
import { describeStartError, diagnosticBytes, diagnosticText } from "./package-start-diagnostic.js";
import { normalize } from "waffle/adapter/worker";
import { ContinuationIO } from "./package-continuation-io.js";
import { Errno } from "waffle";
import type { FilesystemIdentity } from "waffle/adapter/host";
import { announcement, scriptDiagnostic, startupDiagnostic } from "./package-continuation-diagnostics.js";
import { PackageChildren } from "./package-continuation-children.js";
import { parsePackagePlan, type PackagePhase, type PackagePlan } from "./package-continuation-plan.js";

type Service = HostProcessService;
type ChildResult = { readonly exit: ProcessExit; readonly diagnostic: string; readonly status: number };
class Revoked extends Error {}

class LocalWork {
  readonly abort = new AbortController();
  check(): void { if (this.abort.signal.aborted) throw new Revoked(); }
  revoke = (): void => { this.abort.abort(); };

  async wait<T>(pending: Promise<T>): Promise<T> {
    this.check();
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(new Revoked());
    this.abort.signal.addEventListener("abort", cancel, { once: true });
    try { return await Promise.race([pending, cancelled.promise]); }
    finally { this.abort.signal.removeEventListener("abort", cancel); }
  }
}

function shared(value: unknown): value is SharedArrayBuffer { return value instanceof SharedArrayBuffer && value.byteLength >= 4; }
function id(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }

function filesystemIdentity(value: unknown): value is FilesystemIdentity {
  if (!value || typeof value !== "object") return false;
  return "owner" in value && id(value.owner) && "posixOwner" in value && id(value.posixOwner)
    && "laneId" in value && id(value.laneId) && "pid" in value && id(value.pid)
    && "ownerEpoch" in value && typeof value.ownerEpoch === "number"
    && "sab" in value && shared(value.sab) && "sections" in value && shared(value.sections) && "allocator" in value && shared(value.allocator)
    && "ownerStates" in value && shared(value.ownerStates) && value.ownerStates.byteLength >= (value.owner + 1) * 4
    && "revocations" in value && Array.isArray(value.revocations) && value.revocations.length > 0 && value.revocations.every(shared)
    && "caller" in value && !!value.caller && typeof value.caller === "object";
}

// WASI errnos for the path failures a cwd stat can report.
const cwdErrnos: Readonly<Record<number, number>> = { [Errno.EACCES]: 2, [Errno.ENOTDIR]: 54, [Errno.ELOOP]: 32, [Errno.ENAMETOOLONG]: 37 };

export function admittedIdentity(context: ProcessContext, service: Service): FilesystemIdentity {
  const transport = service.transportFor(context.pid);
  if (!transport || transport.pid !== context.pid || transport.generation !== context.generation) throw new Error("Package continuation transport identity mismatch");
  const data = transport.data;
  if (!data || typeof data !== "object" || !("filesystem" in data) || !filesystemIdentity(data.filesystem)) throw new Error("Package continuation requires its admitted filesystem identity");
  return data.filesystem;
}

async function access(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, path: string, cwd: string): Promise<number> {
  owner.check();
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const id = supervisor.accessStart(context.pid, path, cwd, wake);
  if (id < 0) return id;
  const cancel = () => { Atomics.add(wake, 0, 1); Atomics.notify(wake, 0); };
  owner.abort.signal.addEventListener("abort", cancel, { once: true });
  try {
    await accessReady(supervisor, context.pid, id, owner, wake);
    owner.check();
    return supervisor.accessTake(context.pid, id);
  } finally {
    owner.abort.signal.removeEventListener("abort", cancel);
    cancelAccess(supervisor, context.pid, id);
  }
}

async function accessReady(supervisor: RuntimeSupervisor, pid: number, id: number, owner: LocalWork, wake: Int32Array): Promise<void> {
  while (!supervisor.accessReady(pid, id)) {
    const observed = Atomics.load(wake, 0);
    owner.check();
    if (!supervisor.accessReady(pid, id)) await owner.wait(Promise.resolve(Atomics.waitAsync(wake, 0, observed).value));
  }
}

function cancelAccess(supervisor: RuntimeSupervisor, pid: number, id: number): void {
  try { supervisor.accessCancel(pid, id); }
  catch (error) { if (!(error instanceof ProcessError) || error.errno !== 8 && error.errno !== 71) throw error; }
}

async function which(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, plan: PackagePlan, name: string): Promise<string | null> {
  for (const directory of (plan.env.PATH ?? "").split(":")) {
    const base = directory.startsWith("/") ? directory : directory ? `${plan.cwd}/${directory}` : plan.cwd;
    const candidate = `${base}/${name}`;
    const result = await access(supervisor, context, owner, candidate, plan.cwd);
    if (result === 0) return normalize(candidate, plan.cwd);
    if (result !== -2 && result !== -44 && result !== -54) return null;
  }
  return null;
}

async function findShell(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, plan: PackagePlan): Promise<string> {
  return await which(supervisor, context, owner, plan, "bash") ?? await which(supervisor, context, owner, plan, "sh") ?? "/bin/sh";
}

async function cwdError(context: ProcessContext, owner: LocalWork, filesystem: ContinuationFilesystem, cwd: string): Promise<number> {
  const root = context.descriptors.rootPreopen();
  if (!root || root.resource.kind !== "directory") return 8;
  if (!(root.rightsBase & (1n << 18n))) return 76;
  try {
    const stat = await owner.wait(filesystem.stat(cwd));
    owner.check();
    if (!stat) return 44;
    return stat.kind === "dir" ? 0 : 54;
  } catch (error) {
    owner.check();
    const errno = error && typeof error === "object" && "errno" in error && typeof error.errno === "number" ? cwdErrnos[error.errno] : undefined;
    if (errno === undefined) throw error;
    return errno;
  }
}

async function child(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, children: PackageChildren, executable: string, phase: PackagePhase, plan: PackagePlan): Promise<ChildResult> {
  owner.check();
  const pid = children.reserve({ executable, argv: [executable, "-c", phase.command],
    env: { ...plan.env, npm_lifecycle_event: phase.name, npm_lifecycle_script: phase.original }, cwd: plan.cwd, job: context.job,
    fds: [0, 1, 2].map(fd => ({ parent: fd, child: fd })) });
  const completed = Promise.withResolvers<void>();
  const remove = supervisor.onChildExit(event => { if (event.pid === pid) completed.resolve(); });
  try {
    owner.check();
    await owner.wait(children.flush());
    await owner.wait(supervisor.start(pid));
    if (!supervisor.childExited(context.pid, pid)) await owner.wait(completed.promise);
    owner.check();
    const status = supervisor.startStatus(context.pid, pid);
    const diagnostic = supervisor.spawnDiagnostic(context.pid, pid) ?? "";
    const exit = children.wait(pid);
    await children.flush();
    if (!exit) throw new Error("Package child completion had no consuming result");
    return { exit, diagnostic, status };
  } finally { remove(); }
}

async function write(io: ContinuationIO, owner: LocalWork, text: string): Promise<void> {
  owner.check();
  if (text) await io.write(text);
  owner.check();
}

function admissionErrno(error: unknown): number | null {
  return error instanceof ProcessError ? error.errno : null;
}

async function phaseResult(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, io: ContinuationIO, children: PackageChildren, filesystem: ContinuationFilesystem, plan: PackagePlan, phase: PackagePhase): Promise<ProcessExit> {
  await write(io, owner, announcement(plan, phase));
  const executable = await findShell(supervisor, context, owner, plan);
  const cwdErrno = await cwdError(context, owner, filesystem, plan.cwd);
  if (cwdErrno) {
    await write(io, owner, startupDiagnostic(executable, cwdErrno, "", plan.footer));
    return { kind: "exited", code: 1, status: 1 };
  }
  let result: ChildResult;
  try { result = await child(supervisor, context, owner, children, executable, phase, plan); }
  catch (error) {
    const errno = admissionErrno(error);
    if (errno === null) throw error;
    const diagnostic = diagnosticText(diagnosticBytes(describeStartError(error)));
    await write(io, owner, startupDiagnostic(executable, errno, diagnostic, plan.footer));
    return { kind: "exited", code: 1, status: 1 };
  }
  owner.check();
  if (result.exit.kind === "start-failed") {
    await write(io, owner, startupDiagnostic(executable, startFailureErrno(result.exit.error), result.diagnostic, plan.footer));
    return { kind: "exited", code: 1, status: 1 };
  }
  await write(io, owner, scriptDiagnostic(plan, phase, result.exit));
  return result.exit;
}

async function run(supervisor: RuntimeSupervisor, context: ProcessContext, owner: LocalWork, io: ContinuationIO, children: PackageChildren, filesystem: ContinuationFilesystem, plan: PackagePlan): Promise<ProcessExit> {
  for (const phase of [plan.pre, plan.main, plan.post]) {
    if (!phase) continue;
    owner.check();
    const result = await phaseResult(supervisor, context, owner, io, children, filesystem, plan, phase);
    if (result.kind !== "exited" || result.code !== 0) return result;
  }
  return { kind: "exited", code: 0, status: 0 };
}

function publish(context: ProcessContext, result: ProcessExit): void {
  switch (result.kind) {
    case "exited": context.exit(result.code); return;
    case "signaled": context.defaultSignal(result.code); return;
    case "start-failed": throw new Error("Unrendered package startup failure");
    default: { const exhaustive: never = result; return exhaustive; }
  }
}

type ContinuationFilesystem = Pick<Runtime["filesystem"], "stat">;

/**
 * Page-thread runner for package scripts whose stdio is pipes or terminals. The guest declines
 * the handoff for file or directory stdio and runs those scripts itself.
 */
export function packageContinuation(runtime: Pick<Runtime, "filesystem">): HostLauncher {
  return (context, service) => launchContinuation(runtime.filesystem, context, service);
}

function launchContinuation(filesystem: ContinuationFilesystem, context: Parameters<HostLauncher>[0], service: Service) {
    const owner = new LocalWork();
    const unregister = context.registerRevocation(owner.revoke);
    let children: PackageChildren | undefined;
    let settlement: Promise<void> | undefined;
    let reported: { readonly error: unknown } | undefined;
    let entered = false;
    const settle = () => settlement ??= Promise.resolve().then(() => children?.dispose());
    const work = Promise.resolve().then(async () => {
      const plan = parsePackagePlan(JSON.parse(context.request.argv[1] ?? "null"));
      const supervisor = await owner.wait(service.ready());
      owner.check();
      const identity = admittedIdentity(context, service);
      const io = new ContinuationIO(context.descriptors, owner.abort.signal);
      const transport = service.transportFor(context.pid);
      if (!transport) throw new Error("Continuation transport disappeared");
      children = new PackageChildren(service, context, transport, identity, () => owner.check());
      service.registerController(context.pid, { filesystem: identity });
      if (!context.started()) return;
      entered = true;
      const result = await run(supervisor, context, owner, io, children, filesystem, plan);
      await settle();
      owner.check();
      publish(context, result);
    });
    // Stop joins settlement, never the rejecting work promise that already selected fail.
    const fence = work.catch(error => {
      if (owner.abort.signal.aborted) return;
      reported = { error };
      if (entered) context.fail(error);
      else context.startFailed(error);
    });
    return { async terminate() {
      owner.revoke();
      await fence;
      try { await settle(); }
      catch (error) { rethrowCleanup(error, reported); }
      finally { unregister(); }
    } };
}

function rethrowCleanup(error: unknown, reported: { readonly error: unknown } | undefined): void {
  if (!reported || error !== reported.error) throw error;
}
