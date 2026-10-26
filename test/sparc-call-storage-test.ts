import { walkAst } from "../src/ast/AstTraversal.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { CallSiteAnalyzer } from "../src/analysis/CallSiteAnalyzer.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { ControlFlowSynthesizer } from "../src/structurer/ControlFlowSynthesizer.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");

function assert(name: string, condition: boolean): void {
  if (!condition) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const reg = (value: string) => ({ type: "reg", value });
const imm = (value: number) => ({ type: "imm", value });
function op(
  addr: number,
  bytes: string,
  opcode: string,
  type: string,
  operands: any[],
  jump?: number,
): InstructionInfo {
  return { addr, size: 4, bytes, opcode, type, opex: { operands }, jump };
}
const nop = (addr: number) => op(addr, "01000000", "nop", "nop", []);
const ret = (addr: number) => op(addr, "81c3e008", "retl", "ret", []);
function build(blocks: BasicBlockInfo[]) {
  const names = [
    "psr",
    "pc",
    "npc",
    ...Array.from(
      { length: 32 },
      (_, i) =>
        i === 14
          ? "sp"
          : i === 30
          ? "fp"
          : `${["g", "o", "l", "i"][i >> 3]}${i & 7}`,
    ),
  ];
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: [
        { role_str: "PC", reg: "pc" },
        { role_str: "SP", reg: "sp" },
        { role_str: "R0", reg: "i7" },
        ...Array.from(
          { length: 6 },
          (_, i) => ({ role_str: `A${i}`, reg: `i${i}` }),
        ),
      ],
      reg_info: names.map((name, i) => ({
        name,
        size: 32,
        offset: i * 32,
        type_str: "gpr",
      })),
    }),
    analyzeAll: () => {},
    getFunctions:
      () => [{ addr: 0x1000, name: "sample", size: 0x20, callconv: "sparc" }],
    getFunctionSignature: (addr: number) =>
      addr === 0x1000 ? { ret: "int", args: [] } : undefined,
    getCallConventionRegs: () => ({
      ret: "o0",
      args: ["i0", "i1", "i2", "i3", "i4", "i5"],
    }),
    getFunctionCFG: () => ({ blocks }),
    getFunctionVars: () => [],
    getVars: () => ({ reg: [], sp: [], bp: [] }),
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getFunctionType: () => undefined,
    getNameAt: (addr: number) => addr === 0x2000 ? "callee" : undefined,
  };
  return { fn: new IRBuilder(r2).buildIRForFunctionAt(0x1000)!, r2 };
}

for (const snapshots of [false, true]) {
  const { fn, r2 } = build([{
    addr: 0x1000,
    succs: [],
    ops: [
      op(0x1000, "b0102063", "mov 99, i0", "mov", [imm(99), reg("i0")]),
      op(0x1004, "90102005", "mov 5, o0", "mov", [imm(5), reg("o0")]),
      op(0x1008, "400003fe", "call 0x2000", "call", [imm(0x2000)], 0x2000),
      op(0x100c, "90022007", "add o0, 7, o0", "add", [
        reg("o0"),
        imm(7),
        reg("o0"),
      ]),
      op(0x1010, "82100008", "mov o0, g1", "mov", [reg("o0"), reg("g1")]),
      ret(0x1014),
      nop(0x1018),
    ],
  }]);
  const recovery = new CallArgRecovery(r2), arch = recovery.archModel();
  const currentInsts = [...fn.basicBlocks.values()].flatMap((block) =>
    block.instructions
  );
  const localVarMap = new StackSlotNameMap();
  const values = new ReachingDefsPass(arch).analyze(fn);
  const analyzer = new CallSiteAnalyzer({
    r2,
    currentInsts,
    localVarMap,
    callArgRecovery: recovery,
    argSnapshots: snapshots ? values : undefined,
    exprMapper: new ExprMapper({
      r2,
      arch,
      currentInsts,
      localVarMap,
      getArgRegisters: () => recovery.getArgRegisters(),
    }),
    cfSynthesizer: new ControlFlowSynthesizer(arch),
  });
  const fact = analyzer.analyze().get(0x1008)!;
  assert(
    `per-call outgoing storage recovers only the post-slot argument (snapshots=${snapshots})`,
    fact.args.length === 1 && fact.args[0] instanceof ConstExpr &&
      fact.args[0].value === 12,
  );
  assert(
    `per-call result storage is independent of profile R0 (snapshots=${snapshots})`,
    fact.returnStorage === "o0" && fact.returnValue?.returnStorage === "o0",
  );
  assert(
    `native calls kill the pre-call o0 argument value (snapshots=${snapshots})`,
    values.get(0x1010)?.regs.get("o0") === null,
  );
  new ConstPropPass(arch).apply(fn);
  const use = fn.entryBlock.instructions.find((inst) => inst.addr === 0x1010)!;
  assert(
    `constant propagation does not forward 12 through the call (snapshots=${snapshots})`,
    use.expr?.toString().includes("o0") === true,
  );
}

