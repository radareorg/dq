import {
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst, variableWrite, walkAst } from "../ast/AstTraversal.ts";
import {
  collectRegisterReads,
  instructionHasStateBarrier,
  type IRFunction,
  TypeInfo,
} from "../ir/IR.ts";
import { visitEntryReads } from "./EntryRegisters.ts";
import { BinaryOperator, type FunctionType } from "../ir/IRTypes.ts";
import {
  formatArguments,
  formatCall,
  FormatSlot,
} from "../semantics/Printf.ts";
import type { VariableReference } from "../r2/RadareInterface.ts";
import { ArchModel } from "../arch/ArchUtils.ts";

/** Minimal parameter shape shared by IR facts and structured signatures. */
export interface LocatedFunctionParameter<T = unknown> {
  name: string;
  type?: T;
  /** Structured-signature spelling of the entry location. */
  storage?: VariableReference;
  /** IR/radare2 spelling of the same entry location. */
  ref?: VariableReference;
}

function parameterLocations(
  parameter: LocatedFunctionParameter,
): string[] {
  const locations: string[] = [];
  if (typeof parameter.storage === "string" && parameter.storage) {
    locations.push(parameter.storage);
  }
  if (
    typeof parameter.ref === "string" && parameter.ref &&
    !locations.includes(parameter.ref)
  ) {
    locations.push(parameter.ref);
  }
  return locations;
}

/**
 * Resolve the source parameter carried by a register at function entry.
 *
 * Explicit storage wins over source-order/ABI position. This matters for
 * ABIs with independent register banks: on AArch64, for example, a jfloat in
 * s0 does not consume x5, so the following integer parameter can still live
 * in x5 even though it is later in the source parameter list.
 */
export function functionParameterIndexForRegister(
  parameters: ReadonlyArray<LocatedFunctionParameter>,
  register: string | undefined,
  arch: ArchModel,
  abiRegisters: readonly string[] = arch.getArgumentRegisters(),
): number {
  if (!register) return -1;

  const stored = parameters.findIndex((parameter) =>
    parameterLocations(parameter).some((location) =>
      arch.sameRegister(location, register)
    )
  );
  if (stored >= 0) return stored;

  const abiIndex = abiRegisters.findIndex((candidate) =>
    arch.sameRegister(candidate, register)
  );
  if (abiIndex < 0 || abiIndex >= parameters.length) return -1;

  // If positional metadata disagrees with an explicit location, it belongs
  // to a different register bank or a later GPR and must not be guessed.
  const candidateLocations = parameterLocations(parameters[abiIndex]);
  if (
    candidateLocations.length > 0 &&
    !candidateLocations.some((location) =>
      arch.sameRegister(location, register)
    )
  ) {
    return -1;
  }
  return abiIndex;
}

export function functionParameterForRegister<T>(
  parameters: ReadonlyArray<LocatedFunctionParameter<T>> | undefined,
  register: string | undefined,
  arch: ArchModel,
  abiRegisters: readonly string[] = arch.getArgumentRegisters(),
): LocatedFunctionParameter<T> | undefined {
  if (!parameters) return undefined;
  const index = functionParameterIndexForRegister(
    parameters,
    register,
    arch,
    abiRegisters,
  );
  return index >= 0 ? parameters[index] : undefined;
}

/** After copy propagation a direct format use can expose an untouched
 * input that ESIL never reads (a wrapper can forward it in place). */
export function bindForwardedDoubles(
  fn: IRFunction,
  sig: FunctionType,
  body: readonly AstNode[],
  arch: ArchModel,
): void {
  const layout = fn.callingConvention?.registerVarargs;
  if (
    !layout || fn.attributes.variadic ||
    fn.basicBlocks.size !== 1 || fn.entryBlock.successors.size
  ) return;
  const calls = fn.entryBlock.instructions.filter((i) => i.isCall());
  if (
    calls.length !== 1 ||
    fn.entryBlock.instructions.some(instructionHasStateBarrier)
  ) return;
  const family = formatCall(calls[0].callTarget);
  if (!family || family.input) return;
  const written = new Set<string>();
  const params = sig.parameters;
  someAst(body, (node) => {
    const write = variableWrite(node);
    if (write) {
      for (const name of arch.overlappingRegisters(write.name)) {
        written.add(name);
      }
    }
    if (!(node instanceof CallExpr)) return false;
    if (node.callee || node.addrRange[0] !== calls[0].addr) return true;
    const fmt = node.args[family.index];
    if (!(fmt instanceof ConstExpr) || typeof fmt.value !== "string") {
      return true;
    }
    const slots = formatArguments(fmt.value);
    if (!slots) return true;
    for (const [i, slot] of slots.entries()) {
      if (slot.slot !== FormatSlot.Double) continue;
      const arg = node.args[family.index + 1 + i];
      if (!(arg instanceof VarRefExpr) || written.has(arg.name)) continue;
      const index = layout.floating.indexOf(arg.name);
      if (index < 0 || !arch.isFloatRegister(arg.name)) continue;
      const declared = layout.sharedPositions
        ? params[index]
        : params.filter((p) =>
          p.type.name === "double" || p.type.name === "float"
        )[index];
      if (declared) {
        const pos = params.indexOf(declared);
        if (
          declared.type.name === "double" &&
          declared.storage === fn.callingConvention?.args[pos] &&
          !written.has(declared.name)
        ) declared.storage = arg.name;
        continue;
      }
      // Independent banks do not establish original interleaving. Preserve
      // the known integer prefix and append only the next contiguous input.
      if (
        sig.returnTypeSource !== "default" || params.some((p, i) =>
          !p.weakType || p.storage !== fn.callingConvention?.args[i]
        ) ||
        index !== (layout.sharedPositions ? params.length : 0)
      ) {
        continue;
      }
      params.push({
        name: "arg" + (params.length + 1),
        type: TypeInfo.float(64),
        storage: arg.name,
      });
    }
    return true;
  });
}

