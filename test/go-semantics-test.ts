import {
  goRegisterConvention,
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
} from "../src/ast/HighLevelAST.ts";
const r: [number, number] = [1, 2];
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "rax" }, { role_str: "A1", reg: "rbx" }],
  reg_info: [{ name: "rax", size: 64, offset: 0 }, {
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
  "print transactions retain one builtin call and explicit whitespace",
  mixed.body.statements.length === 1 && transaction.func === "print" &&
    transaction.args.length === 4 &&
    (transaction.args[3] as ConstExpr).value === "\n" &&
    transaction.parameterTypes?.[2].name === "bool",
);
