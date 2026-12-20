#!/usr/bin/env -S deno run --allow-read --allow-run=r2,radius2
import { isAddress } from "../r2/AddressRange.ts";
import { instructions } from "./AArch64.ts";
import { queries, type Query } from "./Contract.ts";

const decoder = new TextDecoder();
function load(file: string, address: string) {
  const entry = Number(address);
  if (!/^(0x[\da-f]+|\d+)$/i.test(address) || !isAddress(entry) || entry % 4) {
    throw Error("expected an aligned address");
  }
  const raw = file.startsWith("hex://");
  if (raw && !/^hex:\/\/(?:[\da-f]{8})+$/i.test(file)) {
    throw Error("expected complete A64 words in byte order");
  }
  const target = raw ? file : Deno.realPathSync(file);
  function r2(command: string) {
    const proc = new Deno.Command("r2", {
      args: [
        "-N",
        "-q",
        ...(raw ? ["-a", "arm", "-b", "64"] : []),
        "-c",
        command,
        target,
      ],
    }).outputSync();
    if (!proc.success || !proc.stdout.length) {
      throw Error("r2 failed: " + decoder.decode(proc.stderr));
    }
    return JSON.parse(decoder.decode(proc.stdout));
  }
  if (!raw) {
    const { bin } = r2("ij");
    if (bin?.arch !== "arm" || bin.bits !== 64 || bin.endian !== "little") {
      throw Error("expected little-endian AArch64");
    }
  }
  const [fn] = r2("s " + entry + ";af;agfj");
  if (fn?.addr !== entry) throw Error("no function at requested address");
  return { code: instructions(fn), entry };
}

async function solve(query: Query): Promise<Record<string, string> | null> {
  const child = new Deno.Command("radius2", {
    args: ["--solve"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  const output = child.output();
  try {
    await writer.write(new TextEncoder().encode(query.smt));
    await writer.close();
  } catch (error) {
    await output;
    throw error;
  }
  const proc = await output;
  if (!proc.success) {
    throw Error(
      query.label + ": radius2 --solve failed: " + decoder.decode(proc.stderr),
    );
  }
  const result = JSON.parse(decoder.decode(proc.stdout));
  if (result?.status === "unsat") return null;
  if (result?.status !== "sat") {
    throw Error(query.label + ": solver returned " + result?.status);
  }
  for (const name of query.variables) {
    const value = result.model?.[name];
    if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
      throw Error("invalid model for " + name);
    }
  }
  return result.model;
}

async function main() {
  const exportSmt = Deno.args[0] === "--smt2";
  const args = exportSmt ? Deno.args.slice(1) : Deno.args;
  const [file, address, spec] = args;
  if (args.length !== 3) {
    throw Error(
      "usage: src/verify/main.ts [--smt2] BINARY|hex://BYTES ADDRESS CONTRACT.json|JSON",
    );
  }
  const contract = JSON.parse(
    spec.trimStart().startsWith("{") ? spec : await Deno.readTextFile(spec),
  );
  const { code, entry } = load(file, address);
  const [pre, ...checks] = queries(code, entry, contract);
  if (exportSmt) {
    for (const q of [pre, ...checks]) {
      console.log("; " + JSON.stringify(q.label));
      console.log(q.smt + "(reset)");
    }
    return 0;
  }
  if ((await solve(pre)) === null) throw Error("unsatisfiable requires");
  let failed = false;
  for (const check of checks) {
    const model = await solve(check);
    if (model === null) console.log("PROVED", check.label);
    else {
      console.log("REFUTED", check.label);
      console.log("Entry registers (omitted registers are zero)");
      console.log(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(model).filter(([name, value]) =>
              name === "other" || BigInt(value) !== 0n
            ),
          ),
        ),
      );
      failed = true;
    }
  }
  return failed ? 1 : 0;
}
if (import.meta.main) {
  try {
    Deno.exitCode = await main();
  } catch (e) {
    console.error("INCONCLUSIVE", e instanceof Error ? e.message : String(e));
    Deno.exitCode = 2;
  }
}