// A full-width calling-convention slot need not be a full-width scalar.
// Require decoded word reads of a still-live input, corroborated by the
// variable access map. Leave pointers, mixed views and unknown uses alone.
export function refineWordInputs(
  fn: IRFunction,
  sig: FunctionType,
  arch: ArchModel,
): void {
  const candidates = new Map<string, string>();
  for (const p of sig.parameters) {
    if (
      p.weakType && typeof p.storage === "string" &&
      /^u?int64_t$/.test(p.type.name) &&
      arch.registerBitWidth(p.storage) === 64 &&
      !arch.isFloatRegister(p.storage)
    ) {
      candidates.set(p.name, p.storage);
    }
  }
  if (!candidates.size) return;
  const live = visitEntryReads(fn, arch, candidates.values());
  const words = new Set<string>();
  for (const block of fn.basicBlocks.values()) {
    for (const inst of block.instructions) {
      const inputs = live.get(inst.addr);
      // The variable map can omit a use, including a memory base.
      if (inputs?.size) {
        const used = new Set<string>();
        collectRegisterReads(inst, used);
        for (const [name, storage] of candidates) {
          if (inputs.has(storage) && used.has(storage)) candidates.delete(name);
        }
      }
      for (const name of inst.variableAccess?.reads ?? []) {
        const storage = candidates.get(name);
        if (!storage) continue;
        const operands = inst.opex?.operands;
        const reads = operands?.filter((o) =>
          o.type === "reg" && typeof o.value === "string" &&
          arch.sameRegister(o.value, storage) && o.rw !== 2
        );
        if (
          !inputs?.has(storage) || !reads?.length ||
          reads.some((o) =>
            o.implicit || o.size !== 4 ||
            arch.registerBitWidth(String(o.value)) !== 32
          ) ||
          operands?.some((o) =>
            arch.sameRegister(o.base, storage) ||
            typeof o.index === "string" && arch.sameRegister(o.index, storage)
          )
        ) {
          candidates.delete(name);
        } else words.add(name);
      }
    }
  }
  for (const p of sig.parameters) {
    if (words.has(p.name) && candidates.has(p.name)) {
      p.type = TypeInfo.integer(32, !p.type.name.startsWith("u"));
    }
  }
}

// A wide register copy can feed only byte or halfword comparisons. Wait
// until copies have been propagated, then require every use of the input
// to observe exactly the same low bits. Equality gives no signedness.
export function refineEqualityInputs(
  sig: FunctionType,
  body: readonly AstNode[],
  arch: ArchModel,
): void {
  if (sig.returnTypeSource !== "default") return;
  const candidates = new Map(
    sig.parameters.filter((p) =>
      p.weakType && typeof p.storage === "string" &&
      arch.isGeneralPurposeRegister(p.storage) &&
      !arch.isFloatRegister(p.storage) &&
      /^u?int(?:32|64)_t$/.test(p.type.name)
    ).map((p) => [p.name, p]),
  );
  if (!candidates.size) return;
  const widths = new Map<string, number>();
  walkAst(body, (node, parent) => {
    if (!(node instanceof VarRefExpr)) return;
    const param = candidates.get(node.name);
    if (!param) return;
    const bits = parent instanceof BinaryExpr && !parent.floating &&
        (parent.op === BinaryOperator.Eq || parent.op === BinaryOperator.Ne)
      ? parent.integer?.bits
      : undefined;
    if (
      (bits !== 8 && bits !== 16) ||
      (widths.has(node.name) && widths.get(node.name) !== bits)
    ) {
      candidates.delete(node.name);
      return;
    }
    widths.set(node.name, bits);
  });
  for (const [name, p] of candidates) {
    const bits = widths.get(name);
    if (bits) p.type = TypeInfo.integer(bits, false);
  }
}
