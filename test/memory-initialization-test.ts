import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { MemoryInitializationPass } from "../src/passes/MemoryInitializationPass.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const r: [number, number] = [0x1000, 0x1100];
const number = (value: number) => new ConstExpr(r, value);
const address = (offset: number, base = "buffer") =>
  new BinaryExpr(
    r,
    BinaryOperator.Add,
    new VarRefExpr(r, base),
    number(offset),
  );
const store = (offset: number, bits: number, value: number, base = "buffer") =>
  new AssignmentNode(
    r,
    new MemExpr(r, address(offset, base), TypeInfo.integer(bits, false)),
    number(value),
  );
const memset = (offset: number, length: number) =>
  new ExprStmtNode(
    r,
    new CallExpr(r, "memset", [address(offset), number(0), number(length)]),
  );
{
  const statements = [0, 4, 8].map((offset) => {
    const statement = store(offset, 32, 0);
    statement.value = new CastExpr(
      r,
      TypeInfo.integer(8, false) as any,
      number(256),
    );
    return statement;
  });
  const sample = fn(statements);
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "narrowing casts are preserved rather than discarded when grouping stores",
    sample.body.statements.every((node) => node instanceof AssignmentNode),
  );
}
{
  const sample = fn([
    new VariableDeclNode(
      r,
      "byte",
      TypeInfo.integer(8, false) as any,
      number(0),
    ),
    new AssignmentNode(r, new VarRefExpr(r, "byte"), number(256)),
    ...[0, 4, 8].map((offset) => {
      const statement = store(offset, 32, 0);
      statement.value = new VarRefExpr(r, "byte");
      return statement;
    }),
  ]);
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "out-of-range local assignments do not propagate their unconverted value",
    !sample.body.statements.some((node) => node instanceof ExprStmtNode),
  );
}
function fn(statements: AstNode[]): FunctionNode {
  return new FunctionNode(r, "initialize", {
    name: "initialize",
    returnType: { name: "void" },
    parameters: [{ name: "buffer", type: { name: "uint8_t *" } }],
  } as any, new BlockNode(r, statements));
}

