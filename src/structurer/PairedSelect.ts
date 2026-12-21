import {
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  type FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableNames, variableWrite } from "../ast/AstTraversal.ts";
import type { IRFunction } from "../ir/IR.ts";

// An EQ select may overwrite the input to CMP while leaving its flags
// live for a second select. Capture the predicate before the first write.
export function bindPairedSelect(fn: FunctionNode, ir: IRFunction) {
  const body = fn.body.statements;
  let used: Set<string> | undefined;
  for (let i = 1; i < body.length; i++) {
    const second = variableWrite(body[i])?.value;
    if (
      !(second instanceof ConditionalExpr) ||
      !(second.condition instanceof VarRefExpr) ||
      second.condition.name !== "zf"
    ) continue;
    const prev = variableWrite(body[i - 1]);
    const first = prev?.value;
    if (!prev || !(first instanceof ConditionalExpr)) continue;
    const test = first.condition;
    if (
      !(test instanceof BinaryExpr) || test.op !== "==" || test.floating ||
      test.floatCompareBits ||
      !(test.left instanceof VarRefExpr) || test.left.name !== prev.name ||
      !(test.right instanceof ConstExpr) || Number(test.right.value) !== 0
    ) continue;
    const pc = body[i - 1].addrRange[0];
    if (body[i].addrRange[0] !== pc + 4) continue;
    const block = [...ir.basicBlocks.values()].find((b) =>
      b.instructions.some((inst) => inst.addr === pc)
    );
    if (!block) continue;
    const ops = block.instructions,
      index = ops.findIndex((inst) => inst.addr === pc);
    const cmp = ops[index - 1], a = ops[index], b = ops[index + 1];
    if (
      cmp?.mnemonic !== "cmp" || cmp.addr !== pc - 4 || a.mnemonic !== "csel" ||
      b?.mnemonic !== "csel" || b.addr !== pc + 4 || a.condCode !== "eq" ||
      b.condCode !== "eq"
    ) continue;
    if (!used) {
      used = variableNames(body, true);
      for (const p of fn.signature.parameters) used.add(p.name);
    }
    let name = "is_equal";
    for (let suffix = 2; used.has(name); suffix++) name = "is_equal_" + suffix;
    used.add(name);
    const bool = { name: "bool", size: 8, isPointer: false, isArray: false };
    body.splice(
      i - 1,
      0,
      new VariableDeclNode([cmp.addr, pc], name, bool, test),
    );
    first.condition = new VarRefExpr(test.addrRange, name, bool);
    second.condition = new VarRefExpr(second.condition.addrRange, name, bool);
    i++;
  }
}
