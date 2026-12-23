import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { recoverIndexedStackArray } from "../src/structurer/IndexedStackArray.ts";

function recover(mask: number, weak = true, source = "stack", stride = 4) {
  const range: [number, number] = [4, 8];
  const word = TypeInfo.integer(32, false);
  const ir = new IRFunction("example", 4);
  const body = new BlockNode(range);
  const fn = new FunctionNode(range, "example", {
    name: "example",
    returnType: word,
    parameters: [],
  }, body);
  const ref = (s: string) => new VarRefExpr(range, s);
  const num = (n: number) => new ConstExpr(range, n);
  const frame = new VariableDeclNode(
    range,
    "frame",
    TypeInfo.integer(64),
    ref(source),
  );
  frame.weakType = true;
  body.statements.push(frame);
  for (let i = 0; i < 4; i++) {
    const name = "cell" + i;
    ir.localVarFacts.push({
      name,
      kind: "local",
      source: "afvj",
      confidence: "high",
      storage: {
        kind: "stack",
        base: "frame",
        baseRole: "frame",
        offset: i * 4 - 16,
        width: 32,
      },
    });
    const decl = new VariableDeclNode(range, name, word, num(i));
    decl.weakType = weak;
    body.statements.push(decl);
  }
  const index = new BinaryExpr(range, Op.And, ref("key"), num(mask));
  const address = new BinaryExpr(
    range,
    Op.Add,
    new BinaryExpr(
      range,
      Op.Add,
      ref("frame"),
      new BinaryExpr(range, Op.Mul, index, num(stride)),
    ),
    num(-16),
  );
  body.statements.push(
    new AssignmentNode(range, new MemExpr(range, address, word), num(7)),
  );
  const before = body.toString();
  recoverIndexedStackArray(fn, ir, {
    isStackPointer: (name) => name === "stack",
  });
  if (before === body.toString()) return false;
  const decl = body.statements[0];
  if (!(decl instanceof VariableDeclNode) || decl.typeInfo.arraySize !== 4) {
    throw Error("wrong array extent");
  }
  return true;
}
if (
  !recover(3) || recover(7) || recover(3, false) || recover(3, true, "other") ||
  recover(3, true, "stack", 8)
) throw Error("unsafe array recovery");
