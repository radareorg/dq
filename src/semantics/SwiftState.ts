import { swiftRuntimeCallInfo } from "./SwiftRuntime.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { registerDefinitionBefore } from "../analysis/RegisterInputs.ts";
import {
  AssignmentNode,
  type AstNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { childStatementLists } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRInstruction,
  type IRMemoryRef,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { storageBitWidth } from "../ir/Storage.ts";

/** Structuring consumes the field copy and Bool store before a SwiftUI
 * setter. Recover the stored byte at its own program point. */
export function resolveSwiftStateSetters(
  body: AstNode[],
  insts: readonly IRInstruction[],
  arch: ArchModel,
  selfField: (ref: IRMemoryRef) => string | undefined,
): void {
  function assignment(call: CallExpr) {
    const addr = call.addrRange[0];
    const end = insts.findIndex((inst) => inst.addr === addr);
    let value: number | undefined, field: string | undefined;
    for (let i = end - 1; i >= 0; i--) {
      const inst = insts[i];
      if (
        inst.isCall() &&
        swiftRuntimeCallInfo(inst.callTarget ?? "")?.name ===
          "swift_instantiateConcreteTypeFromMangledName"
      ) continue;
      if (
        inst.isCall() || inst.isJump() || inst.isReturn() ||
        instructionHasStateBarrier(inst)
      ) break;
      for (const effect of instructionExprs(inst).slice().reverse()) {
        if (!(effect instanceof AssignExpression)) continue;
        if (
          !field && effect.dst instanceof RegisterExpression &&
          effect.src instanceof MemoryExpression
        ) {
          field = selfField(effect.src.memref);
        }
        if (
          value === undefined && effect.dst instanceof MemoryExpression &&
          storageBitWidth(effect.dst.memref) === 8
        ) {
          const src = effect.src;
          const reg = src instanceof RegisterExpression
            ? src.register.name
            : undefined;
          const input = reg
            ? registerDefinitionBefore(insts, i, reg, arch, { preserved: true })
              ?.src
            : src;
          value = arch.isZeroRegister(reg)
            ? 0
            : input instanceof ConstantExpression
            ? Number(input.constant.value)
            : undefined;
          if (value !== 0 && value !== 1) return;
        }
      }
      if (field && value !== undefined) {
        const range = call.addrRange;
        return new AssignmentNode(
          range,
          new MemberAccessExpr(
            range,
            new VarRefExpr(range, "self"),
            field.replace(/^_/, ""),
          ),
          new ConstExpr(range, value, TypeInfo.boolean()),
        );
      }
    }
  }
  function visit(list: AstNode[]) {
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      const expr = stmt instanceof ExprStmtNode || stmt instanceof ReturnNode
        ? stmt.expr
        : undefined;
      if (
        expr instanceof CallExpr && !expr.callee &&
        /wrappedValue(?:.*s_?|\.setter)$/.test(expr.func)
      ) {
        const write = assignment(expr);
        if (!write) continue;
        list[i] = write;
        if (stmt instanceof ReturnNode) {
          list.splice(++i, 0, new ReturnNode(stmt.addrRange));
        }
      } else for (const child of childStatementLists(stmt)) visit(child);
    }
  }
  visit(body);
}
