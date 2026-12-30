import * as A from "../src/ast/HighLevelAST.ts";
import { walkAst } from "../src/ast/AstTraversal.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  BinaryOperator,
  FunctionType,
  UnaryOperator,
} from "../src/ir/IRTypes.ts";
import {
  JSONCodeGenerator,
  SExpressionCodeGenerator,
} from "../src/codegen/StructuredCodeGenerator.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function equivalent(left: any, right: any): boolean {
  function canonical(value: any): any {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, canonical(value[key])]),
      );
    }
    return value;
  }
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

/** Independent reader for the documented Scheme subset, decoded to JSON. */
function readDocument(text: string): any {
  let pos = 0;
  function read(): any {
    while (/\s/.test(text[pos] ?? "") && pos < text.length) pos++;
    if (text[pos] === "(") {
      pos++;
      const items: any[] = [];
      for (;;) {
        while (/\s/.test(text[pos] ?? "") && pos < text.length) pos++;
        if (text[pos] === ")") {
          pos++;
          return items;
        }
        if (pos >= text.length) throw new Error("Unclosed list");
        items.push(read());
      }
    }
    if (text[pos] === '"') {
      pos++;
      let out = "";
      while (pos < text.length) {
        const char = text[pos++];
        if (char === '"') return out;
        if (char !== "\\") {
          out += char;
          continue;
        }
        const escape = text[pos++];
        if (escape === '"' || escape === "\\") out += escape;
        else if (escape === "x") {
          const end = text.indexOf(";", pos);
          if (end < 0) throw new Error("Unterminated hex escape");
          out += String.fromCodePoint(parseInt(text.slice(pos, end), 16));
          pos = end + 1;
        } else throw new Error(`Invalid Scheme string escape: ${escape}`);
      }
      throw new Error("Unclosed string");
    }
    const atom = text.slice(pos).match(/^[^\s()]+/)?.[0];
    if (!atom) throw new Error(`Invalid atom at ${pos}`);
    pos += atom.length;
    if (atom === "#t") return true;
    if (atom === "#f") return false;
    if (atom === "null") return null;
    if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(atom)) return Number(atom);
    return { symbol: atom };
  }
  function decode(form: any): any {
    if (!Array.isArray(form)) return form;
    const [head, ...items] = form;
    if (head?.symbol === "list") return items.map(decode);
    const object: any = head?.symbol === "record" ? {} : { kind: head.symbol };
    for (const [key, value] of items) object[key.symbol] = decode(value);
    return object;
  }
  const form = read();
  if (text.slice(pos).trim()) throw new Error("Trailing document data");
  return decode(form);
}

const range: A.AddrRange = [0x1000, 0x1010];
const int = TypeInfo.integer(32);
int.signed = true;
const variable = () => new A.VarRefExpr(range, "x", int);
const constant = (value: number | string = 1) =>
  new A.ConstExpr(range, value, int);
const block = (...statements: A.AstNode[]) =>
  new A.BlockNode(range, statements);
