import {
  ArrayAccessExpr,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { StridedMemoryLoopPass } from "../src/passes/StridedMemoryLoopPass.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { countAst } from "../src/ast/AstTraversal.ts";

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const r: [number, number] = [0x1000, 0x1100];
const word = TypeInfo.integer(32, false);
const memory = (offset: number, bits = 32) =>
  new MemExpr(
    r,
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "buffer"),
      new ConstExpr(r, offset),
    ),
    TypeInfo.integer(bits, false),
  );
function sample(offsets: number[], widths: number[] = []): FunctionNode {
  const statements: AstNode[] = [];
  offsets.forEach((offset, index) => {
    const value = memory(offset, widths[index] || 32);
    statements.push(
      index
        ? new AssignmentNode(r, new VarRefExpr(r, "temporary"), value)
        : new VariableDeclNode(r, "temporary", word as any, value),
    );
    statements.push(
      new IfNode(
        r,
        new BinaryExpr(
          r,
          BinaryOperator.Ne,
          new VarRefExpr(r, "temporary"),
          new ConstExpr(r, 0),
        ),
        new BlockNode(r, [
          new ExprStmtNode(
            r,
            new CallExpr(r, "release", [memory(offset, widths[index] || 32)]),
          ),
        ]),
      ),
    );
  });
  return new FunctionNode(
    r,
    "release_records",
    {
      name: "release_records",
      returnType: { name: "void" },
      parameters: [{ name: "buffer", type: { name: "uint8_t *" } }, {
        name: "index",
        type: { name: "int" },
      }],
    } as any,
    new BlockNode(r, statements),
  );
}
function run(
  fn: FunctionNode,
): { calls: number[]; memory: Map<number, number> } {
  const slots = new Map([[0, 7], [12, 8], [24, 9]]),
    variables = new Map([["buffer", 0], ["index", 123]]);
  const calls: number[] = [];
  const address = (expr: ExprNode): number => {
    if (expr instanceof MemExpr) return value(expr.expr);
    if (!(expr instanceof ArrayAccessExpr)) return -1;
    const bits = expr.typeInfo?.size;
    if (!bits) throw Error("missing array element width");
    return value(expr.array) + value(expr.index) * (bits / 8);
  };
  const value = (node: any): number => {
    if (node instanceof ConstExpr) return Number(node.value);
    if (node instanceof VarRefExpr) return variables.get(node.name)!;
    if (node instanceof CastExpr) return value(node.expr);
    if (node instanceof MemExpr || node instanceof ArrayAccessExpr) {
      return slots.get(address(node)) || 0;
    }
    if (node instanceof BinaryExpr) {
      const a = value(node.left), b = value(node.right);
      switch (node.op) {
        case "+":
          return a + b;
        case "*":
          return a * b;
        case "<":
          return +(a < b);
        case "!=":
          return +(a !== b);
      }
    }
    throw Error(`unhandled test expression ${node}`);
  };
  const execute = (statements: AstNode[]) => {
    for (const node of statements) {
      if (node instanceof VariableDeclNode) {
        variables.set(
          node.name,
          node.initializer ? value(node.initializer) : 0,
        );
      } else if (
        node instanceof AssignmentNode && node.target instanceof VarRefExpr
      ) variables.set(node.target.name, value(node.value));
      else if (node instanceof IfNode) {
        execute(
          value(node.condition)
            ? node.thenBlock.statements
            : node.elseBlock?.statements || [],
        );
      } else if (
        node instanceof ExprStmtNode && node.expr instanceof CallExpr
      ) {
        calls.push(value(node.expr.args[0]));
        // A release can change a later record: the loop must keep evaluation
        // order and load the next element only when its turn is reached.
        slots.set(12, 0);
      } else if (node instanceof LoopNode) {
        execute([node.init!]);
        let limit = 0;
        while (value(node.condition)) {
          if (limit++ > 100) throw Error("unbounded recovered loop");
          execute(node.body.statements);
          execute([node.iter!]);
        }
      } else throw Error(`unhandled statement ${node}`);
    }
  };
  execute(fn.body.statements);
  return { calls, memory: slots };
}
const fn = sample([24, 12, 0]);
const before = run(fn);
new StridedMemoryLoopPass(32).apply(fn);
const after = run(fn);
assert(
  "descending record recovery preserves calls, guards and aliasing effects",
  before.calls.join(",") === "9,7" &&
    before.calls.join(",") === after.calls.join(","),
);
assert(
  "the repeated release sequence becomes one loop",
  countAst(fn.body, (node) => node instanceof LoopNode) === 1,
);
const code = new CPlusPlusCodeGenerator().generateFunction(fn);
const c = new CCodeGenerator().generateFunction(fn);
assert(
  "C indexes the cast pointer, not the original byte buffer",
  c.includes("((uint32_t *)buffer)[(6 + (index1 * -3))]"),
);
assert(
  "loop counters avoid source parameters and use width-scaled array indices",
  code.includes("index1 = 0") && code.includes("(index1 * -3)") &&
    code.includes("reinterpret_cast<uint32_t *>(buffer)"),
);
for (
  const [name, candidate] of [
    ["irregular stride", sample([24, 12, 4])],
    ["different access widths", sample([24, 12, 0], [32, 16, 32])],
    ["repeated same address", sample([0, 0, 0])],
  ] as const
) {
  new StridedMemoryLoopPass(32).apply(candidate);
  assert(
    `${name} does not imply a strided loop`,
    countAst(candidate.body, (node) => node instanceof LoopNode) === 0,
  );
}
{
  const candidate = sample([24, 12, 0]);
  const first = (candidate.body.statements[0] as VariableDeclNode)
    .initializer as MemExpr;
  first.hardwareRegister = {
    name: "DEVICE",
    address: 0,
    bits: 32,
    fields: [],
  } as any;
  new StridedMemoryLoopPass(32).apply(candidate);
  assert(
    "hardware accesses are not interpreted as ordinary record arrays",
    countAst(candidate.body, (node) => node instanceof LoopNode) === 0,
  );
}
