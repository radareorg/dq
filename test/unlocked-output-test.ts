import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { recoverUnlockedOutput } from "../src/semantics/UnlockedOutput.ts";

const range: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(range, s);
const c = (x: number) => new ConstExpr(range, x);
for (const bits of [32, 64]) {
  const arch = ArchModel.fromRegisterProfile({
    reg_info: ["sp", "tmp"].map((name, i) => ({
      name,
      size: bits,
      offset: i * 8,
      type_str: "gpr",
    })),
    alias_info: [{ role_str: "SP", reg: "sp" }],
  });
  for (
    const mode of [
      "normal",
      "reverse",
      "stderr",
      "other-stream",
      "other-limit",
      "increment",
      "different-byte",
      "wide-store",
      "other-call",
      "intrinsic",
      "live",
      "extra",
      "negative",
      "volatile",
    ]
  ) {
    const pointer = TypeInfo.integer(bits, false);
    const stream = () =>
      new MemExpr(
        range,
        v(mode === "stderr" ? "reloc.stderr" : "reloc.stdout"),
        pointer,
      );
    const field = (i: number) =>
      new MemExpr(
        range,
        new BinaryExpr(range, Op.Add, stream(), c(i * bits / 8)),
        pointer,
      );
    const save = new AssignmentNode(range, v("tmp"), field(5));
    const reverse = mode === "reverse";
    const compare = new BinaryExpr(
      range,
      reverse ? Op.Lt : Op.Ge,
      field(5),
      field(mode === "other-limit" ? 7 : 6),
    );
    const ch = mode === "negative" ? -1 : 90;
    const call = new CallExpr(range, "__overflow", [
      mode === "other-stream" ? v("other") : stream(),
      c(ch),
    ]);
    call.functionSummary = {
      address: 12,
      name: mode === "other-call" ? "local" : "sym.imp.__overflow",
      attributes: functionAttributes(),
      doesNotReturn: false,
      variadic: false,
    };
    if (mode === "intrinsic") call.callKind = "pure-intrinsic";
    const slow = new BlockNode(range, [new ExprStmtNode(range, call)]);
    const slot = field(5);
    if (mode === "volatile") {
      slot.typeInfo = new TypeInfo("volatile uint64_t", bits);
    }
    const fast = new BlockNode(range, [
      new AssignmentNode(
        range,
        slot,
        new BinaryExpr(
          range,
          Op.Add,
          field(5),
          c(mode === "increment" ? 2 : 1),
        ),
      ),
      new AssignmentNode(
        range,
        new MemExpr(
          range,
          v("tmp"),
          TypeInfo.integer(mode === "wide-store" ? 16 : 8, false),
        ),
        c(mode === "different-byte" ? 31 : ch),
      ),
    ]);
    if (mode === "extra") fast.statements.push(new ReturnNode(range, c(0)));
    const list: AstNode[] = [
      save,
      new IfNode(range, compare, reverse ? fast : slow, reverse ? slow : fast),
    ];
    if (mode === "live") list.push(new ReturnNode(range, v("tmp")));
    const before = list.join(" ");
    recoverUnlockedOutput(list, arch);
    const expected = mode === "stderr"
      ? "putc_unlocked(90, stderr);"
      : mode === "normal" || reverse
      ? "putchar_unlocked(90);"
      : before;
    if (list.join(" ") !== expected) throw Error(mode + " " + list.join(" "));
    console.log("PASS unlocked output", bits, mode);
  }
}
