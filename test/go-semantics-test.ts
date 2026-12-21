import {
  goRegisterConvention,
  goRuntimePrototype,
  isGoPanicHelper,
  recoverGoControlFlow,
  recoverGoStackSplit,
} from "../src/semantics/Go.ts";
import { recoverGoRuntime } from "../src/semantics/GoRuntime.ts";
import { registerInputs } from "../src/analysis/RegisterInputs.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import {
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import type { FunctionCFG } from "../src/r2/RadareInterface.ts";
import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
const r: [number, number] = [1, 2];
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "rax" }, { role_str: "A1", reg: "rbx" }],
  reg_info: [{ name: "rax", size: 64, offset: 0 }, {
    name: "eax",
    size: 32,
    offset: 0,
  }, {
    name: "rbx",
    size: 64,
    offset: 64,
  }],
});
const cfg = {
  blocks: [
    { addr: 1, succs: [2, 3], ops: [] },
    {
      addr: 2,
      succs: [4],
      ops: [{ addr: 2, opcode: "mov rbx, 0", esil: "0,rbx,=" }],
    },
    { addr: 3, succs: [4], ops: [] },
    {
      addr: 4,
      succs: [],
      ops: [{ addr: 4, opcode: "add rax, rbx", esil: "rbx,rax,+=" }],
    },
  ],
};
assert(
  "register inputs include a value undefined on one predecessor",
  registerInputs(cfg, 1, arch).has("rbx"),
);
assert(
  "register self-XOR is a definition, not an entry read",
  !registerInputs(
    {
      blocks: [{
        addr: 1,
        succs: [],
        ops: [{ addr: 1, opcode: "xor rax, rax", esil: "rax,rax,^,rax,=" }],
      }],
    },
    1,
    arch,
  ).has("rax"),
);
for (const masked of [true, false]) {
  const esil = "eax,rax,^," + (masked ? "0xffffffff,&," : "") + "rbx,=";
  const inputs = registerInputs(
    {
      blocks: [{ addr: 1, succs: [], ops: [{ addr: 1, esil }] }],
    },
    1,
    arch,
  );
  assert(
    masked
      ? "cancelling the masked low half needs no incoming register"
      : "the unmasked high half still reads the incoming register",
    inputs.has("rax") === !masked,
  );
}
assert(
  "Go register ABI covers extended ARM64 arguments and AMD64 ordering",
  goRegisterConvention("arm", 64)?.args[15] === "x15" &&
    goRegisterConvention("x86", 64)?.args[1] === "rbx" &&
    !goRegisterConvention("x86", 32),
);
const stack = new CFGNormalizer().normalize({
  blocks: [
    {
      addr: 1,
      jump: 20,
      fail: 4,
      succs: [],
      ops: [{ addr: 1, opcode: "ldr x16, [x28, 0x10]" }, {
        addr: 2,
        opcode: "cmp sp, x16",
      }, { addr: 3, opcode: "b.ls 20", type: "cjmp", jump: 20 }],
    },
    { addr: 4, succs: [], ops: [{ addr: 4, opcode: "ret" }] },
    {
      addr: 20,
      succs: [],
      ops: [{ addr: 20, opcode: "mov x3, x30" }, {
        addr: 24,
        opcode: "bl 100",
        jump: 100,
      }, { addr: 28, opcode: "b 1", jump: 1, type: "jmp" }],
    },
  ],
});
assert(
  "CFG retains instruction-level jumps to function entry",
  stack.blocks[2].succs.includes(1),
);
assert(
  "verified Go stack split is removed",
  recoverGoStackSplit(
    stack,
    1,
    (addr) => ({ addr, name: "runtime.morestack_noctxt" }),
  ).blocks.length === 2,
);
assert(
  "a user call in an otherwise similar retry path remains",
  recoverGoStackSplit(stack, 1, (addr) => ({ addr, name: "main.retry" })).blocks
    .length === 3,
);
const paired: FunctionCFG = {
  blocks: stack.blocks.map((b) =>
    b.addr !== 20 ? b : {
      ...b,
      ops: [
        { addr: 20, opcode: "stp x0, x1, [sp, 8]" },
        { addr: 24, opcode: "mov x3, x30" },
        { addr: 28, opcode: "bl 100", jump: 100 },
        { addr: 32, opcode: "ldp x0, x1, [sp, 8]" },
        { addr: 36, opcode: "b 1", jump: 1 },
      ],
    }
  ),
};
const functionAt = (addr: number) => ({
  addr,
  name: addr === 100 ? "runtime.morestack_noctxt" : "runtime.panicBounds",
});
assert(
  "ARM64 paired argument spills do not become a source retry loop",
  recoverGoStackSplit(paired, 1, functionAt).blocks.length === 2,
);
for (
  const [save, reload, valid] of [
    ["strh w3", "ldrh w3", true],
    ["str w3", "ldrsw x3", true],
    ["strh w3", "ldrsw x3", false],
    ["strh w3", "ldrh w4", false],
  ] as const
) {
  const cfg = structuredClone(paired);
  const retry = cfg.blocks.find((b) => b.addr === 20)!;
  retry.ops[0].opcode = save + ", [sp, 0x20]";
  retry.ops[3].opcode = reload + ", [sp, 0x20]";
  assert(
    "retry spill " + save + " / " + reload,
    (recoverGoStackSplit(cfg, 1, functionAt).blocks.length === 2) === valid,
  );
}
const padded = (opcode: string): FunctionCFG => ({
  blocks: [
    {
      addr: 1,
      succs: [20, 4],
      ops: [
        { addr: 1, opcode: "cmp rsp, qword [r14 + 0x10]" },
        { addr: 2, opcode: "jbe 20" },
      ],
    },
    { addr: 4, succs: [], ops: [{ addr: 4, opcode: "ret" }] },
    {
      addr: 20,
      succs: [1],
      ops: [
        { addr: 20, opcode },
        { addr: 24, opcode: "call 100", jump: 100 },
        { addr: 29, opcode: "jmp 1", jump: 1 },
      ],
    },
  ],
});
assert(
  "amd64 alignment NOPs in a stack retry have no memory effects",
  recoverGoStackSplit(padded("nop dword [rax]"), 1, functionAt).blocks
        .length === 2 &&
    recoverGoStackSplit(padded("mov eax, dword [rax]"), 1, functionAt).blocks
        .length === 3,
);
const sharedPanic: FunctionCFG = {
  blocks: [...paired.blocks, {
    addr: 40,
    jump: 20,
    succs: [20],
    ops: [{ addr: 40, opcode: "bl 200", jump: 200 }, {
      addr: 44,
      opcode: "nop",
    }],
  }],
};
const fixed = recoverGoControlFlow(sharedPanic, 1, functionAt);
assert(
  "panic fallthrough is terminated before stack retry recognition",
  fixed.blocks.length === 3 && !fixed.blocks.some((b) => b.addr === 20) &&
    fixed.blocks.find((b) => b.addr === 40)?.ops.length === 1 &&
    fixed.blocks.find((b) => b.addr === 40)?.succs.length === 0 &&
    sharedPanic.blocks.find((b) => b.addr === 40)?.succs[0] === 20,
);
assert(
  "an unknown call sharing the retry path prevents stack elision",
  recoverGoControlFlow(sharedPanic, 1, (addr) => ({
    addr,
    name: addr === 100 ? "runtime.morestack_noctxt" : "main.mayReturn",
  })).blocks.length === 4,
);
assert(
  "non-stack paired stores prevent retry elision",
  recoverGoStackSplit(
    {
      blocks: paired.blocks.map((b) =>
        b.addr !== 20 ? b : {
          ...b,
          ops: b.ops.map((op) =>
            op.addr !== 20 ? op : { ...op, opcode: "stp x0, x1, [x2]" }
          ),
        }
      ),
    },
    1,
    functionAt,
  ).blocks.length === 3,
);
assert(
  "panic facts are exact runtime names, not name fragments",
  isGoPanicHelper("sym._runtime.panicBounds") &&
    isGoPanicHelper("runtime.panicSlice3BU.abi0") &&
    !isGoPanicHelper("runtime.panicwrap") &&
    !isGoPanicHelper("main.panicBounds"),
);
assert(
  "runtime boxing and string search have fixed ABI word counts",
  goRuntimePrototype("runtime.convT")?.args.length === 2 &&
    goRuntimePrototype("internal/bytealg.IndexByteString")?.args.length === 3 &&
    goRuntimePrototype("runtime.panicBounds")?.args.length === 0,
);
const print = (name: string, args: any[] = []) =>
  new ExprStmtNode(r, new CallExpr(r, "runtime." + name, args));
