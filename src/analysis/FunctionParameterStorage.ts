import {
  type AstNode,
  CallExpr,
  ConstExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst, variableWrite } from "../ast/AstTraversal.ts";
import {
  instructionHasStateBarrier,
  type IRFunction,
  TypeInfo,
} from "../ir/IR.ts";
import type { FunctionType } from "../ir/IRTypes.ts";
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
