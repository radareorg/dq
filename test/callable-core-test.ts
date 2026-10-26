import {
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  replaceVariableReads,
  variableReadNames,
  walkAst,
} from "../src/ast/AstTraversal.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { ObjectiveCCodeGenerator } from "../src/codegen/ObjectiveCCodeGenerator.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "../src/codegen/JavaScriptCodeGenerator.ts";
import { DartCodeGenerator } from "../src/codegen/DartCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { Logger } from "../src/utils/Logger.ts";
import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { IRInstruction, IROpcode, IRRegister, TypeInfo } from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import type { CallSiteFact } from "../src/structurer/CallSiteFact.ts";
import { Config, GlobalConfig } from "../src/utils/Config.ts";

Logger.setLevel("ERROR");

// Verify casted function-pointer call precedence with casts explicitly enabled.
GlobalConfig.set("casts", true);

function assert(name: string, value: boolean): void {
  if (!value) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const range: [number, number] = [0x1000, 0x1004];
const callback = new CallExpr(range, "x9", [new ConstExpr(range, 7)]);
callback.callee = new VarRefExpr(range, "transform");
for (
  const [name, render] of [
    ["C", () => new CCodeGenerator().generateExpression(callback, 0)],
    ["C++", () => new CPlusPlusCodeGenerator().generateExpression(callback, 0)],
    [
      "Objective-C",
      () => new ObjectiveCCodeGenerator().generateExpression(callback, 0),
    ],
    ["Swift", () => new SwiftCodeGenerator().generateExpression(callback)],
    ["Python", () => new PythonCodeGenerator().generateExpression(callback, 0)],
    [
      "JavaScript",
      () => new JavaScriptCodeGenerator().generateExpression(callback),
    ],
    ["Dart", () => new DartCodeGenerator().generateExpression(callback)],
    ["Kotlin", () => new KotlinCodeGenerator().generateExpression(callback)],
    ["C#", () => new CSharpCodeGenerator().generateExpression(callback)],
  ] as const
) {
  assert(
    `${name} renders the expression callee and user arguments`,
    render() === "transform(7)",
  );
}
assert(
  "Java retains expression callees in its explicit invoke helper",
  new JavaCodeGenerator().generateExpression(callback) ===
    "invoke(transform, 7)",
);
const compound = new CallExpr(range, "printf", [new ConstExpr(range, 7)]);
compound.callee = new CallExpr(range, "factory", []);
assert(
  "an effectful callee is evaluated once and overrides static-name rewrites",
  new CCodeGenerator().generateExpression(compound, 0) === "factory()(7)" &&
    new PythonCodeGenerator().generateExpression(compound, 0) ===
      "factory()(7)",
);

for (
  const [name, callee, expected] of [
    [
      "function address",
      new UnaryExpr(
        range,
        UnaryOperator.AddressOf,
        new VarRefExpr(range, "callback"),
      ),
      "(&callback)(7)",
    ],
    [
      "dereferenced function pointer",
      new MemExpr(range, new VarRefExpr(range, "callback")),
      "(*(callback))(7)",
    ],
    [
      "cast function pointer",
      new CastExpr(
        range,
        { name: "Callback" } as any,
        new VarRefExpr(range, "callback"),
      ),
      "((Callback)callback)(7)",
    ],
    [
      "conditional function pointer",
      new ConditionalExpr(
        range,
        new VarRefExpr(range, "ready"),
        new VarRefExpr(range, "yes"),
        new VarRefExpr(range, "no"),
      ),
      "((ready ? yes : no))(7)",
    ],
  ] as const
) {
  const call = new CallExpr(range, "x9", [new ConstExpr(range, 7)]);
  call.callee = callee;
  for (
    const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]
  ) {
    assert(
      `C-family preserves ${name} call precedence`,
      generator.generateExpression(call, 0) === expected,
    );
  }
}
assert(
  "CallExpr text honors its callee expression",
  callback.toString() === "transform(7)",
);

{
  const call = new CallExpr(range, "ignored", [new ConstExpr(range, 7)]);
  call.callee = new CallExpr(range, "factory", []);
  call.constructorCall = true;
  const source = new JavaScriptCodeGenerator().generateExpression(call);
  let factories = 0;
  let constructions = 0;
  const factory = () => {
    factories++;
    return function (this: { value: number }, value: number) {
      constructions++;
      this.value = value;
    };
  };
  const result = new Function("factory", `return ${source};`)(factory);
  assert(
    "JavaScript new constructs the returned constructor exactly once",
    result.value === 7 && factories === 1 && constructions === 1,
  );
  const member = new CallExpr(range, "ignored", [new ConstExpr(range, 9)]);
  member.callee = new MemberAccessExpr(
    range,
    new CallExpr(range, "holder", []),
    "Ctor",
  );
  member.receiver = new VarRefExpr(range, "wrongReceiver");
  member.constructorCall = true;
  const holderValue = { Ctor: factory() };
  let holderCalls = 0;
  const built = new Function(
    "holder",
    `return ${new JavaScriptCodeGenerator().generateExpression(member)};`,
  )(() => {
    holderCalls++;
    return holderValue;
  });
  assert(
    "JavaScript constructor member lookup evaluates its holder once and uses new binding",
    built.value === 9 && holderCalls === 1 && built !== holderValue,
  );
}

