// Function parameter lookup must follow explicit ABI storage before source
// order, especially when integer and FP register banks are interleaved.

import { AstFixup } from "../src/structurer/AstFixup.ts";
import { ReturnNode, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  bindForwardedDoubles,
  functionParameterForRegister,
  functionParameterIndexForRegister,
  refineEqualityInputs,
  refineWordInputs,
} from "../src/analysis/FunctionParameterStorage.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
}

const profile = {
  alias_info: [
    ...Array.from({ length: 7 }, (_, index) => ({
      role_str: `A${index}`,
      reg: `x${index}`,
    })),
    { role_str: "R0", reg: "x0" },
  ],
  reg_info: [
    ...Array.from({ length: 7 }, (_, index) => [
      { name: `x${index}`, size: 64, offset: index * 64 },
      {
        name: `w${index}`,
        size: 32,
        offset: index * 64,
        parent: `x${index}`,
      },
    ]).flat(),
    { name: "s0", size: 32, offset: 1024 },
  ],
};
const arch = ArchModel.fromRegisterProfile(profile);
const parameters = [
  { name: "env", storage: "x0" },
  { name: "receiver", storage: "x1" },
  { name: "wide1", storage: "x2" },
  { name: "wide2", storage: "x3" },
  { name: "count", storage: "x4" },
  { name: "ratio", storage: "s0" },
  { name: "enabled", storage: "x5" },
];

assert(
  "explicit storage resolves a later GPR past an interleaved FP parameter",
  functionParameterForRegister(parameters, "w5", arch)?.name === "enabled",
);
assert(
  "explicit FP storage resolves outside the GPR argument list",
  functionParameterForRegister(parameters, "s0", arch)?.name === "ratio",
);
assert(
  "positional fallback cannot contradict an explicit parameter location",
  functionParameterIndexForRegister(parameters, "x6", arch) === -1,
);
assert(
  "IR ref locations are accepted as storage aliases",
  functionParameterForRegister([{ name: "value", ref: "x5" }], "w5", arch)
    ?.name === "value",
);

assert(
  "mixed-ABI lookup returns the source parameter index for x5",
  functionParameterIndexForRegister(parameters, "w5", arch) === 6,
);

console.log("function-parameter-storage: all assertions passed");

const input = new VarRefExpr([0, 4], "x6");
new AstFixup().renameInputRegisters(
  [new ReturnNode([0, 4], input)],
  parameters,
  arch,
);
assert(
  "renaming leaves an unassigned GPR distinct from a positional argument",
  input.name === "x6",
);

import {
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator, type FunctionType } from "../src/ir/IRTypes.ts";

for (const sharedPositions of [false, true]) {
  const fn = new IRFunction("wrapper", 8);
  const floating = ["f0", "f1"];
  const storage = floating[sharedPositions ? 1 : 0];
  const model = ArchModel.fromRegisterProfile({
    reg_info: floating.map((name, i) => ({
      name,
      size: 128,
      offset: i * 128,
      type_str: "vec128",
    })),
  });
  fn.callingConvention = {
    name: "test",
    args: ["x0", "x1"],
    registerVarargs: { floating, sharedPositions, stackOffset: 0 },
  };
  const inst = new IRInstruction(8, 12, IROpcode.Call);
  inst.callTarget = "printf";
  fn.addInstruction(inst, 8);
  const input = new VarRefExpr([8, 12], storage);
  const call = new CallExpr([8, 12], "printf", [
    new ConstExpr([8, 12], "%d %f"),
    new VarRefExpr([8, 12], "x0"),
    input,
  ]);
  const sig: FunctionType = {
    name: "wrapper",
    returnType: TypeInfo.integer(32),
    returnTypeSource: "default",
    parameters: [{
      name: "arg1",
      type: TypeInfo.integer(64),
      weakType: true,
      storage: "x0",
    }],
  };
  const params = sig.parameters;
  bindForwardedDoubles(fn, sig, [
    new AssignmentNode([4, 8], input, new ConstExpr([4, 8], 0)),
    call,
  ], model);
  assert("a local write kills the incoming value", params.length === 1);
  bindForwardedDoubles(fn, sig, [call], model);
  assert(
    "recover the next untouched floating input",
    params.length === 2 && params[1].storage === storage &&
      params[1].type.name === "double",
  );
  sig.returnTypeSource = "r2";
  params[1].storage = "custom";
  bindForwardedDoubles(fn, sig, [call], model);
  assert("explicit custom storage wins", params[1].storage === "custom");
  params[1].storage = "x1";
  bindForwardedDoubles(fn, sig, [call], model);
  assert(
    "correct the positional default for a declared double",
    params[1].storage === storage,
  );
  params.pop();
  bindForwardedDoubles(fn, sig, [call], model);
  assert("do not extend a declared signature", params.length === 1);
  sig.returnTypeSource = "default";
  fn.addInstruction(new IRInstruction(12, 16, IROpcode.Call), 8);
  bindForwardedDoubles(fn, sig, [call], model);
  assert("additional calls need a clobber proof", params.length === 1);
}
console.log("PASS direct and copied floating input storage");

