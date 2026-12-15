// Function parameter lookup must follow explicit ABI storage before source
// order, especially when integer and FP register banks are interleaved.

import { AstFixup } from "../src/structurer/AstFixup.ts";
import { ReturnNode, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  functionParameterForRegister,
  functionParameterIndexForRegister,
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

console.log(`PASS ${name}`);
