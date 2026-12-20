#!/usr/bin/env -S deno run --allow-read --allow-run=r2,radius2
import { targetFor } from "./Targets.ts";
import { infer } from "./Infer.ts";
import { exportQuery, readModel, report } from "./Results.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { instructions } from "./Machine.ts";
import { queries, type Query } from "./Contract.ts";

const decoder = new TextDecoder();
function load(file: string, address: string, arch: string) {
  const machine = targetFor(arch).r2Arch;
  const entry = Number(address);
  if (!/^(0x[\da-f]+|\d+)$/i.test(address) || !isAddress(entry) || entry % 4) {
    throw Error("expected an aligned address");
  }
  const raw = file.startsWith("hex://");
  if (raw && !/^hex:\/\/(?:[\da-f]{8})+$/i.test(file)) {
    throw Error("expected complete four-byte words in byte order");
  }
  const target = raw ? file : Deno.realPathSync(file);
  function r2(command: string) {
    const proc = new Deno.Command("r2", {
      args: [
        "-N",
        "-q",
        ...(raw ? ["-a", machine, "-b", "64"] : []),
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
    if (bin?.arch !== machine || bin.bits !== 64 || bin.endian !== "little") {
      throw Error("binary does not match contract architecture");
    }
  }
  function readFunction(entry: number) {
    const [fn] = r2("s " + entry + ";af;agfj");
    if (fn?.addr !== entry) throw Error("no function at requested address");
    return instructions(fn);
  }
  return { code: readFunction(entry), entry, readFunction };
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
  return readModel(query, decoder.decode(proc.stdout));
}

async function main() {
  const inference = Deno.args[0] === "--infer";
  const exportSmt = Deno.args[0] === "--smt2";
  const args = exportSmt || inference ? Deno.args.slice(1) : Deno.args;
  const [file, address, spec] = args;
  if (args.length !== 3 && !(inference && args.length === 2)) {
    throw Error(
      "usage: src/verify/main.ts [--smt2] BINARY|hex://BYTES ADDRESS CONTRACT.json|JSON or --infer BINARY ADDRESS [aarch64|rv64]",
    );
  }
  const specFile = inference ? undefined : JSON.parse(
    spec.trimStart().startsWith("{") ? spec : await Deno.readTextFile(spec),
  );
  const { code, entry, readFunction } = load(
    file,
    address,
    inference ? spec : specFile.arch,
  );
  const contract = inference ? infer(code, entry, spec) : specFile;
  const checks = queries(code, entry, contract, readFunction);
  if (exportSmt) {
    for (const q of checks) {
      console.log(exportQuery(q));
    }
    return 0;
  }
  let failed = false;
  for (const check of checks) {
    const model = await solve(check);
    if (check.requireSat || check.requireUnsat) continue;
    if (inference && model !== null) {
      throw Error("inferred contract failed verification");
    }
    if (!inference) console.log(report(check, model));
    if (model !== null) failed = true;
  }
  if (inference) console.log(JSON.stringify(contract));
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
