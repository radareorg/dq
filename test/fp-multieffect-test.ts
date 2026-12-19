import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, condition: boolean): void {
  if (!condition) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// Current ARM64 ESIL appends upper-vector zeroing to scalar FP writes.
// Both typed and untyped function metadata must preserve every effect and
// annotate the primary literal, rather than inspecting only the final zero.
for (const typed of [false, true]) {
  const names = [
    "x0",
    "x8",
    "x9",
    "x10",
    "sp",
    "d1",
    "d2",
    "d3",
    "v1h",
    "v2h",
    "v3h",
    "w8",
    "d4",
    "v4h",
  ];
  const operations = [
    ["fmov d1, 2.0", "0x4000000000000000,d1,=,0,v1h,="],
    ["fmov d2, 1.5", "0x3ff8000000000000,d2,=,0,v2h,="],
    ["fmov d3, 3.0", "0x4008000000000000,d3,=,0,v3h,="],
    ["mov x8, 5", "5,x8,="],
    ["ldp x8, x9, [sp]", "sp,[8],sp,8,+,[8],x9,=,x8,="],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    ["mov x8, 5", "5,x8,=,0,x9,="],
    ["mov w8, w0", "x0,w8,="],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    // A synthetic raw-bit expression checks that a high-half write does not
    // invalidate the disjoint low-half value used by a later computation.
    ["raw low-half computation", "d1,d1,|,d4,=,0,v4h,="],
    ["mov x8, 5", "5,x8,=,0,x9,="],
    ["bl function", ""],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    ["mov x8, 5", "5,x8,=,0,x9,="],
    ["unknown instruction", "7,x8,=,[*]"],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    ["mov x8, 5", "5,x8,=,0,x9,="],
    ["conditional write", "x0,?{,x0,x8,=,}"],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    ["fmov d1, 2.0", "0x4000000000000000,d1,=,0,v1h,="],
    ["fmov d2, 1.5", "0x3ff8000000000000,d2,=,0,v2h,="],
    ["fadd d4, d1, d2", "d2,d1,F+,d4,=,0,v4h,="],
    ["mov x8, 5", "5,x8,=,0,x9,="],
    ["str x0, [sp]", "x0,sp,=[8]"],
    ["add x10, x8, 1", "1,x8,+,x10,="],
    [
      "fadd d4, d1, d2",
      "0x3ff8000000000000,0x4000000000000000,F+,d4,=,0,v4h,=",
    ],
    ["fadd d4, d1, d2", "0x3ff8000000000000,0x4000000000000000,F+"],
  ];
  const r2: Radare2Interface = {
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "A0", reg: "x0" }, {
        role_str: "SP",
        reg: "sp",
      }],
      reg_info: names.map((name, i) => ({
        name,
        size: name === "w8" ? 32 : 64,
        offset: /^[dv]/.test(name)
          ? (Number(name.match(/\d+/)![0]) - 1) * 128 +
            (name.endsWith("h") ? 64 : 0)
          : name === "w8"
          ? names.indexOf("x8") * 64
          : i * 64,
        type_str: name.startsWith("d") || name.startsWith("v") ? "fpu" : "gpr",
      })),
    }),
    analyzeAll: () => {},
    getFunctions: () => [{
      addr: 0x1000,
      name: "float_literals",
      size: operations.length * 4,
      callconv: "native",
    }],
    getFunctionSignature: () =>
      typed
        ? { ret: "int", args: [{ name: "argc", type: "int", cc: "x0" }] }
        : null,
    getFunctionCFG: () => ({
      blocks: [{
        addr: 0x1000,
        size: operations.length * 4,
        succs: [],
        ops: operations.map(([opcode, esil], i) => ({
          addr: 0x1000 + i * 4,
          size: 4,
          type: opcode.startsWith("bl ") ? "call" : i === 4 ? "load" : "mov",
          opcode,
          esil,
        })),
      }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getFunctionTypesJson: () => [],
    getFunctionTypesC: () => "",
    getStructsC: () => "",
    getEnumsC: () => "",
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  const instructions = [...fn.basicBlocks.values()].flatMap((block) =>
    block.instructions
  );
  for (const [index, value] of [2, 1.5, 3].entries()) {
    const instruction = instructions[index];
    const effects = instructionExprs(instruction);
    const assignment = effects[0];
    const zero = effects[1];
    assert(
      `scalar FP literal ${value} survives upper zeroing (typed=${typed})`,
      effects.length === 2 && assignment instanceof AssignExpression &&
        assignment.src instanceof ConstantExpression &&
        assignment.src.constant.doubleValue === value,
    );
    assert(
      `upper zero remains an independent effect (typed=${typed})`,
      zero instanceof AssignExpression &&
        zero.dst instanceof RegisterExpression &&
        zero.dst.register.name === `v${index + 1}h` &&
        zero.src instanceof ConstantExpression &&
        zero.src.constant.value === 0 && instruction.expr === zero,
    );
  }
  const sum = instructionExprs(instructions[5])[0];
  assert(
    `multi-register loads invalidate earlier known constants (typed=${typed})`,
    sum instanceof AssignExpression && sum.src instanceof BinaryOpExpression &&
      sum.src.left instanceof RegisterExpression &&
      sum.src.left.register.name === "x8",
  );
  const aliasSum = instructionExprs(instructions[8])[0];
  assert(
    `narrow unknown writes invalidate multieffect wider constants (typed=${typed})`,
    aliasSum instanceof AssignExpression &&
      aliasSum.src instanceof BinaryOpExpression &&
      aliasSum.src.left instanceof RegisterExpression &&
      aliasSum.src.left.register.name === "x8",
  );
  const copied = instructionExprs(instructions[9])[0];
  assert(
    `upper-half zeroing preserves independent low-half constants (typed=${typed})`,
    copied instanceof AssignExpression &&
      copied.src instanceof ConstantExpression &&
      copied.src.constant.value === 0x4000000000000000n &&
      copied.src.constant.doubleValue === 2,
  );
  for (
    const [index, kind] of [[12, "call"], [15, "unknown effect"], [
      18,
      "conditional write",
    ]] as const
  ) {
    const effect = instructionExprs(instructions[index])[0];
    assert(
      `${kind} invalidates multieffect constants (typed=${typed})`,
      effect instanceof AssignExpression &&
        effect.src instanceof BinaryOpExpression &&
        effect.src.left instanceof RegisterExpression &&
        effect.src.left.register.name === "x8",
    );
  }
  const floatingSum = instructionExprs(instructions[21])[0];
  assert(
    `floating addition is never integer-folded over raw IEEE bits (typed=${typed})`,
    floatingSum instanceof AssignExpression &&
      floatingSum.src instanceof BinaryOpExpression,
  );
  const afterStore = instructionExprs(instructions[24])[0];
  assert(
    `pure memory stores preserve known register values (typed=${typed})`,
    afterStore instanceof AssignExpression &&
      afterStore.src instanceof ConstantExpression &&
      afterStore.src.constant.value === 6,
  );
  const constantSum = instructionExprs(instructions[25])[0];
  assert(
    `constant raw FP sums stay arithmetic expressions (typed=${typed})`,
    constantSum instanceof AssignExpression &&
      constantSum.src instanceof BinaryOpExpression,
  );
  assert(
    `standalone raw FP expressions bypass integer constant folding (typed=${typed})`,
    instructionExprs(instructions[26])[0] instanceof BinaryOpExpression,
  );
}
