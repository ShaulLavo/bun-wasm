import { GuestFileReader, type GuestRoots } from "./guest-file";

declare const playground: { fs?: GuestRoots };
declare global { var __goalsReadAngularDiagnostic: ((input: { path: string; deadline: number }) => Promise<string>) | undefined; }

async function readDiagnostic(input: { path: string; deadline: number }): Promise<string> {
  if (Date.now() >= input.deadline) throw new Error("Failure observation deadline expired");
  const reader = new GuestFileReader(playground.fs, () => {
    if (Date.now() >= input.deadline) throw new Error("Failure observation deadline expired");
  });
  // Leave cancellation time inside the existing outer observation deadline.
  const timer = setTimeout(() => reader.close(), Math.max(0, input.deadline - Date.now() - 25));
  try {
    const { bytes, size } = await reader.read(input.path, 16_384, true);
    const lines = new TextDecoder().decode(bytes).split("\n");
    const truncated = size > bytes.length || lines.length > 100;
    return `${truncated ? "[truncated to last 16 KiB / 100 lines]\n" : ""}${lines.slice(-100).join("\n")}`;
  } finally {
    clearTimeout(timer);
    reader.close();
  }
}

globalThis.__goalsReadAngularDiagnostic = readDiagnostic;
