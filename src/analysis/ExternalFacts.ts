import type { ArchModel } from "../arch/ArchUtils.ts";
import type { IRFunction } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

export interface EntryAssumption {
  register: string;
  value: bigint;
  source: string;
  fn?: number;
}

export interface ExternalFacts {
  entries: EntryAssumption[];
  errors: string[];
  samples?: RegisterSample[];
}

export function entryViews(
  arch: ArchModel,
  entries: EntryAssumption[],
  fn?: IRFunction,
) {
  const views = new Map<string, { value: bigint; origin: EntryAssumption }>();
  const rejected = new Set<EntryAssumption>();
  const sizes = arch.getRegisterSizes();
  for (const origin of entries) {
    if (origin.fn !== undefined && origin.fn !== fn?.addr) continue;
    const name = origin.register;
    for (const view of new Set([name, ...arch.overlappingRegisters(name)])) {
      const offset = name === view ? 0 : arch.registerBitOffset(view, name);
      if (offset === undefined) continue;
      const value = BigInt.asUintN(
        sizes.get(view) ?? 64,
        origin.value >> BigInt(offset),
      );
      const prior = views.get(view);
      const zero = arch.isZeroRegister(view);
      if ((zero && value !== 0n) || (prior && prior.value !== value)) {
        rejected.add(origin);
        if (prior) rejected.add(prior.origin);
        fn?.diagnostics.push(
          `/* reflow: conflicting entry values for ${view} (${origin.source} vs ${
            zero ? "hardware zero" : prior!.origin.source
          }) */`,
        );
      }
      views.set(view, { value, origin });
    }
  }
  for (const [name, view] of views) {
    if (rejected.has(view.origin) || arch.isZeroRegister(name)) {
      views.delete(name);
    }
  }
  return views;
}

export function assumptionNote(
  origin: EntryAssumption,
  host: Radare2Interface,
) {
  const address = Number(origin.value);
  const flag = Number.isSafeInteger(address) && address > 0
    ? host.getFlagAt?.(address)
    : undefined;
  const symbol = flag?.addr === address ? " -> " + flag.name : "";
  return `assume ${origin.register}=0x${
    origin.value.toString(16)
  } (${origin.source})${symbol}`;
}

export interface Sample {
  fn: number;
  source: string;
  bits: number;
  raw: bigint;
  value: bigint;
}
export interface RegisterSample extends Sample {
  kind: "register";
  register: string;
  scope: "entry" | "before" | "after" | "return";
  at?: number;
}

export function sampleText(sample: Sample) {
  const raw = "0x" + sample.raw.toString(16);
  return (sample.value === sample.raw
    ? raw
    : raw + " -> 0x" + sample.value.toString(16)) + " (" + sample.source + ")";
}

import { ConstantExpression } from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import type { Snapshot } from "../passes/DefinitionState.ts";

export function annotateRegisters(
  fn: IRFunction,
  arch: ArchModel,
  snapshots: Map<number, Snapshot>,
) {
  const sites = new Set(
    [...fn.basicBlocks.values()].flatMap((b) =>
      b.instructions.map((i) => i.addr)
    ),
  );
  for (const sample of fn.samples ?? []) {
    const { scope, at, register, bits } = sample;
    if (at !== undefined && !sites.has(at)) {
      fn.diagnostics.push("/* reflow: sample outside function */");
      continue;
    }
    const where = scope + (at === undefined ? "" : " 0x" + at.toString(16));
    let note = `observed ${register}:${bits} ${where} = ${sampleText(sample)}`;
    const key = arch.canonicalRegister(register) ?? register;
    const offset = key === register ? 0 : arch.registerBitOffset(register, key);
    const def = scope === "before"
      ? snapshots.get(at!)?.regs.get(key)
      : undefined;
    if (arch.isZeroRegister(register) && sample.value !== 0n) {
      note += " conflicts with hardware zero";
    } else if (
      def instanceof ConstantExpression && offset !== undefined &&
      def.constant.size >= offset + bits
    ) {
      const value = exactInteger(def.constant.value);
      if (
        value !== undefined &&
        BigInt.asUintN(bits, value >> BigInt(offset)) !== sample.value
      ) note += " conflicts with static value";
    }
    fn.factNotes.push(note);
  }
}
