const rejected = [
  ">=2.*.18446744073709551616+2",
  "2.x.18446744073709551616 || *",
  "* || 2.X.18446744073709551616",
  ">=2.*.10",
  "*.2.3",
  ">=18446744073709551616",
  "1 - 18446744073709551616",
];

for (const range of rejected) {
  if (Bun.semver.satisfies("2.0.0", range)) throw new Error(`accepted ${range}`);
}

for (const range of [
  "1.0.0 - 2.*.18446744073709551616",
  "2.*.18446744073709551616 - 3.0.0",
  "1.0.0 - 2.*.10",
  ">=2.*",
]) {
  if (!Bun.semver.satisfies("2.0.0", range)) throw new Error(`rejected ${range}`);
}

if (Bun.semver.satisfies("2.0.0", ">*")) throw new Error("accepted empty range");
console.log("semver wildcard numeric tokens ok");