const fn = new FunctionNode(
  r,
  "main.hello",
  {} as any,
  new BlockNode(r, [
    print("printlock"),
    print("printstring", [new ConstExpr(r, "λhiTAIL"), new ConstExpr(r, 4)]),
    print("printunlock"),
  ]),
);
recoverGoRuntime(fn, {} as any);
assert(
  "Go strings use byte lengths, not NUL or UTF-16 lengths",
  fn.body.statements.length === 1 &&
    ((fn.body.statements[0] as ExprStmtNode).expr as CallExpr)
        .args[0] instanceof ConstExpr &&
    (((fn.body.statements[0] as ExprStmtNode).expr as CallExpr)
        .args[0] as ConstExpr).value === "λhi",
);

const mixed = new FunctionNode(
  r,
  "main.line",
  {} as any,
  new BlockNode(r, [
    print("printlock"),
    print("printint", [new ConstExpr(r, 7)]),
    print("printsp"),
    print("printbool", [new ConstExpr(r, 1)]),
    print("printnl"),
    print("printunlock"),
  ]),
);
recoverGoRuntime(mixed, {} as any);
const transaction = (mixed.body.statements[0] as ExprStmtNode).expr as CallExpr;
assert(
  "print transactions recover println with exact builtin spacing",
  mixed.body.statements.length === 1 && transaction.func === "println" &&
    transaction.args.length === 2 &&
    transaction.parameterTypes?.[1]?.name === "bool",
);

