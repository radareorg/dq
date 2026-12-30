import type { ArchModel } from "../arch/ArchUtils.ts";
import type { FunctionCFG, FunctionConvention } from "../r2/RadareInterface.ts";
import { EsilParser } from "../r2/esil.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import {
  CallExpr,
  ExprStmtNode,
  type FunctionNode,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  forEachStatementList,
} from "../ast/AstTraversal.ts";

export interface VerifiedCallEffects {
  readonly memory: "none";
  readonly mayThrow: false;
  readonly returns: true;
  /** Ordered writes of a verified leaf, including non-constant overwrites. */
  readonly registerWrites?: readonly { name: string; constant?: number }[];
}
const PURE_LEAF: VerifiedCallEffects = {
  memory: "none",
  mayThrow: false,
  returns: true,
};

/** A bounded proof for integer leaves, independent of r2's P heuristic. */
export function verifyPureLeaf(
  cfg: FunctionCFG,
  arch: ArchModel,
  cc: FunctionConvention,
): VerifiedCallEffects | undefined {
  // These two native integer ISAs do not trap on the arithmetic admitted below.
  if (!arch.isRegister("rax") && !arch.isRegister("x0")) return;
  if (cfg.blocks.length !== 1) return;
  const ops = cfg.blocks[0].ops;
  if (!ops.length || ops.length > 32 || cfg.blocks[0].succs.length) return;
  const last = ops.at(-1)!;
  if (
    last.type !== "ret" ||
    !/^ret(?:\s+(?:x30|\d+|0x[\da-f]+))?$/i.test(last.opcode ?? "")
  ) return;
  const registerWrites: { name: string; constant?: number }[] = [];
  const available = new Set<string>();
  for (
    const reg of [
      ...cc.args,
      ...[cc.self].filter((r): r is string => !!r),
    ]
  ) {
    for (const alias of arch.aliasesOf(reg)) available.add(alias);
  }
  const parser = EsilParser.forArch(arch);
  parser.parseAll(last.esil ?? "", last.addr);
  if (parser.unliftedTokens.length) return;
  const value = (expr: IRExpression): boolean => {
    if (expr instanceof ConstantExpression) {
      return typeof expr.constant.value === "bigint" ||
        typeof expr.constant.value === "number" &&
          Number.isSafeInteger(expr.constant.value);
    }
    if (expr instanceof RegisterExpression) {
      return available.has(expr.register.name);
    }
    if (expr instanceof BinaryOpExpression) {
      return [
        "+",
        "-",
        "*",
        "&",
        "|",
        "^",
        "<<",
        ">>",
        "asr",
        "==",
        "!=",
        "<",
        "<=",
        ">",
        ">=",
      ].includes(expr.op) && value(expr.left) && value(expr.right);
    }
    if (expr instanceof UnaryOpExpression) {
      return ["-", "~", "!"].includes(expr.op) && value(expr.operand);
    }
    return false;
  };
  for (const op of ops.slice(0, -1)) {
    if (op.delay) return;
    if (op.type === "nop") continue;
    if (
      !/^(?:mov|lea|add|sub|mul|and|or|xor|shl|shr|cmp)$/.test(op.type ?? "") ||
      !op.esil
    ) return;
    const effects = parser.parseAll(op.esil, op.addr);
    if (parser.unliftedTokens.length || !effects.length) return;
    for (const effect of effects) {
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression) || !value(effect.src)
      ) return;
      const reg = effect.dst.register.name;
      if (
        arch.isStackBase(reg) || arch.isLinkRegister(reg) ||
        arch.isProgramCounter(reg) || arch.isCalleeSavedRegister(reg)
      ) return;
      if (arch.isGeneralPurposeRegister(reg)) {
        const value = effect.src instanceof ConstantExpression
          ? effect.src.constant.value
          : undefined;
        registerWrites.push({
          name: reg,
          constant: typeof value === "number" && Number.isSafeInteger(value)
            ? value
            : undefined,
        });
      }
      for (const alias of arch.aliasesOf(reg)) {
        if (arch.registerWriteDefines(reg, alias)) available.add(alias);
      }
      available.add(reg);
    }
  }
  return { ...PURE_LEAF, registerWrites };
}

/** Drop discarded proven calls while evaluating effectful arguments once. */
export function eliminateUnusedPureCalls(fn: FunctionNode): void {
  forEachStatementList(fn.body, (statements) => {
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      if (!(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr)) {
        continue;
      }
      const call = stmt.expr;
      if (!call.functionSummary?.effects || call.callee || call.doesNotReturn) {
        continue;
      }
      const args = call.args.filter((arg) => containsObservableEffect(arg)).map(
        (arg) => new ExprStmtNode(arg.addrRange, arg),
      );
      statements.splice(i, 1, ...args);
      i += args.length - 1;
    }
  });
}
