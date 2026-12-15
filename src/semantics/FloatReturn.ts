import {
  AssignExpression,
  instructionExprs,
  type IRBasicBlock,
  type IRFunction,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";

/**
 * An AArch64 function without a known prototype returns a floating value
 * when every path to a return writes d0 (or s0) after its last call and
 * nothing writes the integer result register x0/w0.
 */
export function recoverFloatReturn(
  fn: IRFunction,
  convention: string,
  exactSignature: boolean,
  swiftARM64?: { result?: string },
): void {
  if (fn.attributes.noreturn || exactSignature) return;
  if (swiftARM64?.result) {
    // A known Swift type outranks incidental integer writes (e.g. ARC).
    const result = swiftARM64.result;
    if (result === "Double" || result === "Float") {
      fn.returnRegister = result === "Double" ? "d0" : "s0";
      fn.returnType = TypeInfo.float(result === "Double" ? 64 : 32);
    }
    return;
  }
  if (convention !== "arm64" && !swiftARM64) return;
  if (fn.returnType && !isInteger(fn.returnType) && !isFloat(fn.returnType)) {
    return;
  }
  if (fn.returnRegister && !/^[xw]0$/.test(fn.returnRegister)) return;
  const writes = (inst: { expr?: unknown }, names: RegExp) =>
    instructionExprs(inst as any).some((effect) =>
      effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      names.test(effect.dst.register.name)
    );
  const blocks = [...fn.basicBlocks.values()];
  if (
    blocks.some((block) =>
      block.instructions.some((inst) => writes(inst, /^[xw]0$/))
    )
  ) return;

  const widths = new Set<32 | 64>();
  const visiting = new Set<IRBasicBlock>();
  // The last FP result write before `end` in `block`, else in every predecessor.
  const reaches = (block: IRBasicBlock, end: number): boolean => {
    for (let index = end - 1; index >= 0; index--) {
      const inst = block.instructions[index];
      if (inst.isCall()) return false;
      if (writes(inst, /^d0$/)) return widths.add(64), true;
      if (writes(inst, /^s0$/)) return widths.add(32), true;
    }
    if (!block.predecessors.size || visiting.has(block)) return false;
    visiting.add(block);
    const all = [...block.predecessors].every((pred) =>
      reaches(pred, pred.instructions.length)
    );
    visiting.delete(block);
    return all;
  };
  const returns = blocks.flatMap((block) =>
    block.instructions.flatMap((inst, index) =>
      inst.isReturn() && inst.mnemonic === "ret" ? [{ block, index }] : []
    )
  );
  if (
    !returns.length ||
    !returns.every(({ block, index }) => reaches(block, index)) ||
    widths.size !== 1
  ) return;
  const bits = [...widths][0];
  fn.returnRegister = bits === 32 ? "s0" : "d0";
  fn.returnType = TypeInfo.float(bits);
}

/** A guessed integer result, which r2 assumes when it knows nothing. */
function isInteger(type: TypeInfo): boolean {
  return !type.isPointer &&
    /^(?:u?int\d*(?:_t)?|(?:unsigned |signed )?(?:long|int|short))$/.test(
      type.name,
    );
}

function isFloat(type: TypeInfo): boolean {
  return type.name === "float" || type.name === "double";
}
