import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { walkAst } from "../src/ast/AstTraversal.ts";
import { CallExpr, VariableDeclNode } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  IRInstruction,
  IROpcode,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { BasicBlockInfo, InstructionInfo } from "../src/r2/RadareInterface.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const guard = (address: number) =>
  `$ds,!,!,?{,0x${address.toString(16)},1,TRAP,BREAK,},`;
const op = (
  addr: number,
  type: string,
  opcode: string,
  esil: string,
  extra = {},
): InstructionInfo => ({ addr, size: 4, type, opcode, esil, ...extra });
function environment(
  blocks: BasicBlockInfo[],
  bits = 64,
  takesArguments = false,
) {
  const names = [
    "zero",
    "at",
    "v0",
    "v1",
    "a0",
    "a1",
    "a2",
    "a3",
    "s0",
    "s1",
    "s2",
    "s3",
    "t9",
    "sp",
    "ra",
    "pc",
  ];
  const profile = {
    alias_info: [
      { role_str: "PC", reg: "pc" },
      { role_str: "SP", reg: "sp" },
      { role_str: "RA", reg: "ra" },
      { role_str: "R0", reg: "v0" },
      ...[0, 1, 2, 3].map((i) => ({ role_str: `A${i}`, reg: `a${i}` })),
    ],
    reg_info: names.map((name, i) => ({
      name,
      size: bits,
      offset: i * bits,
      type_str: "gpr",
    })),
  };
  const signature = {
    ret: "int",
    reflowExactSignature: true,
    args: takesArguments ? [{ name: "input", type: "long", cc: "a0" }] : [],
  };
  const r2: any = {
    getRegisterProfile: () => profile,
    analyzeAll: () => {},
    getFunctions: () => [{
      addr: 0x1000,
      name: "mips_delay",
      size: 0x300,
      callconv: "native",
    }],
    getFunctionSignature: () => signature,
    getFunctionCFG: () => ({ blocks: structuredClone(blocks) }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getCallConventionRegs: () => ({
      args: ["a0", "a1", "a2", "a3"],
      ret: "v0",
    }),
    getFunctionType: (name: string) =>
      name === "callee"
        ? {
          name,
          ret: "int",
          args: [0, 1, 2, 3].map((i) => ({ name: `p${i}`, type: "long" })),
        }
        : undefined,
    getNameAt: (addr: number) => addr === 0x2000 ? "callee" : undefined,
  };
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  return { fn, r2, arch: ArchModel.fromRegisterProfile(profile) };
}
function instructions(
  fn: ReturnType<typeof environment>["fn"],
): IRInstruction[] {
  return [...fn.basicBlocks.values()].flatMap((block) => block.instructions);
}
const parser = new EsilParser();
{
  const { fn } = environment([{
    addr: 0x1000,
    size: 8,
    succs: [],
    ops: [
      op(0x1000, "call", "jal 0x2000", guard(0x1000) + "8192,SETJT,1,SETD", {
        jump: 0x2000,
        delay: 1,
      }),
      op(0x1004, "add", "addiu a0, zero, -1", "1,zero,-,a0,="),
    ],
  }], 32);
  assert(
    "delay-slot immediate folds through the hardwired zero register",
    instructions(fn).some((inst) =>
      instructionExprs(inst).some((effect) =>
        effect instanceof AssignExpression &&
        effect.src instanceof ConstantExpression &&
        effect.src.constant.value === -1
      )
    ),
  );
}
for (
  const esil of [
    "1,SETD",
    "42,SETJT",
    "1,2,TRAP",
    "$ds,!,!",
    "SETJT,rax,=",
    "SETD,rax,=",
  ]
) {
  const lift = parser.liftAll(esil);
  assert(
    `VM control is opaque, never register-valued: ${esil}`,
    !lift.complete && lift.effects.length === 1 &&
      lift.effects[0] instanceof UnknownEffectExpression &&
      !lift.unliftedTokens.includes("<parse-error>"),
  );
}
for (const bits of [32, 64]) {
  const { fn, r2, arch } = environment(
    [
      {
        addr: 0x1000,
        size: 8,
        jump: 0x1100,
        fail: 0x1008,
        succs: [0x1100, 0x1008],
        ops: [
          op(
            0x1000,
            "cjmp",
            "beqz a0, 0x1100",
            guard(0x1000) + "a0,!,?{,4352,SETJT,1,SETD,}",
            { jump: 0x1100, fail: 0x1008 },
          ),
          op(0x1004, "mov", "move a0, a1", "a1,a0,="),
        ],
      },
      ...[0x1100, 0x1008].map((addr) => ({
        addr,
        size: 12,
        succs: [],
        ops: [
          op(
            addr,
            "mov",
            `li v0, ${addr === 0x1100 ? 11 : 22}`,
            `${addr === 0x1100 ? 11 : 22},v0,=`,
          ),
          op(addr + 4, "ret", "jr ra", guard(addr + 4) + "ra,SETJT,1,SETD"),
          op(addr + 8, "nop", "nop", ","),
        ],
      })),
    ],
    bits,
    true,
  );
  const entry = fn.basicBlocks.get(0x1000)!;
  const capture = entry.instructions[0];
  const branch = entry.instructions.at(-1)!;
  assert(
    `${bits}-bit branch samples predicate before slot overwrite`,
    capture.expr instanceof AssignExpression &&
      capture.expr.dst instanceof RegisterExpression &&
      capture.expr.dst.register.name === branch.branchPredicate?.name &&
      entry.instructions[1].addr === 0x1004 && branch.addr === 0x1000,
  );
  assert(
    `${bits}-bit predicate is an actual IR read and control operand`,
    branch.expr instanceof ConditionalEffectExpression &&
      branch.expr.condition instanceof RegisterExpression &&
      branch.expr.condition.register.name === branch.branchPredicate?.name &&
      branch.operands.includes(branch.branchPredicate!),
  );
  new ConstPropPass(arch).apply(fn);
  new DeadCodeElimPass(arch).apply(fn);
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const ast = new Structurer(r2).structure(fn, snapshots);
  const code = new CCodeGenerator(false).generateFunction(ast);
  const predicate = branch.branchPredicate!.name;
  let declaration = false;
  walkAst(ast, (node) => {
    if (node instanceof VariableDeclNode && node.name === predicate) {
      declaration = true;
    }
  });
  assert(
    `${bits}-bit full pipeline declares frozen predicate and retains capture before slot`,
    declaration && code.includes(predicate) &&
      code.indexOf(`${predicate} =`) < code.indexOf("if (") &&
      code.includes("!input"),
  );
  assert(
    `${bits}-bit DCE preserves both implicit return values`,
    code.includes("return 11;") && code.includes("return 22;"),
  );
  assert(
    `${bits}-bit full pipeline has no VM-control or unknown-effect artifacts`,
    !/SETJT|SETD|TRAP|unknown_effect/.test(code),
  );
}
{
  const { fn, r2, arch } = environment([{
    addr: 0x1000,
    size: 32,
    succs: [],
    ops: [
      op(0x1000, "mov", "li a0, 1", "1,a0,="),
      op(0x1004, "mov", "li a1, 2", "2,a1,="),
      op(0x1008, "mov", "li a2, 3", "3,a2,="),
      op(
        0x100c,
        "call",
        "jal 0x2000",
        guard(0x100c) + "pc,4,+,ra,=,8192,SETJT,1,SETD",
        { jump: 0x2000, fail: 0x1014 },
      ),
      op(0x1010, "mov", "li a3, 4", "4,a3,="),
      op(0x1014, "ret", "jr ra", guard(0x1014) + "ra,SETJT,1,SETD"),
      op(0x1018, "add", "addiu sp, sp, 16", "16,sp,+,sp,="),
    ],
  }]);
  const all = instructions(fn);
  const call = all.findIndex((i) => i.opcode === IROpcode.Call);
  const ret = all.findIndex((i) => i.opcode === IROpcode.Ret);
  assert(
    "call executes argument-producing slot before invocation",
    all[call - 1].addr === 0x1010,
  );
  assert(
    "return executes stack-restoring slot before transfer",
    all[ret - 1].addr === 0x1018,
  );
  const link = all.slice(0, call).flatMap(instructionExprs).find((e) =>
    e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
    e.dst.register.name === "ra"
  );
  assert(
    "call captures architectural PC+8 link before slot",
    link instanceof AssignExpression &&
      link.src instanceof ConstantExpression &&
      link.src.constant.value === 0x1014,
  );
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const ast = new Structurer(r2).structure(fn, snapshots);
  let args: string[] = [];
  walkAst(ast, (node) => {
    if (node instanceof CallExpr && node.func === "callee") {
      args = node.args.map(String);
    }
  });
  assert(
    "public pipeline recovers all four arguments including delay slot",
    args.join(",") === "1,2,3,4",
  );
}
for (
  const bad of [
    "missing",
    "incoming",
    "control slot",
    "unknown slot",
    "unmodeled native slot",
    "guard address",
    "trap body",
    "likely",
    "delay count",
    "cross-block delay slot",
    "wrong fallthrough",
  ]
) {
  let esil = guard(bad === "guard address" ? 0x1010 : 0x1000) +
    "a0,!,?{,4352,SETJT,1,SETD,}";
  if (bad === "trap body") esil = guard(0x1000) + "1,2,TRAP,4352,SETJT,1,SETD";
  if (bad === "likely") esil += ",}{,pc,4,+,pc,:=,}";
  const blocks: BasicBlockInfo[] = [{
    addr: 0x1000,
    size: 8,
    succs: [0x1100],
    ops: [
      op(0x1000, "cjmp", "beqz a0, 0x1100", esil, {
        jump: 0x1100,
        delay: bad === "delay count" ? 2 : 1,
        ...(bad === "wrong fallthrough" ? { fail: 0x3000 } : {}),
      }),
      ...(bad === "missing" ? [] : [
        op(
          0x1004,
          bad === "control slot"
            ? "jmp"
            : bad === "unmodeled native slot"
            ? "unk"
            : "mov",
          bad === "control slot"
            ? "j 0x1100"
            : bad === "unmodeled native slot"
            ? "sq a0, 0(sp)"
            : "move a0, a1",
          bad === "unknown slot"
            ? "[*]"
            : bad === "unmodeled native slot"
            ? ""
            : "a1,a0,=",
        ),
      ]),
    ],
  }];
  if (bad === "cross-block delay slot") {
    blocks.unshift({
      addr: 0xffc,
      size: 4,
      succs: [0x2000],
      ops: [
        op(0xffc, "jmp", "b 0x2000", guard(0xffc) + "8192,SETJT,1,SETD", {
          jump: 0x2000,
          delay: 1,
        }),
      ],
    });
  }
  if (bad === "incoming") blocks.push({ addr: 0x1004, ops: [], succs: [] });
  const { fn } = environment(blocks);
  assert(
    `MIPS ${bad} stays visibly opaque`,
    instructions(fn).some((i) =>
      i.addr === 0x1000 && i.unlifted?.length &&
      instructionExprs(i).some((e) => e instanceof UnknownEffectExpression)
    ),
  );
}

{
  const { fn, r2, arch } = environment(
    [
      {
        addr: 0x1000,
        succs: [0x1020],
        jump: 0x1020,
        ops: [
          op(0x1000, "store", "sw a1, 0(a2)", "a1,a2,=[4]"),
          op(0x1004, "jmp", "b 0x1020", guard(0x1004) + "4128,SETJT,1,SETD", {
            jump: 0x1020,
          }),
          op(0x1008, "nop", "nop", ","),
        ],
      },
      {
        addr: 0x1020,
        succs: [0x1100, 0x1028],
        jump: 0x1100,
        fail: 0x1028,
        ops: [
          op(
            0x1020,
            "cjmp",
            "bnez a0, 0x1100",
            guard(0x1020) + "a0,?{,4352,SETJT,1,SETD,}",
            { jump: 0x1100, fail: 0x1028 },
          ),
          op(0x1024, "nop", "nop", ","),
        ],
      },
      ...[0x1028, 0x1100].map((addr) => ({
        addr,
        succs: [],
        ops: [
          op(addr, "mov", "li v0, 11", "11,v0,="),
          op(addr + 4, "ret", "jr ra", guard(addr + 4) + "ra,SETJT,1,SETD"),
          op(addr + 8, "nop", "nop", ","),
        ],
      })),
    ],
    64,
    true,
  );
  const ast = new Structurer(r2).structure(
    fn,
    new ReachingDefsPass(arch).analyze(fn),
  );
  const code = new CCodeGenerator(false).generateFunction(ast);
  assert(
    "hoisted predicate declaration cannot move its block label before entry effects",
    code.indexOf("label_1020:") < 0 ||
      code.indexOf("label_1020:") > code.indexOf("*(a2)"),
  );
}
