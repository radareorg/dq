import { ArchModel } from "../src/arch/ArchUtils.ts";
import { readFactDocument } from "../src/r2/FactDocument.ts";
import { entryViews, sampleText } from "../src/analysis/ExternalFacts.ts";
import { testClient } from "./harness/client.ts";
import { analysisOptions } from "../src/utils/Config.ts";
import {
  annotateMemory,
  annotateObservations,
} from "../src/analysis/ExternalFacts.ts";
import {
  BlockNode,
  CallExpr,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  MemoryExpression,
} from "../src/ir/IR.ts";

function check(ok: unknown, name: string) {
  if (!ok) throw Error(name);
}
const profile = {
  reg_info: [{ name: "x0", size: 64, offset: 0, type: 0, type_str: "gpr" }],
};
const arch = ArchModel.fromRegisterProfile(profile);
const image = {
  file: "app",
  base: 4096,
  bits: 64,
  cpu: "arm64e",
  mapped: (a: number) => a >= 4096 && a < 8192,
};
const entry = {
  kind: "register",
  register: "x0",
  bits: 64,
  function: 4096,
  scope: "entry",
  strength: "assumption",
  source: "hint",
  value: "0x1000",
};
const pointer = {
  ...entry,
  strength: "observation",
  source: "r2frida",
  session: "stop",
  base: "0x4000",
  value: "0xabcd000000004010",
  addressBits: 48,
};
const doc = (...facts: unknown[]) =>
  JSON.stringify({ version: 1, module: "app", facts });
const read = (...facts: unknown[]) =>
  readFactDocument(doc(...facts), arch, image);
const facts = read(entry, pointer, {
  ...pointer,
  source: "debugger",
  base: "0x5000",
  value: "0x5020",
  addressBits: undefined,
});
check(
  facts.entries.length === 1 && facts.samples?.length === 2 &&
    !facts.errors.length,
  "separate assumptions and observations",
);
check(
  sampleText(facts.samples![0]) ===
      "0xabcd000000004010 -> 0x1010 (r2frida/stop)" &&
    facts.samples![1].value === 0x1020n,
  "raw and rebased samples",
);
for (
  const invalid of [
    null,
    { ...entry, register: "bogus" },
    { ...entry, bits: 128 },
    { ...entry, value: 1e20 },
    { ...entry, source: "debugger" },
    { ...entry, scope: "before" },
    { ...entry, range: 1 },
    { ...pointer, module: "other" },
    { ...pointer, value: 0x7000 },
    { ...pointer, addressBits: undefined },
  ]
) {
  const bad = read(invalid);
  check(
    !bad.entries.length && !bad.samples?.length && bad.errors.length === 1,
    "invalid row " + JSON.stringify(invalid),
  );
}
check(
  readFactDocument("{", arch, image).errors.length &&
    readFactDocument(doc(pointer), arch, { ...image, file: "other" }).errors
      .length,
  "bad JSON or module",
);
check(
  readFactDocument(doc(pointer), arch, { ...image, cpu: "arm64" }).errors
    .length,
  "no implicit PAC stripping",
);
const client = testClient({ getRegisterProfile: () => profile });
let reads = 0;
client.readTextFile = () => {
  reads++;
  return doc(entry);
};
client.context.pipe.cmd = (cmd: string) =>
  cmd === "ij"
    ? JSON.stringify({ core: { file: "app" }, bin: { baddr: 4096, bits: 64 } })
    : "[]";
const options = { ...analysisOptions(), facts: "capture.json" };
client.beginInvocation(options);
check(
  client.getExternalFacts().entries.length === 1 &&
    client.getExternalFacts().entries.length === 1 && reads === 1,
  "one document per invocation",
);
client.beginInvocation(options);
client.getExternalFacts();
check(reads === 2, "refresh captures");

