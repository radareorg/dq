import { ConstExpr } from "../src/ast/HighLevelAST.ts";
import { CallSiteAnalyzer } from "../src/analysis/CallSiteAnalyzer.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import {
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { countedStackVarargs } from "../src/semantics/CountedVarargs.ts";
const body = [
  [
    "sub sp, sp, 0x10",
    "mov w0, 0",
    "add x11, sp, 16",
    "str x11, [sp, 8]",
    "mov w8, 4",
  ],
  [
    "ldr x9, [sp, 8]",
    "add x10, x9, 8",
    "str x10, [sp, 8]",
    "ldr w9, [x9]",
    "add w0, w9, w0",
    "subs w8, w8, 1",
    "b.ne 0x114",
  ],
  ["add sp, sp, 16", "ret"],
];
function graph(from = "", to = "", target = 0x114) {
  let addr = 0x100;
  const blocks = body.map((words) => ({
    addr,
    succs: [],
    ops: words.map((opcode) => {
      const op = {
        addr,
        opcode: opcode === from ? to : opcode,
        jump: opcode.startsWith("b.") ? target : undefined,
      };
      addr += 4;
      return op;
    }),
  }));
  return { blocks };
}

function check(expected?: number, from = "", to = "", target = 0x114) {
  if (countedStackVarargs(graph(from, to, target), 8) !== expected) {
    throw Error("unexpected count for " + (from || target));
  }
}
check(4);
if (countedStackVarargs(graph(), 4) !== undefined) {
  throw Error("wrong slot width");
}
check(undefined, "add x11, sp, 16", "add x11, sp, 32");
check(undefined, "str x10, [sp, 8]", "str x10, [sp, 0]");
check(undefined, "add x10, x9, 8", "add x10, x9, 4");
check(undefined, "subs w8, w8, 1", "subs w9, w9, 1");
check(undefined, "", "", 0x118);

// The caller supplies typed stores without assembly text or standard register names.
const target = { addr: 0x100, size: 56, name: "sum", callconv: "test" };
const call = new IRInstruction(20, 24, IROpcode.Call);
call.callTargetAddr = target.addr;
call.callTarget = target.name;
call.callStorage = { argumentRegisters: ["first"] };
call.callSummary = {
  address: target.addr,
  name: target.name,
  variadic: false,
  attributes: functionAttributes(),
  doesNotReturn: false,
};
const stores = [0, 1, 2, 3].map((i) =>
  new IRInstruction(i * 4, i * 4 + 4, IROpcode.Assign, [
    new IRMemoryRef(new IRRegister("sp", 64), i * 8, undefined, 1, 64),
    new IRConstant(i + 10, 64),
  ])
);

function recover(stack: boolean | undefined, setup = stores) {
  const r2 = Object.assign(
    new Radare2Client(
      new MetadataContext({ cmd: () => "[]", fload: () => "" }),
    ),
    {
      variadicOnStack: () => stack,
      getFunctionAt: () => target,
      getFunctionCFG: () => graph(),
      getFunctionType: () => undefined,
    },
  );
  const currentInsts = [...setup, call];
  const localVarMap = new StackSlotNameMap();
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts,
    localVarMap,
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  return new CallSiteAnalyzer({
    r2,
    currentInsts,
    localVarMap,
    callArgRecovery,
    exprMapper,
  })
    .recoverCallArgs(call);
}

const recovered = recover(true);
const expected = [4, 10, 11, 12, 13];
if (
  recovered.args.length !== expected.length ||
  recovered.args.some((arg, i) =>
    !(arg instanceof ConstExpr) || arg.value !== expected[i]
  ) ||
  recovered.consumedAddrs?.length !== stores.length ||
  stores.some((store) => !recovered.consumedAddrs?.includes(store.addr))
) {
  throw Error("the verified count and all four stack slots must survive");
}
const unrelated = new IRInstruction(16, 20, IROpcode.Assign, [
  new IRMemoryRef(new IRRegister("sp", 64), 64, undefined, 1, 64),
  new IRConstant(42, 64),
]);
unrelated.mnemonic = "str";
call.callSummary.variadicOnStack = false;
const overridden = recover(true);
call.callSummary.variadicOnStack = undefined;
for (
  const rejected of [
    overridden,
    recover(false),
    recover(undefined),
    recover(true, stores.slice(0, 3)),
    recover(true, [...stores, unrelated]),
  ]
) {
  if (rejected.consumedAddrs?.length || rejected.args.length === 5) {
    throw Error("unproved call cannot consume stack arguments");
  }
}
