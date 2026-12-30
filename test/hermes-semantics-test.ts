// OPEX-backed Hermes semantics must preserve distinctions that ESIL cannot:
// frame parameters, strict comparisons, call receivers, and packed strings.

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  NullishExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import type { DecodedOperand } from "../src/r2/RadareInterface.ts";
import { IRInstruction, IROpcode } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  mapHermesInstruction,
  recoverHermesForIn,
} from "../src/semantics/Hermes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function instruction(
  mnemonic: string,
  operands: DecodedOperand[],
): IRInstruction {
  const inst = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Invalid,
    [],
    undefined,
    undefined,
    mnemonic,
  );
  inst.opex = { operands };
  return inst;
}

function addressedInstruction(
  addr: number,
  endAddr: number,
  mnemonic: string,
  operands: DecodedOperand[],
): IRInstruction {
  const inst = instruction(mnemonic, operands);
  inst.addr = addr;
  inst.endAddr = endAddr;
  return inst;
}

const strings = new Map<string, string>([
  ["8192:0", ""],
  ["8192:3", "__r"],
  ["12288:3", "foo"],
  ["12292:1", "g"],
]);
const requestedLengths: number[] = [];
const context = {
  parameterNames: ["module"],
  r2: {
    getStringAt: (address: number, byteLength?: number) => {
      requestedLengths.push(byteLength ?? -1);
      const value = strings.get(`${address}:${byteLength}`);
      return value === undefined ? null : { string: value };
    },
    getNameAt: (address: number) =>
      address === 0x4000 ? "sym.worker_0x4000" : null,
  },
};

{
  const save = addressedInstruction(0x1000, 0x1002, "save_generator", [
    { type: "imm", value: 4 },
  ]);
  const ret = addressedInstruction(0x1002, 0x1004, "ret", [
    { type: "reg", value: "r1" },
  ]);
  const generatorContext = { ...context, instructions: [save, ret] };
  const yielded = mapHermesInstruction(save, generatorContext) as ExprStmtNode;
  assert(
    "SaveGenerator lifts its suspension return to yield",
    yielded.expr instanceof CallExpr && yielded.expr.func === "__yield" &&
      yielded.expr.args[0].toString() === "r1" &&
      mapHermesInstruction(ret, generatorContext) === null,
  );

  const awaited = mapHermesInstruction(save, {
    ...generatorContext,
    isAsyncFunction: true,
  }) as ExprStmtNode;
  assert(
    "SaveGenerator lifts async suspension to await",
    awaited.expr instanceof CallExpr && awaited.expr.func === "__await" &&
      awaited.expr.args[0].toString() === "r1",
  );
}

{
  const resume = addressedInstruction(0x1100, 0x1103, "resume_generator", [
    { type: "reg", value: "r0" },
    { type: "reg", value: "r1" },
  ]);
  const dispatch = addressedInstruction(0x1103, 0x1106, "jmp_true", [
    { type: "imm", value: 10 },
    { type: "reg", value: "r1" },
  ]);
  dispatch.jump = 0x1110;
  const completion = addressedInstruction(
    0x1110,
    0x1111,
    "complete_generator",
    [],
  );
  const completionReturn = addressedInstruction(0x1111, 0x1113, "ret", [
    { type: "reg", value: "r0" },
  ]);
  const generatorContext = {
    ...context,
    instructions: [resume, dispatch, completion, completionReturn],
  };
  assert(
    "generator resume protocol is omitted from source semantics",
    mapHermesInstruction(resume, generatorContext) === null &&
      mapHermesInstruction(dispatch, generatorContext) === null &&
      mapHermesInstruction(
          instruction("start_generator", []),
          generatorContext,
        ) === null &&
      mapHermesInstruction(
          instruction("complete_generator", []),
          generatorContext,
        ) === null,
  );
  assert(
    "generator completion dispatch return is omitted",
    mapHermesInstruction(completionReturn, generatorContext) === null,
  );
}

