import { TypeInfo } from "../src/ir/IR.ts";
// Direct characterization tests for Kotlin type spelling and AST idiom recovery.

import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  NullishExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { dropDeadWrites } from "../src/semantics/KotlinDataFlow.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { parseJavaMethodDescriptor } from "../src/semantics/JavaTypes.ts";
import { recoverKotlinIdioms } from "../src/semantics/Kotlin.ts";
import {
  isKotlinFacadeClass,
  isKotlinSyntheticMethod,
  isKotlinUpcast,
  isReferenceTypeName,
  kotlinCharLiteral,
  kotlinIdentifier,
  kotlinMethodTypes,
  kotlinSourceType,
  kotlinStringLiteral,
} from "../src/semantics/KotlinTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];

function equalityCall(): CallExpr {
  const equality = new CallExpr(
    range,
    "Lkotlin/jvm/internal/Intrinsics;.method.areEqual(" +
      "Ljava/lang/Object;Ljava/lang/Object;)Z",
    [new VarRefExpr(range, "v0"), new VarRefExpr(range, "v1")],
  );
  equality.callKind = "invoke-static";
  return equality;
}

function isEquality(node: unknown): boolean {
  return (node as BinaryExpr)?.kind === AstKind.Binary &&
    (node as BinaryExpr).op === BinaryOperator.Eq;
}

assert(
  "JVM primitive and object arrays use Kotlin source spellings",
  kotlinSourceType("[I") === "IntArray" &&
    kotlinSourceType("[[Ljava/lang/String;") === "Array<Array<String>>",
);
assert(
  "Kotlin type nullability excludes Unit",
  kotlinSourceType("Ljava/lang/String;", true) === "String?" &&
    kotlinSourceType("V", true) === "Unit",
);
assert(
  "Kotlin identifiers and literals retain Kotlin-specific escaping",
  kotlinIdentifier("when") === "`when`" &&
    kotlinIdentifier("not-valid") === "`not-valid`" &&
    kotlinStringLiteral("a$b\n") === '"a\\$b\\n"' &&
    kotlinCharLiteral(0x27) === "'\\''",
);
assert(
  "Kotlin method types adapt Java descriptors",
  kotlinMethodTypes(
        "Lexample/Worker;.method.run([ILjava/lang/String;)Ljava/util/List;",
      )?.parameterTypes.join(",") === "IntArray,String" &&
    kotlinMethodTypes(
        "Lexample/Worker;.method.run([ILjava/lang/String;)Ljava/util/List;",
      )?.returnType === "List<*>",
);
assert(
  "Kotlin runtime classifications remain language-specific",
  isKotlinFacadeClass("kotlin.collections.CollectionsKt") &&
    isKotlinUpcast("CharSequence", "String") &&
    isKotlinSyntheticMethod("access$value") &&
    isReferenceTypeName("Ljava/lang/String;") &&
    !isReferenceTypeName("I"),
);

{
  const check = new CallExpr(
    range,
    "Lkotlin/jvm/internal/Intrinsics;.method.checkNotNullParameter(" +
      "Ljava/lang/Object;Ljava/lang/String;)V",
    [new VarRefExpr(range, "v3"), new ConstExpr(range, "sourceName")],
  );
  check.callKind = "invoke-static";
  const fn = new FunctionNode(
    range,
    "run",
    {
      name: "run",
      returnType: new TypeInfo("void", 0),
      parameters: [{ name: "v3", type: new TypeInfo("char *", 0) }],
    },
    new BlockNode(range, [
      new ExprStmtNode(range, check),
    ]),
  );
  const method = parseJavaMethodDescriptor(
    "Lexample/Worker;.method.run(Ljava/lang/String;)V",
  );
  const facts = recoverKotlinIdioms(fn, method, ["v3"]);
  assert(
    "parameter null checks recover names and disappear from the AST",
    facts.parameterNames.get("v3") === "sourceName" &&
      facts.nonNullParameters.has("v3") && fn.body.statements.length === 0,
  );
}

{
  const fn = new FunctionNode(
    range,
    "same",
    {
      name: "same",
      returnType: new TypeInfo("boolean", 0),
      parameters: [],
    },
    new BlockNode(range, [new ReturnNode(range, equalityCall())]),
  );
  const method = parseJavaMethodDescriptor(
    "Lexample/Worker;.method.same(Ljava/lang/Object;Ljava/lang/Object;)Z",
  );
  recoverKotlinIdioms(fn, method, ["v0", "v1"]);
  const returned = (fn.body.statements[0] as ReturnNode).expr;
  assert(
    "Intrinsics.areEqual becomes Kotlin equality",
    returned?.kind === AstKind.Binary &&
      (returned as BinaryExpr).op === BinaryOperator.Eq,
  );
  const compare = new BinaryExpr(
    range,
    BinaryOperator.Ne,
    new VarRefExpr(range, "v0"),
    new VarRefExpr(range, "v1"),
  );
  fn.body.statements = [new ReturnNode(range, compare)];
  recoverKotlinIdioms(fn, method, ["v0", "v1"]);
  assert(
    "raw reference inequality tests identity",
    compare.op === BinaryOperator.StrictNe,
  );
}

