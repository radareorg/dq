#!/usr/bin/env -S deno run --allow-read --allow-run=r2,z3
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

async function solve(query: Query, model = false) {
  const child = new Deno.Command("z3", {
    args: ["-in", "-T:10"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  const script = query.smt +
    (model ? `(get-value (${query.variables.join(" ")}))\n` : "");
  const output = child.output();
  await writer.write(new TextEncoder().encode(script));
  await writer.close();
  const proc = await output;
  const text = decoder.decode(proc.stdout).trim();
  if (
    !proc.success ||
    !(model ? text.startsWith("sat\n(") : ["sat", "unsat"].includes(text))
  ) throw Error(query.label + ": " + text + " " + decoder.decode(proc.stderr));
  return text;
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
  if (await solve(pre) !== "sat") throw Error("unsatisfiable requires");
  let failed = false;
  for (const check of checks) {
    if (await solve(check) === "unsat") console.log("PROVED", check.label);
    else {
      console.log("REFUTED", check.label);
      const model = (await solve(check, true)).slice(4);
      console.log("Entry registers (omitted registers are zero)");
      const compact = model.replace(/\(x\d+ #x0+\)/g, "").replace(/\s+/g, " ");
      console.log(compact);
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