const config = new Config();
assert(
  "callable lifting is enabled and discoverable by default",
  config.getBoolean("lift.callables") === true &&
    config.toListing().includes("lift.callables = true") &&
    config.getOptions("lift.callables")?.join(",") === "true,false",
);
assert(
  "callable lifting can be disabled through pdqe configuration",
  config.setFromString("lift.callables=false")?.value === false &&
    config.getBoolean("lift.callables") === false,
);

const reads = variableReadNames(callback);
assert("callee values participate in AST reads", reads.has("transform"));
replaceVariableReads(
  callback,
  "transform",
  () => new VarRefExpr(range, "saved"),
);
assert(
  "callee reads participate in normal AST rewriting",
  callback.callee instanceof VarRefExpr && callback.callee.name === "saved",
);
let visited = false;
walkAst(callback, (node) => {
  if (node === callback.callee) visited = true;
});
assert("callee values are traversed", visited);

const r2 = {
  getRegisterProfile: () => ({
    alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "R0", reg: "x0" }],
    reg_info: [{ name: "x0", size: 64 }, { name: "x9", size: 64 }],
  }),
} as any;
const inst = new IRInstruction(0x1000, 0x1004, IROpcode.Call, [
  new IRRegister("x9", 64),
]);
const value = new VarRefExpr(range, "value");
const context = new VarRefExpr(range, "context");
const fact: CallSiteFact = {
  addr: inst.addr,
  target: "x9",
  args: [value, context],
  confidence: "high",
  provenance: ["signature"],
  callable: {
    abi: "swift-thick",
    callee: new VarRefExpr(range, "transform"),
    code: new VarRefExpr(range, "x9"),
    context,
    args: [value],
    resultType: new TypeInfo("Int", 64),
    provenance: ["signature", "entry-parameter"],
  },
};
const recovery = new CallArgRecovery(r2);
const exprMapper = new ExprMapper({
  r2,
  currentInsts: [inst],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => recovery.getArgRegisters(),
  arch: recovery.archModel(),
});
const mapper = new InstructionMapper({
  r2,
  currentInsts: [inst],
  exprMapper,
  callArgRecovery: recovery,
  callSiteFacts: new Map([[inst.addr, fact]]),
});
try {
  GlobalConfig.set("lift.callables", true);
  const lifted = (mapper.mapInstruction(inst) as ExprStmtNode).expr as CallExpr;
  assert(
    "proved callable facts become one source call with exact result type",
    lifted.callee instanceof VarRefExpr && lifted.callee.name === "transform" &&
      lifted.args.length === 1 && lifted.args[0] === value &&
      lifted.typeInfo?.name === "Int",
  );
  assert(
    "machine arguments remain available for disabled lifting",
    fact.args.length === 2 && fact.args[1] === context,
  );
  GlobalConfig.set("lift.callables", false);
  const raw = (mapper.mapInstruction(inst) as ExprStmtNode).expr as CallExpr;
  assert(
    "disabled ABI lifting retains raw target and hidden arguments",
    !raw.callee && raw.func === "x9" && raw.args.length === 2,
  );
  const semanticCall = new CallExpr(range, "__call", [value]);
  semanticCall.callee = new VarRefExpr(range, "existingFunction");
  semanticCall.receiver = new VarRefExpr(range, "object");
  assert(
    "disabled ABI lifting preserves existing JavaScript callee and receiver semantics",
    new JavaScriptCodeGenerator().generateExpression(semanticCall) ===
      "existingFunction.call(object, value)",
  );
} finally {
  GlobalConfig.set("lift.callables", true);
}

const typed = new CallExpr(range, "misleadingStaticName", [
  new ConstExpr(range, 3),
]);
typed.callee = new VarRefExpr(range, "transform");
typed.typeInfo = new TypeInfo("Int", 64);
const fn = new FunctionNode(
  range,
  "apply",
  {
    name: "apply",
    parameters: [],
    returnType: { name: "int", size: 32 },
  } as any,
  new BlockNode(range, [new ReturnNode(range, typed)]),
);
new TypePropagator({
  getFunctionType: () => ({
    returnType: { name: "double", size: 64 },
    parameters: [{ type: { name: "char *", size: 64 } }],
  }),
}).propagate(fn);
assert(
  "callable result type survives unrelated static-name metadata",
  typed.typeInfo?.name === "Int",
);
assert(
  "expression callees do not apply unrelated named parameter types",
  typed.args[0].typeInfo?.name !== "char *",
);
