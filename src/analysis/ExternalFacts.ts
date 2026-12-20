import type { ArchModel } from "../arch/ArchUtils.ts";
import type { IRFunction } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import { type AstNode, CallExpr, SwitchNode } from "../ast/HighLevelAST.ts";
import {
  ConstantExpression,
  instructionExprs,
  IROpcode,
  MemoryExpression,
  someIRExpression,
} from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import type { Snapshot } from "../passes/DefinitionState.ts";

export interface EntryAssumption {
  register: string;
  value: bigint;
  source: string;
  fn?: number;
}

export interface ExternalFacts {
  entries: EntryAssumption[];
  errors: string[];
  samples?: Observation[];
  memory?: MemorySample[];
}

export function entryViews(
  arch: ArchModel,
  entries: EntryAssumption[],
  fn?: IRFunction,
) {
  const views = new Map<string, { value: bigint; origin: EntryAssumption }>();
  const rejected = new Set<string>();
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
        rejected.add(view);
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
    if (
      arch.isZeroRegister(name) ||
      [...rejected].some((key) =>
        key === view.origin.register ||
        arch.registerBitOffset(key, view.origin.register) !== undefined
      )
    ) {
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
export type Observation = RegisterSample | TargetSample | SlotSample;
interface SlotSample extends Sample {
  kind: "slot";
  scope: "entry" | "return";
  index: number;
}
export interface TargetSample extends Sample {
  kind: "call" | "switch";
  at: number;
  case?: number;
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

/** Attach candidates to recovered sites. Never write targetAddr, branchTargets
 * or switch cases, which are consumed as control flow by later passes. */
export function annotateObservations(
  fn: IRFunction,
  arch: ArchModel,
  snapshots: Map<number, Snapshot>,
  body: AstNode,
  host: Radare2Interface,
) {
  const blocks = [...fn.basicBlocks.values()];
  const sites = new Map(
    blocks.flatMap((b) => b.instructions.map((i) => [i.addr, i] as const)),
  );
  const targets = new Map<number, CallExpr | SwitchNode>();
  if (fn.samples?.some((s) => s.kind === "call" || s.kind === "switch")) {
    walkAst(body, (node) => {
      if (
        node instanceof SwitchNode ||
        node instanceof CallExpr &&
          (!node.callKind || node.callee || node.targetAddr !== undefined)
      ) targets.set(node.addrRange[0], node);
    });
  }
  for (const sample of fn.samples ?? []) {
    if (sample.kind === "slot") {
      const cc = fn.callingConvention;
      const { scope, index, bits } = sample;
      const reg = scope === "entry" ? cc?.args[index] : cc?.rets?.[index] ??
        (index === 0 ? fn.returnRegister ?? cc?.ret : undefined);
      const width = reg && arch.getRegisterSizes().get(reg);
      if (!reg || !width || bits > width) {
        fn.diagnostics.push("/* reflow: unresolved or oversized ABI slot */");
        continue;
      }
      fn.factNotes.push(
        "observed " + (scope === "entry" ? "argument" : "result") + "[" +
          index + "] " + reg + ":" + bits + " = " + sampleText(sample),
      );
      continue;
    }
    if (sample.kind !== "register") {
      const { kind, at, source, raw } = sample;
      const inst = sites.get(at);
      const table = kind === "switch"
        ? blocks.find((b) => b.switchOp?.addr === at)?.switchOp
        : undefined;
      const node = targets.get(at);
      if (
        kind === "call"
          ? inst?.opcode !== IROpcode.Call
          : !table && !(node instanceof SwitchNode) &&
            inst?.opcode !== IROpcode.Jmp
      ) {
        fn.diagnostics.push("/* reflow: target sample does not match site */");
        continue;
      }
      const address = Number(sample.value);
      const fixed = kind === "call"
        ? inst?.callTargetAddr ??
          (node instanceof CallExpr ? node.targetAddr : undefined)
        : table?.cases.find((c) => c.value === sample.case)?.jump;
      const name = host.getNameAt?.(address) ?? undefined;
      const conflict = fixed !== undefined && fixed !== address;
      const label = sample.case === undefined ? "" : " case " + sample.case;
      fn.factNotes.push(
        "observed " + kind + " 0x" + at.toString(16) + label + " -> " +
          sampleText(sample) + (name ? " " + name : "") +
          (conflict ? " conflicts with static target" : ""),
      );
      if (
        !conflict &&
        (kind === "call" && node instanceof CallExpr ||
          kind === "switch" && node instanceof SwitchNode)
      ) {
        (node.observedTargets ??= []).push({
          address,
          source,
          raw: "0x" + raw.toString(16),
          name,
          case: sample.case,
        });
      }
      continue;
    }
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

export interface MemorySample extends Sample {
  at: number;
  bytes: number[];
  name: string;
}

/** Check the original access before optimization can fold immutable storage.
 * Never install a dump as loader bytes, a symbol or a reaching definition. */
export function annotateMemory(
  fn: IRFunction,
  memory: MemorySample[],
  host: Radare2Interface,
) {
  const captures = memory.filter((m) => m.fn === fn.addr);
  if (!captures.length) return;
  const instructions = new Map(
    [...fn.basicBlocks.values()].flatMap((b) =>
      b.instructions.map((i) => [i.addr, i] as const)
    ),
  );
  for (const sample of captures) {
    const { at, bytes, name } = sample;
    const inst = instructions.get(at);
    const start = Number(sample.value);
    const inside = (addr?: number) =>
      addr !== undefined && addr >= start && addr - start < bytes.length;
    const matches = inst &&
      (inside(inst.ptr) || instructionExprs(inst).some((e) =>
        someIRExpression(e, (x) =>
          x instanceof MemoryExpression && !x.memref.base && !x.memref.index &&
          inside(x.memref.offset))
      ) ||
        fn.samples?.some((s) =>
          s.kind === "register" && s.scope === "before" && s.at === at &&
          s.source === sample.source && s.bits === sample.bits &&
          inside(Number(s.value))
        ));
    if (!matches) {
      fn.diagnostics.push(
        "/* reflow: unmatched memory sample at 0x" + at.toString(16) + " */",
      );
      continue;
    }
    const fixed = host.readReadOnlyBytes?.(start, bytes.length);
    const conflict = fixed?.some((b, i) =>
      b !== bytes[i]
    );
    fn.factNotes.push(
      `observed ${name}[${bytes.length}] before 0x${at.toString(16)} at ${
        sampleText(sample)
      }` + (conflict ? " conflicts with read-only bytes" : ""),
    );
  }
}
