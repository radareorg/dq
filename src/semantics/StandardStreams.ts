import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  ExprStmtNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsCall,
  containsStateBarrier,
  forEachStatementList,
  rewriteExpressions,
  someAst,
  variableReadNames,
} from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";

// Darwin's GOT holds the address of __stdoutp. Only the second load
// yields stdout. A saved register may hold that address across calls,
// but each use still reads the current FILE *.
export function recoverStandardStreams(
  stmts: AstNode[],
  arch: ArchModel,
  blocks: ReadonlyMap<number, number>,
): void {
  const pattern = /^reloc\.__(stdin|stdout|stderr)p$/;
  if (!someAst(stmts, (n) => n instanceof VarRefExpr && pattern.test(n.name))) {
    return;
  }
  const bits = arch.stackSlotSize() * 8;
  const pointerLoad = (n: AstNode): n is MemExpr =>
    n instanceof MemExpr && !n.hardwareRegister &&
    (n.integer?.bits ?? n.typeInfo?.size) === bits;
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i < list.length; i++) {
      const load = list[i];
      if (
        !(load instanceof AssignmentNode && load.target instanceof VarRefExpr &&
          pointerLoad(load.value) && load.value.expr instanceof VarRefExpr)
      ) continue;
      const stream = pattern.exec(load.value.expr.name)?.[1];
      const reg = load.target.name;
      const block = blocks.get(load.addrRange[0]);
      if (
        !stream || block === undefined || !arch.isRegister(reg) ||
        arch.registerBitWidth(reg) !== bits
      ) continue;
      const aliases = arch.overlappingRegisters(reg);
      for (let j = i + 1; j < list.length; j++) {
        const next = list[j];
        if (
          blocks.get(next.addrRange[0]) !== block ||
          !(next instanceof AssignmentNode || next instanceof ExprStmtNode ||
            next instanceof IfNode || next instanceof ReturnNode)
        ) break;
        const use = next instanceof IfNode ? next.condition : next;
        if (containsStateBarrier(use)) break;
        const rewrite = (n: AstNode) => {
          if (
            pointerLoad(n) && n.expr instanceof VarRefExpr &&
            n.expr.name === reg
          ) {
            return new VarRefExpr(
              n.addrRange,
              stream,
              new TypeInfo("FILE *", bits, true),
            );
          }
          return n;
        };
        if (next instanceof IfNode) {
          next.condition = rewriteExpressions(use, rewrite);
        } else rewriteExpressions(use, rewrite);
        if ([...variableReadNames(use)].some((name) => aliases.has(name))) {
          break;
        }
        if (
          next instanceof AssignmentNode && next.target instanceof VarRefExpr &&
          aliases.has(next.target.name)
        ) {
          // The same register can carry an unrelated live value later.
          if (arch.registerWriteDefines(next.target.name, reg)) {
            list.splice(i--, 1);
          }
          break;
        }
        if (
          next instanceof IfNode || next instanceof ReturnNode ||
          containsCall(next) && !arch.isPreservedAcrossCalls(reg)
        ) break;
      }
    }
  });
}
