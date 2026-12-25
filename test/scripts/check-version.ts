#!/usr/bin/env -S deno run --allow-read --allow-run --allow-env
import { VERSION } from "../../src/version.ts";

const r2 = Deno.env.get("R2") || "r2";
const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
const expected = VERSION;
const decoder = new TextDecoder();

function run(command: string): string {
  const result = new Deno.Command(r2, {
    args: [
      "-NN",
      "-q",
      "-e",
      "scr.color=false",
      "-i",
      plugin,
      "-c",
      command,
      "malloc://128",
    ],
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).outputSync();
  const output = decoder.decode(result.stdout).trim();
  if (!result.success) {
    throw Error(`${decoder.decode(result.stderr)}\n${output}`);
  }
  return output;
}

const version = run("pdq-v");
if (version !== `r2dq ${expected}`) {
  throw Error(`Expected r2dq ${expected}, got: ${version}`);
}
if (!run("pdq?").includes("pdq-v")) {
  throw Error("pdq? does not list pdq-v");
}
console.log(`PASS ${version}`);
