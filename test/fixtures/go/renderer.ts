// AST constructs independent of a particular compiler's optimization choices.
import { GoCodeGenerator } from "../../../src/codegen/GoCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  ConstExpr,
  ContinueNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../../../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../../../src/ir/IR.ts";
import { BinaryOperator } from "../../../src/ir/IRTypes.ts";
const r: [number, number] = [1, 2], integer = TypeInfo.integer(64);
const ref = (n: string) => new VarRefExpr(r, n, integer),
  c = (n: number) => new ConstExpr(r, n, integer);
const block = (...n: any[]) => new BlockNode(r, n);
const bin = (op: BinaryOperator, a: any, b: any) => new BinaryExpr(r, op, a, b);
const assign = (n: string, v: any) => new AssignmentNode(r, ref(n), v);
const decl = (n: string) => new VariableDeclNode(r, n, integer as any, c(0));
const inc = () => assign("i", bin(BinaryOperator.Add, ref("i"), c(1)));
const sum = () => assign("s", bin(BinaryOperator.Add, ref("s"), ref("i")));
const fn = (
  name: string,
  body: BlockNode,
  parameters: any[] = [],
  returnType: any = integer,
) =>
  new FunctionNode(
    r,
    "fixture." + name,
    { name, returnType, parameters } as any,
    body,
  );
export function goRendererFixture(): string {
  const counted = fn(
    "counted",
    block(
      decl("i"),
      decl("s"),
      new LoopNode(
        r,
        LoopType.For,
        undefined,
        bin(BinaryOperator.Lt, ref("i"), c(5)),
        block(inc(), assign("s", bin(BinaryOperator.Add, ref("s"), c(0)))),
        block(
          new IfNode(
            r,
            bin(BinaryOperator.Eq, ref("i"), c(1)),
            block(new ContinueNode(r)),
          ),
          sum(),
        ),
      ),
      new ReturnNode(r, ref("s")),
    ),
  );
  const latch = fn(
    "latch",
    block(
      decl("i"),
      decl("s"),
      new LoopNode(
        r,
        LoopType.DoWhile,
        undefined,
        bin(BinaryOperator.Lt, ref("i"), ref("reflowFirst")),
        undefined,
        block(
          inc(),
          new IfNode(
            r,
            bin(BinaryOperator.Lt, ref("i"), c(3)),
            block(new ContinueNode(r)),
          ),
          sum(),
        ),
      ),
      new ReturnNode(r, ref("s")),
    ),
    [{ name: "reflowFirst", type: integer }],
  );
  const switched = fn(
    "switched",
    block(
      decl("s"),
      new SwitchNode(r, ref("n"), [
        new SwitchCase(r, 0, block()),
        new SwitchCase(r, 1, block(assign("s", c(2)), new BreakNode(r))),
        new SwitchCase(
          r,
          "default",
          block(assign("s", c(7)), new BreakNode(r)),
        ),
      ]),
      new ReturnNode(r, ref("s")),
    ),
    [{ name: "n", type: integer }],
  );
  const jumped = fn(
    "jumped",
    block(
      decl("s"),
      new GotoNode(r, 2, "done"),
      assign("s", c(99)),
      new LabelNode(r, "done"),
      new ReturnNode(r, ref("s")),
    ),
  );
  const boolean = fn(
    "boolean",
    block(new ReturnNode(r, bin(BinaryOperator.Gt, ref("n"), c(0)))),
    [{ name: "n", type: integer }],
  );
  const pointer = TypeInfo.pointer(integer);
  const load = fn(
    "load",
    block(
      new ReturnNode(
        r,
        new MemExpr(r, new VarRefExpr(r, "p", pointer), integer),
      ),
    ),
    [{ name: "p", type: pointer }],
  );
  const isNil = fn(
    "isNil",
    block(
      new ReturnNode(
        r,
        bin(BinaryOperator.Eq, new VarRefExpr(r, "p", pointer), c(0)),
      ),
    ),
    [{ name: "p", type: pointer }],
    TypeInfo.boolean(),
  );
  const gen = new GoCodeGenerator();
  return 'package main\nimport "unsafe"\n' +
    [counted, latch, switched, jumped, boolean, load, isNil].map((n) =>
      gen.generateFunction(n)
    ).join("\n") + `
func main() {
  if counted()!=9 || latch(4)!=7 || switched(0)!=2 || switched(1)!=2 || switched(2)!=7 || jumped()!=0 || boolean(-1)!=0 || boolean(1)!=1 { panic("renderer control flow") }
  value:=int64(17)
  if load(&value)!=17 || !isNil(nil) || isNil(&value) { panic("renderer pointers") }
}
`;
}
