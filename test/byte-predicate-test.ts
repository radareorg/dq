import { recoverBytePredicates } from "../src/analysis/CallerObjects.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
const arch = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "rdi", size: 64, offset: 0 }, {
    name: "edi",
    size: 32,
    offset: 0,
    parent: "rdi",
  }, { name: "di", size: 16, offset: 0, parent: "rdi" }],
  alias_info: [],
});
const r: [number, number] = [0, 4], word = TypeInfo.integer(64);
for (
  const mode of [
    "flag",
    "wide input",
    "wide test",
    "nonzero",
    "other use",
    "typed",
    "missing",
    "partial",
    "call",
  ]
) {
  const param = {
    name: "x",
    storage: "rdi",
    type: word,
    weakType: mode !== "typed",
  };
  const v = new VarRefExpr(r, "x");
  const test = new BinaryExpr(
    r,
    BinaryOperator.Ne,
    v,
    new ConstExpr(r, mode === "nonzero" ? 3 : 0),
  );
  test.integer = v.integer = integerSemantics(mode === "wide test" ? 16 : 8);
  const body = new BlockNode(r, [new ReturnNode(r, test)]);
  if (mode === "other use") {
    body.statements.unshift(new ReturnNode(r, new VarRefExpr(r, "x")));
  }
  const fn = new FunctionNode(r, "flag", {
    name: "flag",
    parameters: [param],
    returnType: word,
  }, body);
  recoverBytePredicates(fn, 4, arch, {
    getIncomingDirectCallsAt: () => mode === "missing" ? [] : [100, 200],
    getCallSetupAt: (site) => [
      {
        addr: site - 4,
        opcode: "movzx",
        type: "mov",
        opex: {
          operands: [
            { type: "reg", value: mode === "partial" ? "di" : "edi" },
            {
              type: "mem",
              size: mode === "wide input" && site === 200 ? 2 : 1,
            },
          ],
        },
      },
      ...(mode === "call"
        ? [{ addr: site - 2, opcode: "call", type: "call" }]
        : []),
    ],
  });
  if ((param.type.name === "bool") !== (mode === "flag")) throw Error(mode);
}
