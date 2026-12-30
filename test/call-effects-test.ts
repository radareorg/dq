import {
  eliminateUnusedPureCalls,
  verifyPureLeaf,
} from "../src/analysis/CallEffects.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { containsObservableEffect } from "../src/ast/AstTraversal.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { MemoryLiftingPass } from "../src/passes/MemoryLiftingPass.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
const profile = {
  alias_info: [{ role_str: "A0", reg: "rdi" }, { role_str: "R0", reg: "rax" }, {
    role_str: "SP",
    reg: "rsp",
  }, { role_str: "BP", reg: "rbp" }],
  reg_info: ["rax", "rdi", "rdx", "rbx", "rsp", "rbp", "rip"].map((
    name,
    i,
  ) => ({ name, size: 64, offset: i * 64, type_str: "gpr" })),
};
const arch = ArchModel.fromRegisterProfile(profile);
const cc = { args: ["rdi"], ret: "rax" };
const cfg = (type = "lea", esil = "3,rdi,+,rax,=") => ({
  blocks: [{
    addr: 0x1000,
    size: 8,
    succs: [] as number[],
    ops: [{ addr: 0x1000, size: 4, type, esil, opcode: "lea rax, [rdi + 3]" }, {
      addr: 0x1004,
      size: 1,
      type: "ret",
      esil: "",
      opcode: "ret",
    }],
  }],
});
const effects = verifyPureLeaf(cfg(), arch, cc)!;
assert(
  "integer leaves prove no memory, throw or divergence effects",
  effects?.memory === "none" && effects.returns && !effects.mayThrow,
);
for (
  const [type, esil] of [
    ["load", "rdi,[8],rax,="],
    ["mov", "1,rdi,=[8]"],
    ["mov", "rbx,rax,="],
    ["mov", "1,rsp,="],
    ["call", "0x2000,rip,="],
    ["div", "rdi,0,/,rax,="],
    ["mov", "unsupported,rax,="],
  ]
) {
  assert(
    `pure marker cannot authorize ${esil}`,
    verifyPureLeaf(cfg(type, esil), arch, cc) === undefined,
  );
}
const loop = cfg();
loop.blocks[0].succs.push(0x1000);
assert(
  "looping functions cannot prove termination",
  verifyPureLeaf(loop, arch, cc) === undefined,
);
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 64));
function memory(verified: boolean, registerValue = false) {
  const fn = new IRFunction("memory", 0x1000);
  const slot = () =>
    new MemoryExpression(
      new IRMemoryRef(new IRRegister("rbp", 64), -8, undefined, 1, 64),
    );
  fn.addInstruction(
    new IRInstruction(
      0x1000,
      0x1004,
      IROpcode.Assign,
      [],
      new AssignExpression(
        slot(),
        registerValue
          ? reg("rdi")
          : new ConstantExpression(new IRConstant(7, 64)),
      ),
    ),
    0x1000,
  );
  const call = new IRInstruction(0x1004, 0x1008, IROpcode.Call);
  call.callSummary = {
    address: 0x2000,
    name: "leaf",
    attributes: functionAttributes("P"),
    doesNotReturn: false,
    variadic: false,
    effects: verified ? effects : undefined,
  };
  fn.addInstruction(call, 0x1000);
  const load = new IRInstruction(
    0x1008,
    0x100c,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("rdx"), slot()),
  );
  fn.addInstruction(load, 0x1000);
  new MemoryLiftingPass(arch).apply(fn);
  return (load.expr as AssignExpression).src;
}
assert(
  "verified calls preserve constant frame-slot facts",
  memory(true) instanceof ConstantExpression,
);
assert(
  "P without a proof remains a memory barrier",
  memory(false) instanceof MemoryExpression,
);
assert(
  "pure calls still clobber caller-saved source registers",
  memory(true, true) instanceof MemoryExpression,
);
const constants = new IRFunction("clobbers", 0x3000);
constants.addInstruction(
  new IRInstruction(
    0x3000,
    0x3004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      reg("rdi"),
      new ConstantExpression(new IRConstant(7, 64)),
    ),
  ),
  0x3000,
);
const pureCall = new IRInstruction(0x3004, 0x3008, IROpcode.Call);
pureCall.callSummary = {
  address: 0x2000,
  name: "leaf",
  attributes: functionAttributes("P"),
  doesNotReturn: false,
  variadic: false,
  effects,
};
constants.addInstruction(pureCall, 0x3000);
const readClobbered = new IRInstruction(
  0x3008,
  0x300c,
  IROpcode.Assign,
  [],
  new AssignExpression(reg("rdx"), reg("rdi")),
);
constants.addInstruction(readClobbered, 0x3000);
new ConstPropPass(arch).apply(constants);
assert(
  "constant propagation still kills caller-saved values at verified pure calls",
  (readClobbered.expr as AssignExpression).src instanceof RegisterExpression,
);
{
  const machine = ArchModel.fromRegisterProfile({
    ...profile,
    reg_info: [
      ...profile.reg_info,
      { name: "r10", size: 64, offset: 512, type_str: "gpr" },
      { name: "r10d", size: 32, offset: 512, type_str: "gpr" },
      { name: "r10b", size: 8, offset: 512, type_str: "gpr" },
    ],
  });
  const output = (esil: string, mode = "direct") => {
    const verified = verifyPureLeaf(cfg("mov", esil), machine, cc);
    if (!verified) throw Error(esil);
    const ir = new IRFunction("caller", 4);
    const call = new IRInstruction(4, 8, IROpcode.Call);
    call.opType = "call";
    call.jump = mode === "mismatch" ? 0x2100 : 0x2000;
    call.callSummary = { ...pureCall.callSummary!, effects: verified };
    if (mode === "conditional") call.conditionalCall = reg("rdi");
    ir.addInstruction(call, 4);
    const read = new AssignExpression(reg("rax"), reg("r10"));
    ir.addInstruction(new IRInstruction(8, 12, IROpcode.Assign, [], read), 4);
    new ConstPropPass(machine).apply(ir);
    return read.src;
  };
  for (const esil of ["7,r10,=", "7,r10d,=", "9,r10,=,7,r10,="]) {
    const value = output(esil);
    assert(
      "verified scratch register constant " + esil,
      value instanceof ConstantExpression && value.constant.value === 7,
    );
  }
  for (const esil of ["rdi,r10,=", "7,r10,=,rdi,r10,=", "7,r10b,="]) {
    const value = output(esil);
    assert(
      "partial or unresolved write never becomes a full constant " + esil,
      value instanceof UnknownValueExpression && value.addr === 4,
    );
  }
  for (const mode of ["conditional", "mismatch"]) {
    assert(
      "require a proven direct call " + mode,
      output("7,r10,=", mode) instanceof RegisterExpression,
    );
  }
}

