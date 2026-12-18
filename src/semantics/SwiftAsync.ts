import {
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, IRMemoryRef, IRRegister } from "../ir/IR.ts";
import { swiftAdjustedWord } from "./SwiftABI.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";

// An async leaf can finish without ever suspending. The context's second
// word is its parent continuation. A branch to a different word can start
// child work and must remain visible.
export function recoverSwiftAsyncReturn(
  ast: FunctionNode,
  ir: IRFunction,
  info: SwiftSymbolInfo,
) {
  const block = ir.entryBlock;
  const ops = block?.instructions;
  const [param] = ast.signature.parameters;
  if (
    !ir.isAsync || !info.isAsync || info.throws || info.owner ||
    info.wrappers.length || info.kind !== "function" ||
    info.resultNominal?.name !== "Swift.Int" ||
    info.params.length !== 1 || info.paramNominals?.[0]?.name !== "Swift.Int" ||
    ast.signature.parameters.length !== 1 || param.storage !== "x0" ||
    ir.callingConvention?.name !== "swift" ||
    ir.callingConvention.args[0] !== "x0" || ir.returnRegister !== "x0" ||
    ir.attributes.noreturn || ir.attributes.variadic ||
    ir.attributes.interrupt ||
    ir.exceptionHandlers.length || ir.basicBlocks.size !== 1 ||
    !ops || block.successors.size || block.switchOp ||
    (ops.length !== 2 && ops.length !== 3) ||
    ops.some((i, n) =>
      i.addr !== ir.addr + 4 * n || i.endAddr !== i.addr + 4 ||
      i.unlifted?.length || i.sourceStatement || i.sourceCondition ||
      i.sourceReturn
    )
  ) return false;
  const jump = ops.at(-1)!;
  const target = jump.operands[0];
  const load = ops[0].mnemonic === "ldr" ? ops[0] : ops[1];
  const [dst, mem] = load.operands;
  if (
    !jump.isJump() || jump.mnemonic !== "br" || jump.operands.length !== 1 ||
    jump.jump !== undefined || jump.fail !== undefined ||
    !(target instanceof IRRegister) ||
    !/^x(?:[1-9]|1[0-7])$/.test(target.name) ||
    load.mnemonic !== "ldr" || load.operands.length !== 2 ||
    !(dst instanceof IRRegister && dst.name === target.name) ||
    !(mem instanceof IRMemoryRef && mem.base?.name === "x22" &&
      !mem.index && mem.offset === 8) ||
    !load.bytes || !/^([cd][0-9a-f])0640f9$/i.test(load.bytes)
  ) return false;
  const input = new VarRefExpr(ast.addrRange, param.name, param.type);
  const result = ops.length === 2
    ? input
    : swiftAdjustedWord(load === ops[0] ? ops[1] : ops[0], input);
  if (!result) return false;
  ast.body.statements = [new ReturnNode(ast.addrRange, result)];
  return true;
}