const signature: FunctionType = {
  name: "example",
  returnType: int,
  parameters: [{ name: "x", type: int, storage: "x0", weakType: false }],
};
const call = new A.CallExpr(range, "sym.target", [variable()], int);
call.callKind = "opaque-effect";
call.targetAddr = 0x2000;
call.callee = new A.MemExpr(range, variable());
call.receiver = variable();
call.returnStorage = "x0";
call.constructorCall = false;
call.cPlusPlusVirtualCall = { owner: "Owner", method: "run", vtableOffset: 8 };
const forIn = new A.LoopNode(range, A.LoopType.ForIn);
forIn.iterationVariable = variable();
forIn.iterable = new A.VarRefExpr(range, "items");
const fn = new A.FunctionNode(
  range,
  "sym.example",
  signature,
  block(
    new A.VariableDeclNode(range, "x", int, constant()),
    new A.AssignmentNode(
      range,
      variable(),
      new A.BinaryExpr(
        range,
        BinaryOperator.Add,
        variable(),
        constant(),
        int,
      ),
    ),
    new A.IfNode(
      range,
      variable(),
      block(new A.BreakNode(range)),
      block(new A.ContinueNode(range)),
    ),
    new A.LoopNode(range, A.LoopType.While, undefined, variable()),
    new A.LoopNode(range, A.LoopType.DoWhile, undefined, variable()),
    new A.LoopNode(range, A.LoopType.For, constant(), variable(), constant()),
    forIn,
    new A.LabelNode(range, "exit"),
    new A.GotoNode(range, 0x1008, "exit"),
    new A.SwitchNode(range, variable(), [
      new A.SwitchCase(range, 0, block()),
      new A.SwitchCase(range, "default", block()),
    ]),
    new A.TryNode(
      range,
      block(new A.ThrowNode(range, variable())),
      "error",
      block(),
      block(),
      [{ kind: "catch", type: "Error", catchAll: false, body: block() }],
    ),
    new A.ExprStmtNode(range, call),
    new A.ExprStmtNode(
      range,
      new A.MemberAccessExpr(range, variable(), "field", int, true),
    ),
    new A.ExprStmtNode(
      range,
      new A.ArrayAccessExpr(range, variable(), constant()),
    ),
    new A.ExprStmtNode(
      range,
      new A.UnaryExpr(range, UnaryOperator.Neg, variable()),
    ),
    new A.ExprStmtNode(range, new A.CastExpr(range, int, variable())),
    new A.ExprStmtNode(
      range,
      new A.ConditionalExpr(range, variable(), constant(), constant(2)),
    ),
    new A.ExprStmtNode(
      range,
      new A.EnumConstExpr(range, "READY", "State", int),
    ),
    new A.TupleAssignmentNode(range, [variable(), variable()], call),
    new A.ExprStmtNode(range, new A.TupleExpr(range, [variable(), constant()])),
    new A.ExprStmtNode(
      range,
      new A.CompositeExpr(range, TypeInfo.integer(64), [{
        name: "field",
        value: variable(),
      }]),
    ),
    new A.ExprStmtNode(
      range,
      new A.AbiProjectionExpr(range, variable(), 0, "string"),
    ),
    new A.ExprStmtNode(range, new A.NullishExpr(range, "null")),
    new A.ExprStmtNode(range, new A.NullishExpr(range, "undefined")),
    new A.ReturnNode(range),
  ),
);
const ret = fn.body.statements.at(-1);
if (!(ret instanceof A.ReturnNode)) throw Error("missing return");
ret.synthetic = true;
ret.confidence = "low";
ret.provenance = ["synthetic-void-return"];
const dispatch = fn.body.statements.find((node) =>
  node instanceof A.SwitchNode
);
if (!dispatch) throw Error("missing switch");
dispatch.exhaustive = true;
dispatch.cases[0].whereCondition = new A.VarRefExpr(range, "guard");
const local = fn.body.statements[0];
if (!(local instanceof A.VariableDeclNode)) throw Error("missing local");
local.typeInfo = TypeInfo.float(64);
const program = new A.ProgramNode(range, [fn], []);
const json = new JSONCodeGenerator();
const sexp = new SExpressionCodeGenerator();
const document = JSON.parse(json.generateStatement(program));
const decoded = readDocument(sexp.generateStatement(program));
assert(
  "JSON and S-expressions encode identical documents",
  equivalent(decoded, document),
);
assert(
  "schema is explicitly versioned",
  document.kind === "reflow-ast" && document.schemaVersion === 1,
);
assert(
  "addresses are hexadecimal strings",
  document.root.addrRange.join(",") === "0x1000,0x1010",
);
const kinds = new Set<A.AstKind>();
walkAst(program, (node) => kinds.add(node.kind));
assert(
  "every AST kind is exercised",
  kinds.size === Object.keys(A.AstKind).length / 2,
);
assert(
  "types are referenced through the table",
  document.root.functions[0].signature.ref === document.types[0].id,
);
assert(
  "rendering does not mutate AST",
  fn.name === "sym.example" && call.targetAddr === 0x2000 &&
    constant().value === 1,
);
assert(
  "metadata and unresolved effects survive",
  JSON.stringify(document).includes('"opaque-effect"') &&
    JSON.stringify(document).includes('"synthetic-void-return"'),
);
const statements = document.root.functions[0].body.statements;
assert(
  "refined declarations expose one type through both schema v1 fields",
  statements[0].typeDesc.ref === statements[0].typeInfo.ref &&
    local.toString().startsWith("double x"),
);
const exported = statements.find((node: { kind: string }) =>
  node.kind === "switch"
);
assert(
  "guard and coverage survive both exports",
  exported.exhaustive === true &&
    exported.cases[0].whereCondition.name === "guard" &&
    !("whereCondition" in exported.cases[1]),
);
const encodedCall =
  statements.find((node: any) => node.expr?.kind === "call").expr;
