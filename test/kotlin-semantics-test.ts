// Direct characterization tests for Kotlin type spelling and AST idiom recovery.

import {
  AstKind,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { parseJavaMethodDescriptor } from "../src/semantics/JavaTypes.ts";
import {
  isKotlinSyntheticMethod,
  isReferenceTypeName,
  recoverKotlinIdioms,
} from "../src/semantics/Kotlin.ts";
import {
  isKotlinFacadeClass,
  isKotlinUpcast,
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
      returnType: { name: "void" },
      parameters: [{ name: "v3", type: { name: "char *" } }],
    } as any,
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
  const equality = new CallExpr(
    range,
    "Lkotlin/jvm/internal/Intrinsics;.method.areEqual(" +
      "Ljava/lang/Object;Ljava/lang/Object;)Z",
    [new VarRefExpr(range, "v0"), new VarRefExpr(range, "v1")],
  );
  equality.callKind = "invoke-static";
  const fn = new FunctionNode(
    range,
    "same",
    {
      name: "same",
      returnType: { name: "boolean" },
      parameters: [],
    } as any,
    new BlockNode(range, [new ReturnNode(range, equality)]),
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
}