{
  const empty = mapHermesInstruction(
    instruction("load_const_string", [
      { type: "reg", value: "r0" },
      {
        type: "imm",
        value: 42,
        kind: "string_id",
        address: 0x2000,
        byte_length: 0,
      },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "operand byte_length resolves an empty packed string",
    empty.value instanceof ConstExpr && empty.value.value === "" &&
      requestedLengths.at(-1) === 0,
  );
}

{
  const put = mapHermesInstruction(
    instruction("put_by_id", [
      { type: "reg", value: "r8" },
      { type: "reg", value: "r4" },
      { type: "imm", value: 1 },
      {
        type: "imm",
        value: 3048,
        kind: "string_id",
        address: 0x2000,
        byte_length: 3,
      },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "property IDs become exact member assignments",
    put.target instanceof MemberAccessExpr &&
      put.target.object.toString() === "r8" &&
      put.target.member === "__r" &&
      put.value.toString() === "r4",
  );
}

{
  const param = mapHermesInstruction(
    instruction("load_param", [
      { type: "reg", value: "r1" },
      { type: "imm", value: 1 },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "LoadParam uses source frame names rather than invented registers",
    param.value instanceof VarRefExpr && param.value.name === "module",
  );
}

{
  const strict = mapHermesInstruction(
    instruction("strict_eq", [
      { type: "reg", value: "r0" },
      { type: "reg", value: "r1" },
      { type: "reg", value: "r2" },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "strict equality survives lifting",
    strict.value instanceof BinaryExpr &&
      strict.value.op === BinaryOperator.StrictEq,
  );
}

{
  const shift = mapHermesInstruction(
    instruction("urshift", [
      { type: "reg", value: "r0" },
      { type: "reg", value: "r1" },
      { type: "reg", value: "r2" },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "compact shift mnemonics map to JavaScript unsigned shift",
    shift.value instanceof BinaryExpr && shift.value.op === BinaryOperator.UShr,
  );
}

{
  const call = mapHermesInstruction(
    instruction("call3", [
      { type: "reg", value: "r9" },
      { type: "reg", value: "r10" },
      { type: "reg", value: "r9" },
      { type: "reg", value: "r11" },
      { type: "reg", value: "r0" },
    ]),
    context,
  ) as AssignmentNode;
  const invocation = call.value as CallExpr;
  assert(
    "fixed calls retain callee, receiver, and arguments",
    invocation.callee?.toString() === "r10" &&
      invocation.receiver?.toString() === "r9" &&
      invocation.args.map((arg) => arg.toString()).join(",") === "r11,r0",
  );
}

{
  const store = mapHermesInstruction(
    instruction("store_n_pto_environment_l", [
      { type: "reg", value: "r2" },
      { type: "imm", value: 4 },
      { type: "reg", value: "r5" },
    ]),
    context,
  ) as AssignmentNode;
  assert(
    "NP environment spelling variants retain the store",
    store.target instanceof ArrayAccessExpr && store.value.toString() === "r5",
  );
}

{
  const branch = instruction("jstrict_equal_long", [
    { type: "imm", value: 20 },
    { type: "reg", value: "r1" },
    { type: "reg", value: "r2" },
  ]);
  branch.jump = 0x1100;
  const mapped = mapHermesInstruction(branch, context) as IfNode;
  assert(
    "strict conditional jumps retain their target and comparison",
    mapped.condition instanceof BinaryExpr &&
      mapped.condition.op === BinaryOperator.StrictEq &&
      mapped.thenBlock.statements[0] instanceof GotoNode &&
      mapped.thenBlock.statements[0].target === 0x1100,
  );
}

{
  const regexp = mapHermesInstruction(
    instruction("create_reg_exp", [
      { type: "reg", value: "r0" },
      {
        type: "imm",
        value: 1,
        kind: "string_id",
        address: 0x3000,
        byte_length: 3,
      },
      {
        type: "imm",
        value: 2,
        kind: "string_id",
        address: 0x3004,
        byte_length: 1,
      },
      { type: "imm", value: 99 },
    ]),
    context,
  ) as AssignmentNode;
  const invocation = regexp.value as CallExpr;
  assert(
    "RegExp resolves pattern and flags with their own lengths",
    invocation.func === "RegExp" &&
      invocation.args.map((arg) => (arg as ConstExpr).value).join(",") ===
        "foo,g",
  );
}

{
  const range: [number, number] = [0x2000, 0x2040];
  const setup = new ExprStmtNode(
    range,
    new CallExpr(range, "__getPropertyNames", [
      new VarRefExpr(range, "r10"),
      new VarRefExpr(range, "object"),
      new VarRefExpr(range, "r8"),
      new VarRefExpr(range, "r7"),
    ]),
  );
  const guard = new IfNode(
    range,
    new VarRefExpr(range, "empty"),
    new BlockNode(range, [new GotoNode(range, 0x2100)]),
  );
  const next = new ExprStmtNode(
    range,
    new CallExpr(range, "__getNextPropertyName", [
      new VarRefExpr(range, "key"),
      new VarRefExpr(range, "r10"),
      new VarRefExpr(range, "object"),
      new VarRefExpr(range, "r8"),
      new VarRefExpr(range, "r7"),
    ]),
  );
  const exhausted = new IfNode(
    range,
    new VarRefExpr(range, "done"),
    new BlockNode(range, [new BreakNode(range)]),
  );
  const loop = new LoopNode(
    range,
    LoopType.While,
    undefined,
    new ConstExpr(range, 1),
    undefined,
    new BlockNode(range, [
      new AssignmentNode(
        range,
        new VarRefExpr(range, "carried"),
        new VarRefExpr(range, "value"),
      ),
      next,
      exhausted,
      new AssignmentNode(
        range,
        new VarRefExpr(range, "value"),
        new VarRefExpr(range, "key"),
      ),
    ]),
  );
  const block = new BlockNode(range, [setup, guard, loop]);
  const setupArgs = (setup.expr as CallExpr).args;
  const nextArgs = (next.expr as CallExpr).args;
  setupArgs[1] = new CallExpr(range, "makeObject", []);
  nextArgs[2] = new CallExpr(range, "makeObject", []);
  recoverHermesForIn(block);
  assert(
    "equal-looking calls do not identify a shared property cursor",
    block.statements[0] === setup,
  );
  setupArgs[1] = new VarRefExpr(range, "object");
  nextArgs[2] = new VarRefExpr(range, "object");
  nextArgs[4] = new VarRefExpr(range, "other");
  recoverHermesForIn(block);
  assert(
    "the iterator state must agree beyond the cursor and object",
    block.statements[0] === setup,
  );
  nextArgs[4] = new VarRefExpr(range, "r7");
  const carried = loop.body.statements[0] as AssignmentNode;
  const target = carried.target;
  carried.target = new VarRefExpr(range, "r10");
  recoverHermesForIn(block);
  assert(
    "overwriting the cursor invalidates the iterator protocol",
    block.statements[0] === setup,
  );
  carried.target = target;
  recoverHermesForIn(block);
  const recovered = block.statements[0] as LoopNode;
  assert(
    "Hermes property-name protocol recovers a for-in loop",
    block.statements.length === 1 && recovered.kind === AstKind.Loop &&
      recovered.loopType === LoopType.ForIn &&
      recovered.iterationVariable?.toString() === "key" &&
      recovered.iterable?.toString() === "object",
  );
  assert(
    "for-in recovery removes iterator protocol scaffolding",
    recovered.body.statements.length === 2 &&
      recovered.body.statements.every((statement) =>
        statement.kind === AstKind.Assignment
      ),
  );
}

{
  const range: [number, number] = [0x2200, 0x2240];
  const cursor = new VarRefExpr(range, "cursor");
  const object = new VarRefExpr(range, "object");
  const setup = new ExprStmtNode(
    range,
    new CallExpr(range, "__getPropertyNames", [
      cursor,
      object,
      new VarRefExpr(range, "limit"),
      new VarRefExpr(range, "index"),
    ]),
  );
  const next = new ExprStmtNode(
    range,
    new CallExpr(range, "__getNextPropertyName", [
      new VarRefExpr(range, "key"),
      cursor,
      object,
      new VarRefExpr(range, "limit"),
      new VarRefExpr(range, "index"),
    ]),
  );
  const exhausted = new IfNode(
    range,
    new VarRefExpr(range, "done"),
    new BlockNode(range, [new BreakNode(range)]),
  );
  const loop = new LoopNode(
    range,
    LoopType.While,
    undefined,
    new ConstExpr(range, 1),
    undefined,
    new BlockNode(range, [next, exhausted]),
  );
  const available = new IfNode(
    range,
    new BinaryExpr(
      range,
      BinaryOperator.StrictNe,
      cursor,
      new NullishExpr(range, "undefined"),
    ),
    new BlockNode(range, [loop]),
  );
  const block = new BlockNode(range, [setup, available]);
  recoverHermesForIn(block);
  const recovered = block.statements[0] as LoopNode;
  assert(
    "Hermes for-in recovery accepts a pre-structured availability guard",
    block.statements.length === 1 && recovered.kind === AstKind.Loop &&
      recovered.loopType === LoopType.ForIn &&
      recovered.iterationVariable?.toString() === "key" &&
      recovered.iterable?.toString() === "object",
  );
}