assert(
  "call targets, receivers, and dispatch metadata remain structural",
  encodedCall.targetAddr === "0x2000" && encodedCall.callee.kind === "deref" &&
    encodedCall.receiver.name === "x" && encodedCall.args[0].name === "x" &&
    encodedCall.returnStorage === "x0" &&
    encodedCall.constructorCall === false &&
    encodedCall.cPlusPlusVirtualCall.vtableOffset === 8,
);
assert(
  "loop kinds have stable names",
  statements.filter((node: any) => node.kind === "loop").map((node: any) =>
    node.loopType
  ).join(",") ===
    "while,do-while,for,for-in",
);
assert(
  "exception clauses retain their type and body",
  statements.find((node: any) => node.kind === "try").catchClauses[0].type ===
      "Error" &&
    statements.find((node: any) => node.kind === "try").catchClauses[0].body
        .kind === "block",
);
assert(
  "gotos retain both the address and label",
  statements.find((node: any) => node.kind === "goto").target === "0x1008" &&
    statements.find((node: any) => node.kind === "goto").label === "exit",
);
assert(
  "output is deterministic across calls",
  json.generateStatement(program) === JSON.stringify(document, null, 2),
);

const recursive = new TypeInfo("Node", 64);
recursive.underlyingType = TypeInfo.pointer(recursive, 64);
const recursiveDoc = JSON.parse(
  json.generateExpression(new A.VarRefExpr(range, "node", recursive)),
);
assert(
  "recursive types terminate with references",
  recursiveDoc.types.length === 2 &&
    recursiveDoc.types[1].underlyingType.ref === "t0",
);
assert(
  "pointer types keep their pointer flag",
  JSON.parse(
    json.generateExpression(
      new A.VarRefExpr(range, "p", TypeInfo.pointer(TypeInfo.integer(8))),
    ),
  ).types[0].isPointer === true,
);

for (
  const value of [
    0,
    -1,
    Number.MAX_SAFE_INTEGER,
    -0,
    1.25,
    Infinity,
    -Infinity,
    NaN,
    18446744073709551615n,
  ]
) {
  const literal = constant();
  (literal as any).value = value;
  const doc = JSON.parse(json.generateExpression(literal));
  const expected = Object.is(value, -0) ? "-0" : String(value);
  assert(
    `numeric literal ${expected} survives both formats`,
    doc.root.value === expected &&
      equivalent(readDocument(sexp.generateExpression(literal)), doc),
  );
}
const oddString = '"\\\n\r\t\0\b\f\x1b\x7f\x85雪😀';
const stringDoc = JSON.parse(json.generateExpression(constant(oddString)));
assert(
  "string and integer constants are distinguishable",
  stringDoc.root.valueKind === "string" &&
    JSON.parse(json.generateExpression(constant(1))).root.valueKind ===
      "integer",
);
assert(
  "Scheme escapes preserve controls and Unicode",
  readDocument(sexp.generateExpression(constant(oddString))).root.value ===
    oddString,
);
assert(
  "both renderers are advertised",
  ["json", "sexp"].every((lang) =>
    new Config().getOptions("lang")!.includes(lang)
  ),
);

// Opaque implementation properties must never leak into the public schema.
(fn as any).internalCycle = fn;
assert(
  "private properties are excluded",
  !json.generateFunction(fn).includes("internalCycle"),
);
assert(
  "block entry point uses the same envelope",
  JSON.parse(json.generateBlock(block())).root.kind === "block",
);