function execute(fn: FunctionNode, order: "little" | "big"): Uint8Array {
  const memory = Uint8Array.from(
    { length: 256 },
    (_, i) => (i * 19 + 37) & 255,
  );
  const variables = new Map<string, number>([["buffer", 0]]);
  const value = (node: any): number => {
    if (node instanceof ConstExpr) return Number(node.value);
    if (node instanceof VarRefExpr) return variables.get(node.name)!;
    if (node instanceof CastExpr) return value(node.expr);
    if (node instanceof BinaryExpr) {
      return node.op === "+"
        ? value(node.left) + value(node.right)
        : value(node.left) - value(node.right);
    }
    throw Error(`unhandled value ${node}`);
  };
  for (const statement of fn.body.statements) {
    if (statement instanceof VariableDeclNode) {
      variables.set(statement.name, value(statement.initializer));
    } else if (statement instanceof AssignmentNode) {
      if (statement.target instanceof VarRefExpr) {
        variables.set(statement.target.name, value(statement.value));
      } else {
        const target = statement.target as MemExpr;
        const offset = value(target.expr), length = target.typeInfo.size / 8;
        const integer = BigInt.asUintN(
          length * 8,
          BigInt(value(statement.value)),
        );
        for (let i = 0; i < length; i++) {
          memory[offset + i] = Number(
            integer >> BigInt((order === "little" ? i : length - i - 1) * 8),
          ) & 255;
        }
      }
    } else if (
      statement instanceof ExprStmtNode && statement.expr instanceof CallExpr
    ) {
      const [offset, fill, length] = statement.expr.args.map(value);
      memory.fill(fill & 255, offset, offset + length);
    } else throw Error(`unhandled statement ${statement}`);
  }
  return memory;
}
function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.every((byte, i) => byte === right[i]);
}
for (const order of ["little", "big"] as const) {
  const statements: AstNode[] = [];
  // Three independent ten-byte records with two-byte gaps. Reordered stores
  // mimic scheduling; the gaps are deliberately absent from the write set.
  for (let i = 0; i < 3; i++) statements.push(store(i * 12 + 4, 16, 0));
  for (let i = 0; i < 3; i++) {
    statements.push(store(i * 12 + 6, 16, 0xffffffff));
  }
  for (let i = 0; i < 3; i++) {
    statements.push(store(i * 12, 32, 0), store(i * 12 + 8, 16, 0));
  }
  const sample = fn(statements);
  const before = execute(sample, order);
  new MemoryInitializationPass(32, order).apply(sample);
  assert(
    `${order} initialization preserves every byte including record gaps`,
    equalBytes(before, execute(sample, order)),
  );
  assert(
    `${order} initialization becomes memset plus overrides`,
    sample.body.statements.length === 6 &&
      sample.body.statements.filter((s) => s instanceof ExprStmtNode).length ===
        3,
  );
  const c = new CCodeGenerator().generateFunction(sample);
  const cpp = new CPlusPlusCodeGenerator().generateFunction(sample);
  assert(
    "C output uses C array views",
    c.includes("((uint16_t *)buffer)[3]") && !c.includes("reinterpret_cast"),
  );
  assert(
    "C++ output uses C++ array views",
    cpp.includes("reinterpret_cast<uint16_t *>(buffer)[3]"),
  );
}
{
  const sample = fn([
    memset(0, 16),
    memset(16, 16),
    memset(32, 16),
    memset(48, 16),
  ]);
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "adjacent existing memsets combine into one exact span",
    sample.body.statements.length === 1 &&
      (sample.body.statements[0] as ExprStmtNode).expr instanceof CallExpr &&
      ((sample.body.statements[0] as ExprStmtNode).expr as CallExpr).args[2]
          .toString() === "64",
  );
}
for (const order of ["little", "big"] as const) {
  const sample = fn([
    store(0, 32, 0),
    store(4, 32, 0x12345678),
    store(8, 32, 0),
    store(4, 16, 0),
  ]);
  const before = execute(sample, order);
  new MemoryInitializationPass(32, order).apply(sample);
  assert(
    `${order} overlapping and nonuniform constants retain the final bytes`,
    equalBytes(before, execute(sample, order)),
  );
}
{
  const sample = fn([
    store(0, 16, 0),
    store(2, 16, 0),
    store(4, 16, 0),
    store(6, 16, 0xffff),
    store(8, 16, 0xffff),
  ]);
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "combining halfwords does not introduce a wider word store",
    sample.body.statements.every((node) =>
      !(node instanceof AssignmentNode && node.target instanceof MemExpr) ||
      node.target.typeInfo.size <= 16
    ),
  );
}
{
  const read = new VariableDeclNode(
    r,
    "observed",
    TypeInfo.integer(32) as any,
    new MemExpr(r, address(0), TypeInfo.integer(32)),
  );
  const sample = fn([
    store(0, 32, 0),
    store(4, 32, 0),
    read,
    store(8, 32, 0),
    store(12, 32, 0),
  ]);
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "memory reads are barriers to initialization grouping",
    !sample.body.statements.some((node) => node instanceof ExprStmtNode),
  );
}
{
  const sample = fn([store(0, 32, 0), store(4, 32, 0), store(8, 32, 0)]);
  for (const statement of sample.body.statements) {
    ((statement as AssignmentNode).target as MemExpr).hardwareRegister = {
      name: "DEVICE",
      address: 0,
      bits: 32,
      fields: [],
    } as any;
  }
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "device register writes remain separate observable stores",
    sample.body.statements.length === 3 &&
      sample.body.statements.every((node) => node instanceof AssignmentNode),
  );
}
{
  const sample = fn([
    new VariableDeclNode(
      r,
      "saved",
      new TypeInfo("uint8_t *", 32, true) as any,
      new VarRefExpr(r, "buffer"),
    ),
    new AssignmentNode(r, new VarRefExpr(r, "buffer"), number(64)),
    store(0, 32, 0, "saved"),
    store(4, 32, 0, "saved"),
    store(8, 32, 0, "saved"),
  ]);
  const before = execute(sample, "little");
  new MemoryInitializationPass(32, "little").apply(sample);
  assert(
    "reassigning a base invalidates aliases of its previous value",
    equalBytes(before, execute(sample, "little")),
  );
}
