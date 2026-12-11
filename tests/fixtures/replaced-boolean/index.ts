// A program that replaces the global Boolean must not change what the runtime does.
// Bun.Cookie and expect load lazily, so their modules are evaluated after the replacement.
globalThis.Boolean = ((value: unknown) => !value) as unknown as BooleanConstructor;

const { expect } = await import("bun:test");
expect(1).toBeTruthy();
expect(0).not.toBeTruthy();
expect("").toBeFalsy();
console.log("matchers: ok");

const cookie = new Bun.Cookie("a", "b", { secure: true, httpOnly: false });
console.log("cookie:", cookie.secure, cookie.httpOnly);

const event = new Event("ping", { bubbles: true });
console.log("event:", event.bubbles, event.cancelable);