// Full public pipeline: the branch snapshots o0 before the slot sets it to1.
// The false arm replaces it with2; both paths then return the ABI result.
{
  const { fn, r2 } = build([
    {
      addr: 0x1000,
      succs: [0x1010, 0x100c],
      jump: 0x1010,
      fail: 0x100c,
      ops: [
        op(0x1000, "80a22000", "cmp o0, 0", "cmp", [reg("o0"), imm(0)]),
        {
          ...op(0x1004, "02800003", "be 0x1010", "cjmp", [imm(0x1010)], 0x1010),
          fail: 0x100c,
        },
        op(0x1008, "90102001", "mov 1, o0", "mov", [imm(1), reg("o0")]),
      ],
    },
    {
      addr: 0x100c,
      succs: [0x1010],
      ops: [op(0x100c, "90102002", "mov 2, o0", "mov", [imm(2), reg("o0")])],
    },
    { addr: 0x1010, succs: [], ops: [ret(0x1010), nop(0x1014)] },
  ]);
  const arch = new CallArgRecovery(r2).archModel();
  const values = new ReachingDefsPass(arch).analyze(fn);
  new ConstPropPass(arch).apply(fn);
  const ast = new Structurer(r2).structure(fn, values);
  for (const input of [0, 8]) {
    const state: Record<string, number> = { o0: input };
    const evaluate = (node: ExprNode): number => {
      if (node instanceof ConstExpr) return Number(node.value);
      if (node instanceof VarRefExpr) return state[node.name];
      if (node instanceof BinaryExpr) {
        const left = evaluate(node.left), right = evaluate(node.right);
        if (node.op === "&") return (left & right) >>> 0;
        if (node.op === "==") return +(left === right);
        if (node.op === "!=") return +(left !== right);
      }
      throw Error(`unexpected expression ${node}`);
    };
    const execute = (list: AstNode[]): number | undefined => {
      for (const node of list) {
        if (node instanceof ReturnNode) return evaluate(node.expr!);
        if (node instanceof VariableDeclNode && node.initializer) {
          state[node.name] = evaluate(node.initializer);
        } else if (
          node instanceof AssignmentNode && node.target instanceof VarRefExpr
        ) state[node.target.name] = evaluate(node.value);
        else if (node instanceof IfNode) {
          const returned = execute(
            evaluate(node.condition)
              ? node.thenBlock.statements
              : node.elseBlock?.statements ?? [],
          );
          if (returned !== undefined) return returned;
        } else if (node instanceof BlockNode) {
          const returned = execute(node.statements);
          if (returned !== undefined) return returned;
        }
      }
      return undefined;
    };
    assert(
      `full structuring retains the ordinary branch-slot value (input=${input})`,
      execute(ast.body.statements) === (input === 0 ? 1 : 2),
    );
  }
}

for (const enabled of [false, true]) {
  const previous = GlobalConfig.getBoolean("lift.callables");
  GlobalConfig.set("lift.callables", enabled);
  try {
    const { fn, r2 } = build([{
      addr: 0x1000,
      succs: [],
      ops: [
        op(0x1000, "90102005", "mov 5, o0", "mov", [imm(5), reg("o0")]),
        op(0x1004, "9fc06000", "call [g1+0]", "call", [{
          type: "mem",
          base: "g1",
          disp: 0,
        }]),
        op(0x1008, "82102000", "mov 0, g1", "mov", [imm(0), reg("g1")]),
        ret(0x100c),
        nop(0x1010),
      ],
    }]);
    const arch = new CallArgRecovery(r2).archModel();
    const sampled = fn.locals.find((local) =>
      local.name === "__delay_target_1004"
    )!;
    const ast = new Structurer(r2).structure(
      fn,
      new ReachingDefsPass(arch).analyze(fn),
    );
    let call: CallExpr | undefined;
    walkAst(ast, (node) => {
      if (node instanceof CallExpr && node.callKind !== "system-effect") {
        call = node;
      }
    });
    const code = new CCodeGenerator(false).generateFunction(ast);
    assert(
      `indirect SPARC call uses its sampled expression callee (lift.callables=${enabled})`,
      call?.callee instanceof VarRefExpr && call.callee.name === sampled.name,
    );
    assert(
      `sampled callee stays live instead of becoming a fictitious native symbol (lift.callables=${enabled})`,
      code.includes(`${sampled.name} =`) &&
        code.includes(`${sampled.name}(5)`) && !code.includes("_g1_0_"),
    );
  } finally {
    GlobalConfig.set("lift.callables", previous ?? true);
  }
}
