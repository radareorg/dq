#!/usr/bin/env -S deno run --allow-read --allow-run
// Unit test aggregator: runs every test/*-test.ts in a subprocess and prints
// one consolidated summary. A test file passes when it exits 0.
//
// Usage: deno run --allow-read --allow-run harness/unit.ts [filter...]

const testDir = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const filter = Deno.args;

const files: string[] = [];
for await (const f of Deno.readDir(testDir)) {
  if (f.isFile && f.name.endsWith("-test.ts")) {
    if (filter.length === 0 || filter.some((p) => f.name.includes(p))) {
      files.push(f.name);
    }
  }
}
files.sort();

let pass = 0;
const failed: string[] = [];
for (const file of files) {
  const proc = new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-read", `${testDir}/${file}`],
    stdout: "piped",
    stderr: "piped",
  });
  const res = await proc.output();
  if (res.success) {
    pass++;
    console.log(`PASS ${file}`);
  } else {
    failed.push(file);
    console.log(`FAIL ${file}`);
    const out = new TextDecoder().decode(res.stdout);
    const err = new TextDecoder().decode(res.stderr);
    for (const line of (out + err).split("\n")) {
      if (line.trim()) console.log(`    ${line}`);
    }
  }
}

console.log("==== unit summary ====");
console.log(`PASS: ${pass}  FAIL: ${failed.length}  (${files.length} files)`);
if (failed.length > 0) {
  console.log(`failed: ${failed.join(", ")}`);
  Deno.exit(1);
}