for (
  const mode of [
    "word",
    "pointer",
    "wide",
    "mixed",
    "explicit",
    "unmapped",
    "after-call",
    "unmapped-wide",
  ]
) {
  const fn = new IRFunction("test", 8);
  const sig: FunctionType = {
    name: "test",
    parameters: [{
      name: "arg1",
      storage: "x0",
      weakType: mode !== "explicit",
      type: TypeInfo.integer(64),
    }],
    returnType: TypeInfo.integer(32),
  };
  const read = (addr: number, wide = false) => {
    const inst = new IRInstruction(addr, addr + 4, IROpcode.Cmp);
    inst.variableAccess = { source: "afvxj", reads: ["arg1"], writes: [] };
    inst.opex = {
      operands: [{
        type: "reg",
        size: wide ? 8 : 4,
        rw: 1,
        value: wide ? "x0" : "w0",
      }],
    };
    if (mode === "pointer") {
      inst.opex.operands!.push({ type: "mem", base: "x0", size: 4 });
    }
    if (mode === "unmapped") inst.opex = undefined;
    fn.addInstruction(inst, 8);
  };
  if (mode === "after-call") {
    fn.addInstruction(new IRInstruction(8, 12, IROpcode.Call), 8);
  }
  read(12, mode === "wide");
  if (mode === "mixed") read(16, true);
  if (mode === "unmapped-wide") {
    fn.addInstruction(
      new IRInstruction(
        16,
        20,
        IROpcode.Cmp,
        [],
        new RegisterExpression(new IRRegister("x0", 64)),
      ),
      8,
    );
  }
  refineWordInputs(fn, sig, arch);
  assert(
    "narrow only consistent live word inputs: " + mode,
    sig.parameters[0].type.size === (mode === "word" ? 32 : 64),
  );
}

for (
  const mode of [
    "byte",
    "half",
    "mixed",
    "explicit",
    "declared",
    "other",
    "ordered",
    "unused",
    "pointer",
    "missing",
  ]
) {
  const r: [number, number] = [4, 8];
  const sig: FunctionType = {
    name: "compare",
    returnType: TypeInfo.integer(32),
    returnTypeSource: mode === "declared" ? "r2" : "default",
    parameters: [{
      name: "arg1",
      storage: "x0",
      type: mode === "pointer"
        ? new TypeInfo("char *", 64, true)
        : TypeInfo.integer(64),
      weakType: mode !== "explicit",
    }],
  };
  const input = () => new VarRefExpr(r, "arg1");
  const check = (bits: number) => {
    const expr = new BinaryExpr(
      r,
      mode === "ordered" ? BinaryOperator.Lt : BinaryOperator.Eq,
      new VarRefExpr(r, "other"),
      input(),
    );
    if (mode !== "missing") expr.integer = integerSemantics(bits);
    return new ReturnNode(r, expr);
  };
  const bits = mode === "half" ? 16 : 8;
  const body = mode === "unused" ? [] : [
    check(bits),
    mode === "other"
      ? new ReturnNode(r, input())
      : check(mode === "mixed" ? 32 : bits),
  ];
  refineEqualityInputs(sig, body, arch);
  assert(
    "narrow equality input " + mode,
    sig.parameters[0].type.name ===
      (mode === "pointer"
        ? "char *"
        : mode === "byte"
        ? "uint8_t"
        : mode === "half"
        ? "uint16_t"
        : "int64_t"),
  );
}
console.log("PASS narrow comparison inputs and conflicting evidence");

import { Structurer } from "../src/analysis/Structurer.ts";
for (const inferred of [true, false]) {
  const fn = new IRFunction("update", 8, new TypeInfo("void", 0));
  fn.discardedResult = inferred;
  fn.args.push({ name: "arg1", ref: "x0", type: TypeInfo.integer(64) });
  const use = new IRInstruction(8, 12, IROpcode.Cmp);
  use.variableAccess = { source: "afvxj", reads: ["arg1"], writes: [] };
  use.opex = { operands: [{ type: "reg", size: 4, rw: 1, value: "w0" }] };
  fn.addInstruction(use, 8);
  fn.addInstruction(new IRInstruction(12, 16, IROpcode.Ret), 8);
  const ast = new Structurer(undefined, { sourceLanguage: "c" }).structure(
    fn,
    undefined,
    [],
    arch,
  );
  assert(
    "inferred void preserves word evidence " + inferred,
    ast.signature.parameters[0]?.type.size === (inferred ? 32 : 64),
  );
}
