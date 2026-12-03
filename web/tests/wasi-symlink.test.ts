import { expect, test } from "bun:test";
import { host } from "./wasi-host-fixture";

const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

for (const target of ["../outside", "/outside", "sub/../../outside"]) {
  test(`a supported symlink cannot escape a directory capability through ${target}`, async () => {
    const h = await host();
    try {
      expect(h.calls.path_symlink(256, h.path(target), 3, 512, h.path("link", 512))).toBe(0);
      expect(await h.fs.lookup("/allowed/link")).toMatchObject({ kind: "symlink", target });
      expect(h.open("link").result).toBe(32);
      expect(h.calls.path_open(3, 1, 256, h.path("link"), 0, 2n, 0n, 0, 1024)).toBe(63);
      expect(decode(await h.fs.readFile("/outside"))).toBe("outside");
      expect((await h.fs.lookup("/allowed/inside"))?.kind).toBe("file");
    } finally { await h.dispose(); }
  });
}

test("a supported symlink follows an ordinary target inside the directory capability", async () => {
  const h = await host();
  try {
    expect(h.calls.path_symlink(256, h.path("inside"), 3, 512, h.path("link", 512))).toBe(0);
    expect(h.calls.path_open(3, 1, 256, h.path("link"), 0, 2n, 0n, 0, 1024)).toBe(0);
    expect(decode(await h.fs.readFile("/allowed/link"))).toBe("inside");
  } finally { await h.dispose(); }
});
