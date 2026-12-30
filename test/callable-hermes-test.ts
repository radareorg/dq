import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  MemberAccessExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { JavaScriptCodeGenerator } from "../src/codegen/JavaScriptCodeGenerator.ts";
import type { DecodedOperand } from "../src/r2/RadareInterface.ts";
import { IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import {
  mapHermesInstruction,
  recoverHermesConstructors,
} from "../src/semantics/Hermes.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const generator = new JavaScriptCodeGenerator();
const reg = (value: string, kind?: string, index?: number) => ({
  type: "reg",
  value,
  kind,
  index,
});
function invoke(mnemonic: string, operands: DecodedOperand[]): CallExpr {
  const instruction = new IRInstruction(
    0,
    4,
    IROpcode.Invalid,
    [],
    undefined,
    undefined,
    mnemonic,
  );
  instruction.opex = { operands };
  const statement = mapHermesInstruction(instruction, {}) as AssignmentNode;
  const call = statement.value;
  if (!(call instanceof CallExpr)) {
    throw new Error("expected callable expression");
  }
  return call;
}

for (const enabled of [true, false]) {
  GlobalConfig.set("lift.callables", enabled);
  const plain = invoke("call", [reg("r0"), reg("r1")]);
  const bound = invoke("call", [
    reg("r0"),
    reg("r1"),
    { type: "imm", value: 3 },
    reg("r3", "call_arg", 1),
    reg("r2", "call_this"),
    reg("r4", "call_arg", 0),
  ]);
  const construct = invoke("construct", [
    reg("r0"),
    reg("r1"),
    reg("r2", "call_this"),
    reg("r4", "call_arg", 0),
  ]);
  assert(
    `native callable toggle ${enabled} preserves unbound Hermes callee`,
    plain.callee?.toString() === "r1" && plain.receiver === undefined &&
      generator.generateExpression(plain) === "r1()",
  );
  assert(
    `native callable toggle ${enabled} preserves Hermes this and ordered user args`,
    bound.callee?.toString() === "r1" && bound.receiver?.toString() === "r2" &&
      bound.args.map(String).join() === "r4,r3" &&
      generator.generateExpression(bound) === "r1.call(r2, r4, r3)",
  );
  assert(
    `native callable toggle ${enabled} preserves construct without this argument`,
    construct.constructorCall === true && construct.receiver === undefined &&
      generator.generateExpression(construct) === "new r1(r4)",
  );
  const receiver = { value: 11 };
  const result = new Function(
    "r1",
    "r2",
    "r3",
    "r4",
    `return ${generator.generateExpression(bound)};`,
  )(
    function (this: { value: number }, left: number, right: number) {
      return this.value + left * 10 + right;
    },
    receiver,
    3,
    4,
  );
  assert(
    `native callable toggle ${enabled} emits behaviorally correct Hermes binding`,
    result === 54,
  );
}
GlobalConfig.set("lift.callables", true);

for (const mode of ["saved", "different", "reused", "clobbered"]) {
  const r: [number, number] = [0, 4];
  const v = (name: string) => new VarRefExpr(r, name);
  const local = (name: string, value: CallExpr | VarRefExpr) =>
    new VariableDeclNode(r, name, new TypeInfo("dynamic", 0), value);
  const ctor = new CallExpr(r, "saved", [
    v(mode === "reused" ? "saved" : "arg"),
  ]);
  ctor.constructorCall = true;
  ctor.callee = v("saved");
  const receiver = mode === "clobbered" ? "Ctor" : "receiver";
  const block = new BlockNode(r, [
    local("saved", v(mode === "different" ? "Other" : "Ctor")),
    local(
      receiver,
      new CallExpr(r, "new_this", [
        new MemberAccessExpr(r, v("Ctor"), "prototype"),
      ]),
    ),
    local("result", ctor),
    new AssignmentNode(
      r,
      v("result"),
      new CallExpr(r, "select_object", [v(receiver), v("result")]),
    ),
  ]);
  recoverHermesConstructors(block);
  assert(
    "Hermes constructor alias " + mode,
    mode === "saved"
      ? block.statements.length === 1 &&
        generator.generateExpression(ctor) === "new Ctor(arg)"
      : block.statements.length === 4 && ctor.callee instanceof VarRefExpr &&
        ctor.callee.name === "saved",
  );
}
