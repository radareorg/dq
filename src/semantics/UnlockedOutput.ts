import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  IfNode,
  MemExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList, someAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

function load(n: AstNode, width: number): n is MemExpr {
  return n instanceof MemExpr && !n.hardwareRegister &&
    !/volatile/.test(n.typeInfo?.name ?? "") &&
    (n.integer?.bits ?? n.typeInfo?.size) === width;
}

function literal(n: AstNode, value: number) {
  return n instanceof ConstExpr &&
    (n.value === value || n.value === BigInt(value));
}

// In glibc's __putc_unlocked_body, the write cursor and limit follow the
// flags word and the three read pointers. The fast arm advances the cursor
// and stores through its old value. The slow arm passes the same byte to
// __overflow. Require the imported function and an unused result.
export function recoverUnlockedOutput(stmts: AstNode[], arch: ArchModel) {
  if (
    !someAst(stmts, (n) => n instanceof CallExpr && n.func === "__overflow")
  ) return;
  const bytes = arch.stackSlotSize(), bits = bytes * 8;
  if (bytes !== 4 && bytes !== 8) return;
  forEachStatementList(stmts, (list) => {
    for (let i = 1; i < list.length; i++) {
      const save = list[i - 1], guard = list[i];
      if (
        !(save instanceof AssignmentNode &&
          save.target instanceof VarRefExpr) ||
        save.indirectStore || !(guard instanceof IfNode && guard.elseBlock) ||
        !(guard.condition instanceof BinaryExpr) ||
        guard.condition.integer?.signed ||
        guard.swiftPattern
      ) continue;
      const test = guard.condition;
      const full = test.op === BinaryOperator.Ge;
      if (!full && test.op !== BinaryOperator.Lt) continue;
      const slow = (full ? guard.thenBlock : guard.elseBlock).statements;
      const fast = (full ? guard.elseBlock : guard.thenBlock).statements;
      if (
        slow.length !== 1 || fast.length !== 2 ||
        !(slow[0] instanceof ExprStmtNode && slow[0].expr instanceof CallExpr)
      ) continue;
      const call = slow[0].expr;
      if (
        call.func !== "__overflow" || call.args.length !== 2 ||
        call.functionSummary?.name !== "sym.imp.__overflow" ||
        call.callee || call.doesNotReturn || call.callKind === "pure-intrinsic"
      ) continue;
      const [stream, ch] = call.args;
      if (
        !load(stream, bits) || !(stream.expr instanceof VarRefExpr) ||
        !(ch instanceof ConstExpr) ||
        (typeof ch.value !== "bigint" && typeof ch.value !== "number") ||
        !Number.isInteger(Number(ch.value)) || ch.value < 0 || ch.value > 255
      ) continue;
      const name = stream.expr.name;
      if (name !== "reloc.stdout" && name !== "reloc.stderr") continue;
      const field = (node: AstNode, index: number) => {
        if (!load(node, bits) || !(node.expr instanceof BinaryExpr)) {
          return false;
        }
        const { op, left, right } = node.expr;
        return op === BinaryOperator.Add && literal(right, index * bytes) &&
          load(left, bits) && left.expr instanceof VarRefExpr &&
          left.expr.name === name;
      };
      const [advance, store] = fast;
      if (
        !field(save.value, 5) || !field(test.left, 5) ||
        !field(test.right, 6) ||
        !(advance instanceof AssignmentNode &&
          store instanceof AssignmentNode) ||
        !field(advance.target, 5) || !(advance.value instanceof BinaryExpr) ||
        advance.value.op !== BinaryOperator.Add ||
        !field(advance.value.left, 5) ||
        !literal(advance.value.right, 1) || !load(store.target, 8) ||
        !(store.target.expr instanceof VarRefExpr) ||
        store.target.expr.name !== save.target.name ||
        !literal(store.value, Number(ch.value))
      ) continue;
      const saved = save.target, use = store.target.expr;
      if (
        arch.registerBitWidth(saved.name) !== bits ||
        someAst(
          stmts,
          (n) =>
            n instanceof VarRefExpr && n !== saved && n !== use &&
            arch.sameRegister(n.name, saved.name),
        )
      ) continue;
      const range: [number, number] = [
        save.addrRange[0],
        Math.max(call.addrRange[1], store.addrRange[1]),
      ];
      const output = name === "reloc.stdout"
        ? new CallExpr(range, "putchar_unlocked", [ch], call.typeInfo)
        : new CallExpr(range, "putc_unlocked", [
          ch,
          new VarRefExpr(
            stream.addrRange,
            "stderr",
            new TypeInfo("FILE *", bits, true),
          ),
        ], call.typeInfo);
      list.splice(i - 1, 2, new ExprStmtNode(range, output));
      i--;
    }
  });
}