const fn = new FunctionNode(
  [0, 1],
  "test",
  { parameters: [], returnType: { name: "void" } } as any,
  new BlockNode([0, 1]),
);
const argument = new CallExpr([0, 1], "observable", []);
const discarded = new CallExpr([0, 1], "leaf", [argument]);
discarded.functionSummary = {
  address: 0x2000,
  name: "leaf",
  attributes: functionAttributes("P"),
  doesNotReturn: false,
  variadic: false,
  effects,
};
for (const mode of ["saved", "volatile", "explicit", "condition", "system"]) {
  const name = mode === "saved" || mode === "system" ? "rbx" : "rdx";
  const ref = () => new VarRefExpr([0, 1], name);
  const seed = new AssignmentNode(
    [0, 1],
    ref(),
    new VarRefExpr([0, 1], "param"),
  );
  const invoke = new CallExpr([1, 2], "leaf", [ref()]);
  invoke.functionSummary = discarded.functionSummary;
  const site = new IRInstruction(1, 2, IROpcode.Call);
  if (mode === "explicit") {
    site.callStorage = { argumentRegisters: [], preservedRegisters: ["rdx"] };
  }
  if (mode === "system") {
    invoke.callKind = "system-effect";
    invoke.machineClobbers = ["rbx"];
  }
  const ret = new ReturnNode([2, 3], ref());
  const stmts = [
    seed,
    mode === "condition"
      ? new IfNode([1, 3], invoke, new BlockNode([2, 3], [ret]))
      : new ExprStmtNode([1, 2], invoke),
    ...(mode === "condition" ? [] : [ret]),
  ];
  const fixup = new AstFixup();
  fixup.propagateParameterCopies(
    stmts,
    arch,
    [{ name: "param" }],
    new Map([[1, site]]),
  );
  fixup.propagateRegisterTemporaries(stmts, arch);
  assert(
    "call setup precedes register effects: " + mode,
    invoke.args[0] instanceof VarRefExpr && invoke.args[0].name === "param" &&
      ret.expr instanceof VarRefExpr &&
      ret.expr.name ===
        (mode === "saved" || mode === "explicit" ? "param" : name),
  );
}
fn.body.statements = [new ExprStmtNode([0, 1], discarded)];
assert(
  "a verified call retains observable argument evaluation",
  containsObservableEffect(discarded),
);
eliminateUnusedPureCalls(fn);
assert(
  "discarding a pure result evaluates effectful arguments exactly once",
  fn.body.statements.length === 1 &&
    (fn.body.statements[0] as ExprStmtNode).expr === argument,
);
discarded.args = [];
fn.body.statements = [new ExprStmtNode([0, 1], discarded)];
eliminateUnusedPureCalls(fn);
assert(
  "an unused proven leaf call disappears",
  fn.body.statements.length === 0,
);
discarded.functionSummary.effects = undefined;
fn.body.statements = [new ExprStmtNode([0, 1], discarded)];
eliminateUnusedPureCalls(fn);
assert(
  "an unverified pure marker never deletes a call",
  fn.body.statements.length === 1,
);