{
  const statement = () => new ExprStmtNode(range, equalityCall());
  const branch = new IfNode(
    range,
    equalityCall(),
    new BlockNode(range, [statement()]),
    new BlockNode(range, [statement()]),
  );
  const loop = new LoopNode(
    range,
    LoopType.For,
    statement(),
    equalityCall(),
    statement(),
    new BlockNode(range, [statement()]),
  );
  const switchNode = new SwitchNode(range, equalityCall(), [
    new SwitchCase(range, 0, new BlockNode(range, [statement()])),
  ]);
  const clauseBody = new BlockNode(range, [statement()]);
  const tryNode = new TryNode(
    range,
    new BlockNode(range, [statement()]),
    "error",
    new BlockNode(range, [statement()]),
    new BlockNode(range, [statement()]),
    [{ kind: "catch", body: clauseBody }],
  );
  const nested = new MemberAccessExpr(range, equalityCall(), "value");
  const fn = new FunctionNode(
    range,
    "nested",
    {
      name: "nested",
      returnType: new TypeInfo("void", 0),
      parameters: [],
    },
    new BlockNode(range, [
      branch,
      loop,
      switchNode,
      tryNode,
      new ExprStmtNode(range, nested),
    ]),
  );
  recoverKotlinIdioms(fn, undefined, ["v0", "v1"]);
  assert(
    "idiom rewriting reaches nested control-flow and expression children",
    [
      branch.condition,
      branch.thenBlock.statements[0] &&
      (branch.thenBlock.statements[0] as ExprStmtNode).expr,
      branch.elseBlock?.statements[0] &&
      (branch.elseBlock.statements[0] as ExprStmtNode).expr,
      (loop.init as ExprStmtNode).expr,
      loop.condition,
      (loop.iter as ExprStmtNode).expr,
      (loop.body.statements[0] as ExprStmtNode).expr,
      switchNode.expr,
      (switchNode.cases[0].body.statements[0] as ExprStmtNode).expr,
      (tryNode.tryBlock.statements[0] as ExprStmtNode).expr,
      (tryNode.catchBlock?.statements[0] as ExprStmtNode).expr,
      (tryNode.finallyBlock?.statements[0] as ExprStmtNode).expr,
      (clauseBody.statements[0] as ExprStmtNode).expr,
      nested.object,
    ].every(isEquality),
  );
}

{
  const clauseBody = new BlockNode(range, [
    new ReturnNode(range, new NullishExpr(range, "null")),
  ]);
  const fn = new FunctionNode(
    range,
    "nullable",
    {
      name: "nullable",
      returnType: new TypeInfo("char *", 0),
      parameters: [],
    },
    new BlockNode(range, [
      new TryNode(
        range,
        new BlockNode(range),
        undefined,
        undefined,
        undefined,
        [
          { kind: "catch", body: clauseBody },
        ],
      ),
    ]),
  );
  const method = parseJavaMethodDescriptor(
    "Lexample/Worker;.method.nullable()Ljava/lang/String;",
  );
  const facts = recoverKotlinIdioms(fn, method, []);
  assert(
    "nullable returns are found in clause-specific catch bodies",
    facts.returnsNull,
  );
  clauseBody.statements[0] = new ReturnNode(
    range,
    new ConstExpr(range, "null"),
  );
  assert(
    "the string null is a non-null result",
    !recoverKotlinIdioms(fn, method, []).returnsNull,
  );
}

{
  const write = (name: string) =>
    new AssignmentNode(
      range,
      new VarRefExpr(range, name),
      new ConstExpr(range, 42),
    );
  const live = write("v0");
  const handler = new BlockNode(range, [
    new ReturnNode(range, new VarRefExpr(range, "v0")),
  ]);
  const attempt = new TryNode(
    range,
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "mayThrow", [])),
    ]),
    undefined,
    undefined,
    undefined,
    [{ kind: "catch", body: handler }],
  );
  const fn = new FunctionNode(range, "caught", {
    name: "caught",
    returnType: new TypeInfo("int", 0),
    parameters: [],
  }, new BlockNode(range, [live, write("v1"), attempt]));
  dropDeadWrites(fn, new Set());
  assert(
    "a catch clause keeps its incoming value alive without retaining an unrelated write",
    fn.body.statements.length === 2 && fn.body.statements[0] === live,
  );
}
