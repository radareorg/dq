import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  GotoNode,
  IfNode,
  LabelNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverGuardedSkips } from "../src/structurer/GuardedSkip.ts";
const arch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: ["r1", "r2"].map((name, i) => ({ name, size: 32, offset: i * 32 })),
}).forTarget("arm");
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  num = (n: number) => new ConstExpr(r, n);
const set = (name: string, val: AstNode) => new AssignmentNode(r, v(name), val);
for (
  const mode of [
    "skip",
    "escaped",
    "read",
    "work read",
    "call",
    "other target",
    "entry",
    "partial",
    "missing write",
  ]
) {
  const cmp = new BinaryExpr(r, BinaryOperator.Ne, v("r1"), v("r2"));
  const skip = new IfNode(
    r,
    cmp,
    new BlockNode(r, [new GotoNode(r, mode === "other target" ? 32 : 16)]),
  );
  const arm = new BlockNode(r, [
    set(
      "r1",
      new BinaryExpr(
        r,
        BinaryOperator.And,
        num(mode === "partial" ? 255 : 0xffffffff),
        v("arg"),
      ),
    ),
    set("r2", mode === "call" ? new CallExpr(r, "read", []) : num(19)),
    skip,
  ]);
  const first = new IfNode(r, v("miss"), arm);
  const work = set("value", mode === "work read" ? v("r2") : num(1));
  const list: AstNode[] = [
    new VariableDeclNode(r, "arg", TypeInfo.integer(32)),
    first,
    ...(mode === "entry" ? [new LabelNode([8, 12], "entry")] : []),
    work,
    new LabelNode([16, 20], "label_10"),
    set("r1", mode === "read" ? v("r2") : num(5)),
    ...(mode === "missing write" ? [] : [set("r2", num(4))]),
  ];
  if (mode === "escaped") arm.statements.push(new GotoNode(r, 32));
  recoverGuardedSkips(list, arch);
  if (
    mode === "skip"
      ? !(list[1] instanceof IfNode) ||
        list[1].thenBlock.statements[0] !== work ||
        !list[1].condition.toString().includes("||")
      : list[1] !== first
  ) throw Error(mode + list);
}