const runtimeFunction = (expr: CallExpr) =>
  new FunctionNode(
    r,
    "main.test",
    { parameters: [], returnType: TypeInfo.integer(64) } as any,
    new BlockNode(r, [new ReturnNode(r, expr)]),
  );
const search = runtimeFunction(
  new CallExpr(r, "internal/bytealg.IndexByteString", [
    new ConstExpr(r, "λ\0aTAIL"),
    new ConstExpr(r, 4),
    new ConstExpr(r, 97),
  ]),
);
recoverGoRuntime(search, {} as any);
const searchCall = (search.body.statements[0] as ReturnNode).expr as CallExpr;
assert(
  "string search recovers a source call with byte-bounded embedded NUL",
  searchCall.func === "strings.IndexByte" && searchCall.args.length === 2 &&
    (searchCall.args[0] as ConstExpr).value === "λ\0a",
);
const wrapper = runtimeFunction(
  new CallExpr(r, "internal/bytealg.IndexByteString", [
    new ConstExpr(r, "text"),
    new ConstExpr(r, 4),
    new ConstExpr(r, 97),
  ]),
);
wrapper.name = "strings.IndexByte";
recoverGoRuntime(wrapper, {} as any);
assert(
  "recovering the standard helper itself must not create a recursive wrapper",
  ((wrapper.body.statements[0] as ReturnNode).expr as CallExpr).func ===
    "internal/bytealg.IndexByteString",
);
const truncated = runtimeFunction(
  new CallExpr(r, "internal/bytealg.IndexByteString", [
    new ConstExpr(r, "λ"),
    new ConstExpr(r, 1),
    new ConstExpr(r, 97),
  ]),
);
recoverGoRuntime(truncated, {} as any);
assert(
  "a length splitting a UTF-8 codepoint leaves unresolved recovery explicit",
  ((truncated.body.statements[0] as ReturnNode).expr as CallExpr).func ===
    "internal/bytealg.IndexByteString",
);
const dynamic = runtimeFunction(
  new CallExpr(r, "runtime.cmpstring", [
    new VarRefExpr(r, "p"),
    new VarRefExpr(r, "n"),
    new ConstExpr(r, "suffixTAIL"),
    new ConstExpr(r, 6),
  ]),
);
recoverGoRuntime(dynamic, {} as any);
const dynamicCode = new GoCodeGenerator().generateFunction(dynamic);
assert(
  "dynamic string comparison keeps byte-span memory explicit",
  dynamicCode.includes("strings.Compare(unsafe.String(") &&
    dynamicCode.includes('"suffix"') && !dynamicCode.includes("TAIL"),
);
const unknown = runtimeFunction(
  new CallExpr(r, "runtime.unknownHelper", [
    new ConstExpr(r, "textTAIL"),
    new ConstExpr(r, 4),
  ]),
);
recoverGoRuntime(unknown, {} as any);
assert(
  "unknown runtime signatures are not guessed from adjacent words",
  ((unknown.body.statements[0] as ReturnNode).expr as CallExpr).func ===
      "runtime.unknownHelper" &&
    (((unknown.body.statements[0] as ReturnNode).expr as CallExpr)
        .args[0] as ConstExpr).value === "textTAIL",
);

const effectfulCopy = runtimeFunction(
  new CallExpr(r, "runtime.memmove", [
    new VarRefExpr(r, "dst"),
    new VarRefExpr(r, "src"),
    new CallExpr(r, "nextLength", []),
  ]),
);
effectfulCopy.body.statements = [
  new ExprStmtNode(r, (effectfulCopy.body.statements[0] as ReturnNode).expr!),
];
recoverGoRuntime(effectfulCopy, {} as any);
assert(
  "copy recovery never duplicates an effectful length expression",
  ((effectfulCopy.body.statements[0] as ExprStmtNode).expr as CallExpr).func ===
    "runtime.memmove",
);

const unusualSpacing = new FunctionNode(
  r,
  "main.spaces",
  {} as any,
  new BlockNode(r, [
    print("printlock"),
    print("printint", [new ConstExpr(r, 1)]),
    print("printint", [new ConstExpr(r, 2)]),
    print("printnl"),
    print("printunlock"),
  ]),
);
recoverGoRuntime(unusualSpacing, {} as any);
assert(
  "adjacent print values without a separator cannot become println",
  ((unusualSpacing.body.statements[0] as ExprStmtNode).expr as CallExpr)
    .func === "print",
);