const commands: string[] = [];
let activeProfile: unknown = profile;
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      commands.push(command);
      const addr = Number(command.match(/@ (0x[0-9a-f]+)/)?.[1]);
      if (command.startsWith("afij")) {
        return JSON.stringify([{
          addr,
          name: `leaf${addr}`,
          size: 8,
          attrs: "P",
          calltype: "amd64",
        }]);
      }
      if (command === "drpj") return JSON.stringify(activeProfile);
      if (command.startsWith("afcrj")) {
        return JSON.stringify(cc);
      }
      if (command.startsWith("agfj")) {
        return JSON.stringify([{
          blocks: cfg().blocks.map((block) => ({
            ...block,
            addr,
            ops: block.ops.map((op, i) => ({ ...op, addr: addr + i * 4 })),
          })),
        }]);
      }
      return "[]";
    },
  }),
);
assert(
  "reported P is validated before publishing effects",
  !!client.getFunctionSummary(0x1000)?.effects,
);
for (let i = 0; i < 100; i++) client.getFunctionSummary(0x1000);
assert(
  "pure effects are cached per function",
  commands.filter((c) => c.startsWith("agfj")).length === 1,
);
for (let i = 0; i < 50; i++) client.getFunctionSummary(0x2000 + i * 16);
assert(
  "optional purity work has a fixed per-invocation probe budget",
  commands.filter((c) => c.startsWith("agfj")).length === 32,
);
activeProfile = { reg_info: [{ name: "r0", size: 32 }] };
client.invalidateMetadata();
assert(
  "profile changes discard native effect proofs for unsupported architectures",
  !client.getFunctionSummary(0x1000)?.effects,
);
activeProfile = profile;
client.invalidateMetadata();
assert(
  "profile changes allow a fresh native proof without stale negative facts",
  !!client.getFunctionSummary(0x1000)?.effects,
);
