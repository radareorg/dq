import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  GotoNode,
  IfNode,
  LabelNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { recoverGuardedBits } from "../src/structurer/GuardedBit.ts";
const arch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [{ name: "r1", size: 32, offset: 0 }, {
    name: "r2",
    size: 32,
    offset: 32,
  }],
}).forTarget("arm");
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  num = (n: number) => new ConstExpr(r, n);
const cmp = () => new BinaryExpr(r, BinaryOperator.Ne, v("r1"), num(8));
const set = (a: AstNode) => new AssignmentNode(r, v("r1"), a);
for (const skip of [true, false]) {
  for (
    const mode of ["plain", "read", "other", "incoming", "missing", "wrong bit"]
  ) {
    const jump = new GotoNode(r, 16),
      label = new LabelNode([16, 20], "label_10");
    const init = mode === "other"
      ? new AssignmentNode(r, v("r2"), num(3))
      : set(mode === "read" ? v("r1") : v("x"));
    const setup = mode === "missing" ? [] : [init];
    const zero = set(num(mode === "wrong bit" ? 3 : 0)), one = set(num(1));
    const list: AstNode[] = skip
      ? [
        new IfNode(r, cmp(), new BlockNode(r, [jump])),
        ...setup,
        new IfNode(
          r,
          cmp(),
          new BlockNode(r, [label, zero]),
          new BlockNode(r, [one]),
        ),
      ]
      : [
        new IfNode(
          r,
          cmp(),
          new BlockNode(r, [
            ...setup,
            new IfNode(r, cmp(), new BlockNode(r, [one, jump])),
          ]),
        ),
        zero,
        label,
      ];
    if (mode === "incoming") list.push(new GotoNode(r, 16));
    const body = new BlockNode(r, list), before = body.toString();
    recoverGuardedBits(list, arch);
    if (
      mode === "plain"
        ? !/r1 = .*8.*if \(r1\).*r1 = x.*r1 = .*8/s.test(body.toString()) ||
          body.toString().includes("goto")
        : before !== body.toString()
    ) throw Error(mode + body.toString());
  }
}
