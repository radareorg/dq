import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList, walkAst } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  type IRInstruction,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";

// A branch on a call result can separate it from a second call that
// receives it in the same ABI slot. Recover only a unique fallthrough
// path with a known one-argument prototype and no intervening clobber.
export function recoverCheckedCallResults(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
): void {
  if (
    fn.hasCustomFrame || !arch.isReturnRegister("x0") ||
    arch.registerBitWidth("x0") !== 64
  ) return;
  const uses = new Map<
    number,
    { target: number; branch: IRInstruction; bits: number }
  >();
  for (const block of ir.basicBlocks.values()) {
    const branch = block.instructions.at(-1),
      producer = block.instructions.at(-2);
    if (
      !producer?.isCall() || !branch ||
      !["cbz", "cbnz"].includes(branch.mnemonic ?? "") ||
      branch.fail !== branch.endAddr || producer.endAddr !== branch.addr ||
      producer.conditionalCall || producer.unlifted?.length ||
      producer.callStorage?.returnRegister &&
        producer.callStorage.returnRegister !== "x0" ||
      branch.unlifted?.length
    ) continue;
    const reg = branch.operands[0];
    if (
      !(reg instanceof IRRegister) || !/^[wx]0$/.test(reg.name) ||
      reg.size !== (reg.name === "x0" ? 64 : 32)
    ) continue;
    const next = ir.basicBlocks.get(branch.fail);
    if (
      !next || next.predecessors.size !== 1 || !next.predecessors.has(block)
    ) continue;
    for (const inst of next.instructions) {
      if (inst.unlifted?.length || instructionHasStateBarrier(inst)) break;
      if (inst.isCall()) {
        if (!inst.conditionalCall) {
          uses.set(producer.addr, {
            target: inst.addr,
            branch,
            bits: reg.size,
          });
        }
        break;
      }
      const effects = instructionExprs(inst);
      if (
        !effects.length || inst.isJump() || inst.isReturn() ||
        !effects.every((e) =>
          e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression &&
          !arch.sameRegister(e.dst.register.name, reg.name)
        )
      ) break;
    }
  }
  if (!uses.size) return;
  const names = new Set(fn.signature.parameters.map((p) => p.name));
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode || node instanceof VarRefExpr) {
      names.add(node.name);
    }
  });
  const callOf = (s?: AstNode) =>
    s instanceof ExprStmtNode && s.expr instanceof CallExpr
      ? s.expr
      : undefined;
  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      if (!(stmt instanceof IfNode && stmt.condition instanceof BinaryExpr)) {
        continue;
      }
      const test = stmt.condition;
      if (
        !(test.left instanceof CallExpr && test.right instanceof ConstExpr &&
          test.right.value === 0) ||
        !["==", "!="].includes(test.op)
      ) continue;
      const call = test.left;
      const address = call.addrRange[0];
      const use = uses.get(address);
      if (!use || call.callee || call.typeInfo?.name === "void") continue;
      const { target, branch, bits } = use;
      const previous = callOf(list[i - 1]);
      // The standalone call and the condition represent one instruction.
      if (
        previous && previous.addrRange[0] === address &&
        previous.func === call.func
      ) {
        list.splice(--i, 1);
      }
      // The branch can be inverted by the structurer. Verify the actual
      // register view and the transfer before substituting the value.
      if (
        stmt.elseBlock || (branch.mnemonic === "cbz") !== (test.op === "==")
      ) continue;
      let j = i + 1;
      while (
        list[j] instanceof AssignmentNode && list[j].addrRange[0] < target
      ) j++;
      const user = callOf(list[j]);
      if (
        !user || user.addrRange[0] !== target || user.callee ||
        user.args.length ||
        user.argumentStorage?.[0] !== "x0" || user.parameterTypes?.length !== 1
      ) continue;
      const type = user.parameterTypes[0];
      const shape = parseCTypeShape(type?.name);
      if (
        !type || !shape ||
        (shape.pointerDepth ? 64 : shape.scalar?.bits) !== bits ||
        (!shape.pointerDepth && shape.scalar?.category !== "integer")
      ) continue;
      if (branch.mnemonic === "cbnz") {
        user.args.push(new ConstExpr([branch.addr, branch.endAddr], 0));
        continue;
      }
      const name = "result_" + address.toString(16);
      if (names.has(name)) continue;
      names.add(name);
      list.splice(
        i++,
        0,
        new VariableDeclNode(call.addrRange, name, type, call),
      );
      test.left = new VarRefExpr(call.addrRange, name, type);
      user.args.push(new VarRefExpr(call.addrRange, name, type));
    }
  });
}