const fn = new IRFunction("dispatch", 4096);
const block = fn.createBlock(4096);
block.addInstruction(new IRInstruction(4096, 4100, IROpcode.Call, []));
block.addInstruction(new IRInstruction(4100, 4104, IROpcode.Jmp, []));
block.switchOp = {
  addr: 4100,
  minVal: 0,
  maxVal: 1,
  cases: [{ value: 0, jump: 4200, addr: 5000 }, {
    value: 1,
    jump: 4300,
    addr: 5008,
  }],
};
const call = new CallExpr([4096, 4100], "indirect", []);
call.callee = new VarRefExpr([4096, 4100], "fp");
const branch = new SwitchNode(
  [4100, 4400],
  new VarRefExpr([4100, 4100], "index"),
  [0, 1, "default"].map((label) =>
    new SwitchCase([4100, 4400], label, new BlockNode([4100, 4400]))
  ),
);
const target = {
  source: "trace",
  strength: "observation",
  kind: "call",
  at: 4096,
  function: 4096,
  bits: 64,
  value: 4200,
  scope: "before",
};
fn.samples = read(
  target,
  { ...target, value: 4300 },
  { ...target, kind: "switch", at: 4100, case: 0 },
  { ...target, kind: "switch", at: 4100, case: 1 },
  { ...target, kind: "register", register: "x0" },
).samples;
const known = new ConstantExpression(new IRConstant(12, 64));
const regs = new Map([["x0", known]]);
annotateObservations(
  fn,
  arch,
  new Map([[4096, { regs, mem: new Map() }]]),
  new BlockNode([4096, 4400], [call, branch]),
  testClient({ getNameAt: (a) => a === 4200 ? "sym.target" : null }),
);
check(
  call.observedTargets?.length === 2 &&
    call.observedTargets[0].name === "sym.target" &&
    call.callee instanceof VarRefExpr && call.callee.name === "fp" &&
    call.targetAddr === undefined,
  "indirect call keeps both targets",
);
check(
  branch.observedTargets?.length === 1 &&
    branch.observedTargets[0].case === 0 && branch.cases.length === 3 &&
    !branch.exhaustive && block.switchOp.cases.length === 2,
  "one observed case leaves other arms intact",
);
check(
  fn.factNotes.some((n) => n.includes("conflicts with static target")) &&
    fn.factNotes.some((n) => n.includes("conflicts with static value")) &&
    regs.get("x0") === known,
  "contradictions leave proofs intact",
);

const dump = {
  ...target,
  kind: "memory",
  session: "break1",
  name: "object",
  bytes: "01020304",
};
const memory = read(dump).memory!;
check(
  memory?.[0].bytes[3] === 4 &&
    read({ ...dump, bytes: "001" }).errors.length === 1 &&
    read({ ...dump, strength: "assumption" }).errors.length === 1,
  "only complete observed bytes",
);
const access = new IRFunction("lookup", 4096);
const load = new MemoryExpression(new IRMemoryRef(undefined, 4201));
const instruction = new IRInstruction(4096, 4100, IROpcode.Assign, [], load);
access.createBlock(4096).addInstruction(instruction);
annotateMemory(
  access,
  memory,
  testClient({ readReadOnlyBytes: () => undefined }),
);
check(
  access.factNotes[0].includes("observed object[4]") &&
    instruction.expr === load && !load.memref.symbol,
  "interior pointer names a capture without changing the load",
);
const immutable = [4, 3, 2, 1];
annotateMemory(
  access,
  memory,
  testClient({ readReadOnlyBytes: () => immutable }),
);
check(
  access.factNotes[1].includes("conflicts with read-only bytes") &&
    immutable[0] === 4 && instruction.expr === load,
  "immutable bytes win",
);

check(
  !entryViews(
    arch,
    read(entry, { ...entry, value: 1 }, { ...entry, value: 1 }).entries,
    fn,
  ).size,
  "repeated hints cannot restore a contradicted assumption",
);
const slot = {
  kind: "slot",
  index: 0,
  bits: 64,
  function: 4096,
  scope: "entry",
  strength: "observation",
  value: 123,
  source: "r2frida",
};
const hook = new IRFunction("hook", 4096);
hook.callingConvention = { name: "cc", args: ["x0"], ret: "x0" };
hook.samples =
  read(slot, { ...slot, scope: "return", value: 124 }, { ...slot, index: 1 })
    .samples;
annotateObservations(
  hook,
  arch,
  new Map(),
  new BlockNode([4096, 4100]),
  client,
);
check(
  hook.factNotes[0].includes("argument[0] x0") &&
    hook.factNotes[1].includes("result[0] x0") && hook.diagnostics.length === 1,
  "match ABI slots only where the function provides storage",
);
