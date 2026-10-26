import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  instructionExprs,
  RegisterExpression,
  SystemEffectExpression,
} from "../src/ir/IR.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
const names = [
  "r0",
  "r1",
  "r7",
  "r9",
  "sp",
  "lp",
  "r31",
  "pc",
  "z",
  "s",
  "ov",
  "cy",
];
const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "SP", reg: "sp" }, {
    role_str: "LR",
    reg: "lp",
  }, { role_str: "R0", reg: "r1" }],
  reg_info: names.map((name, i) => ({
    name,
    size: i >= 8 ? 1 : 32,
    offset: name === "r0" ? -1 : (name === "r31" ? 5 : i) * 32,
    type_str: i >= 8 ? "flg" : "gpr",
  })),
};
const ret = { type: "ret", opcode: "jmp [lp]", esil: "lp,PC,:=,0,r0,:=" };
function build(
  esils: string[],
  split = false,
  fixed = new Map<string, bigint>(),
) {
  const ops = esils.map((esil, i) => ({
    addr: 0x1000 + i * 4,
    size: 4,
    type: "mov",
    opcode: "mov r7, lp",
    esil,
  }));
  const end = { ...ret, addr: 0x1000 + ops.length * 4, size: 2 };
  const blocks = split
    ? [{ addr: 0x1000, ops, succs: [end.addr] }, {
      addr: end.addr,
      ops: [end],
      succs: [],
    }]
    : [{ addr: 0x1000, ops: [...ops, end], succs: [] }];
  const host: any = {
    getRegisterProfile: () => profile,
    getFixedRegisterValues: () => fixed,
    getFunctions:
      () => [{ name: "transfer", addr: 0x1000, size: end.addr + 2 - 0x1000 }],
    getFunctionCFG: () => ({ blocks }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const fn = new IRBuilder(host).buildIRForFunctionAt(0x1000)!;
  return {
    fn,
    host,
    end: [...fn.basicBlocks.values()].flatMap((b) => b.instructions).at(-1)!,
  };
}
function assert(name: string, condition: boolean) {
  if (!condition) throw Error(name);
  console.log(`PASS ${name}`);
}
for (const split of [false, true]) {
  const { fn, host, end } = build([
    "12128,lp,+,[2],lp,:=,0,r0,:=",
    "r9,0xffffffff,^,r0,=,31,$s,s,:=,$z,z,:=,0,ov,:=,0,r0,:=",
    "r0,r1,=,0,r0,:=",
  ], split);
  assert(
    `non-stack link load remains an indirect transfer (split=${split})`,
    end.expr instanceof SystemEffectExpression && end.expr.terminates,
  );
  const arch = ArchModel.fromRegisterProfile(profile);
  new ConstPropPass(arch).apply(fn);
  new DeadCodeElimPass(arch).apply(fn);
  const code = new CCodeGenerator().generateFunction(
    new Structurer(host).structure(fn, new ReachingDefsPass(arch).analyze(fn)),
  );
  assert(
    `link-load and output-register writes survive cleanup (split=${split})`,
    code.includes("uint16_t") && code.includes("6064") &&
      /r1\s*=\s*0/.test(code) &&
      code.includes("__reflow_control_indirect_jump(lp)") &&
      !code.includes("return 0"),
  );
  assert(
    "hardwired-zero destinations never become pretend variables",
    ![...fn.basicBlocks.values()].some((block) =>
      block.instructions.some((inst) =>
        instructionExprs(inst).some((expr) =>
          expr instanceof AssignExpression &&
          expr.dst instanceof RegisterExpression &&
          expr.dst.register.name === "r0"
        )
      )
    ),
  );
}
for (
  const [name, instructions] of [
    ["untouched link", []],
    ["stack restore", ["4,sp,+,[4],lp,="]],
    ["saved entry link", ["lp,r7,=", "8192,lp,=", "r7,lp,="]],
  ] as [string, string[]][]
) {
  assert(
    `${name} retains ordinary return semantics`,
    !(build(instructions).end.expr instanceof SystemEffectExpression),
  );
}
assert(
  "link aliases cannot hide an overwritten target",
  build(["12128,lp,+,[2],r31,="]).end.expr instanceof SystemEffectExpression,
);
assert(
  "constant return destinations stay explicit",
  build(["8192,lp,="]).end.expr instanceof SystemEffectExpression,
);
assert(
  "readonly return destinations stay explicit",
  build([], false, new Map([["lp", 8192n]])).end.expr instanceof
    SystemEffectExpression,
);

const { normalizeFirmwareJumpTarget } = await import(
  "../src/semantics/Firmware.ts"
);
const { ConstantExpression, IRConstant, BinaryOpExpression } = await import(
  "../src/ir/IR.ts"
);
const { foldIntegerBinary } = await import("../src/ir/ConstantFolding.ts");
const v850 = ArchModel.fromRegisterProfile({
  ...profile,
  reg_info: [
    ...profile.reg_info,
    ...["tp", "eipc", "eipsw", "psw"].map((name, i) => ({
      name,
      size: 32,
      offset: 0x1000 + i * 32,
      type_str: "gpr",
    })),
  ],
});
for (const value of [0, 1, 0x7fff, 0x8000, 0xffff, 0xffffffff]) {
  const target = normalizeFirmwareJumpTarget(
    v850,
    { bytes: "7f00", size: 2 },
    new ConstantExpression(new IRConstant(value, 32)),
  );
  assert(
    `V850 JMP clears bit zero of 0x${value.toString(16)}`,
    target instanceof BinaryOpExpression &&
      target.left instanceof ConstantExpression &&
      target.right instanceof ConstantExpression &&
      BigInt(
          foldIntegerBinary(
            target.op,
            target.left.constant,
            target.right.constant,
            target.integer,
          )!.value,
        ) === (BigInt(value) & 0xfffffffen),
  );
}
