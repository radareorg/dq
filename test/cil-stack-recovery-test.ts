// Evaluation-stack recovery facts used by the C# structurer.

import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
import { CilStackRecovery } from "../src/analysis/CilStackRecovery.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import {
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  MemberAccessExpr,
  NullishExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function recover(
  ops: Array<{ disasm: string; type: string; size?: number }>,
  name = "managed",
) {
  const parser = new DisassemblyParser();
  const fn = new IRFunction(name, 0x1000);
  const block = fn.createBlock(0x1000);
  let addr = 0x1000;
  for (const op of ops) {
    const inst = parser.parseOp({
      addr,
      size: op.size ?? 1,
      type: op.type,
      disasm: op.disasm,
    });
    block.addInstruction(inst);
    addr = inst.endAddr;
  }
  new CilStackRecovery().apply(fn);
  return block.instructions;
}

{
  const insts = recover([
    { disasm: "ldarg.0", type: "load" },
    { disasm: "ldarg.1", type: "load" },
    { disasm: "stfld Example.Widget.name:string", type: "store", size: 5 },
    { disasm: "ret", type: "ret" },
  ]);
  const store = insts[2].sourceStatement as AssignmentNode;
  assert(
    "field stores pop value and receiver in CIL order",
    store?.target instanceof MemberAccessExpr &&
      (store.target.object as VarRefExpr).name === "a0" &&
      store.target.member === "name" &&
      (store.value as VarRefExpr).name === "a1",
  );
  assert(
    "void CIL returns suppress machine-register fallback",
    insts[3].sourceReturn === null,
  );
}

{
  const insts = recover([
    { disasm: 'ldstr "complete managed string"', type: "load", size: 5 },
    {
      disasm: "call System.Console.WriteLine(string:value):void",
      type: "call",
      size: 5,
    },
    { disasm: "ret", type: "ret" },
  ]);
  const args = insts[1].sourceCall?.args;
  assert(
    "ldstr supplies the complete decoded call argument",
    args?.[0] instanceof ConstExpr &&
      args[0].value === "complete managed string",
  );
}

{
  const insts = recover([
    { disasm: "ldc.i4.8", type: "load" },
    { disasm: "newarr Byte", type: "load", size: 5 },
    { disasm: "dup", type: "load" },
    {
      disasm: "ldtoken <PrivateImplementationDetails>.data:long",
      type: "load",
      size: 5,
    },
    {
      disasm:
        "call System.Runtime.CompilerServices.RuntimeHelpers.InitializeArray(System.Array:array,System.RuntimeFieldHandle:field):void",
      type: "call",
      size: 5,
    },
    { disasm: "pop", type: "store" },
    { disasm: "ret", type: "ret" },
  ]);
  const materialized = insts[2].sourceStatement as AssignmentNode;
  const callArgs = insts[4].sourceCall?.args;
  assert(
    "dup materializes one nontrivial managed value",
    materialized?.value instanceof CallExpr &&
      materialized.value.allocationType === "byte[]" &&
      materialized.target instanceof VarRefExpr,
  );
  assert(
    "ldtoken preserves InitializeArray stack arity",
    callArgs?.length === 2 && callArgs[1] instanceof CallExpr &&
      callArgs[1].func === "__token:RuntimeFieldHandle" &&
      callArgs[1].metadataToken === "<PrivateImplementationDetails>.data:long",
  );
}

{
  const [load, ret] = recover([
    { disasm: "ldnull", type: "load" },
    { disasm: "ret", type: "ret" },
  ]);
  assert(
    "a consumed null literal is distinct from a void return",
    load.sourceStatement === null && ret.sourceReturn instanceof NullishExpr &&
      ret.sourceReturn.literalKind === "null",
  );
  const [, dispatch] = recover([
    { disasm: "ldc.i4.2", type: "load" },
    { disasm: "switch", type: "jmp" },
  ]);
  assert(
    "switch retains its stack selector",
    dispatch.sourceSwitch instanceof ConstExpr &&
      dispatch.sourceSwitch.value === 2,
  );
  const [, raise] = recover([
    { disasm: "ldarg.0", type: "load" },
    { disasm: "throw", type: "trap" },
  ]);
  assert(
    "throw retains the exception value",
    raise.sourceThrow instanceof VarRefExpr && raise.sourceThrow.name === "a0",
  );
}

{
  const insts = recover([
    { disasm: "ldc.i4.1", type: "load" },
    { disasm: "dup", type: "load" },
    { disasm: "stloc.0", type: "store" },
    { disasm: "stloc.1", type: "store" },
    { disasm: "ldloc.0", type: "load" },
    { disasm: "brtrue.s 0x1020", type: "cjmp", size: 2 },
  ]);
  assert(
    "two stores of a duplicated value keep distinct producer addresses",
    insts[5].expandedCondition?.producer === insts[2].addr &&
      insts[5].expandedCondition.predicate === insts[5].sourceCondition,
  );
}

{
  const insts = recover([
    { disasm: "ldc.i4.0", type: "load" },
    { disasm: "stloc.1", type: "store" },
    { disasm: "ldloca.s 1", type: "load" },
    {
      disasm: "call Example.Update(bool&:changed):void",
      type: "call",
      size: 5,
    },
    { disasm: "ldloc.1", type: "load" },
    { disasm: "brfalse.s 0x1020", type: "cjmp", size: 2 },
  ]);
  const condition = insts[5].sourceCondition as BinaryExpr;
  assert(
    "by-ref calls invalidate expanded CIL local values",
    condition?.left instanceof VarRefExpr && condition.left.name === "l1" &&
      insts[5].expandedCondition === undefined,
  );
}

{
  const insts = recover([
    { disasm: "ldarg.0", type: "load" },
    { disasm: "ldc.i4.1", type: "load" },
    { disasm: "stind.i1", type: "store" },
  ]);
  assert(
    "indirect CIL stores retain their observable-effect marker",
    insts[2].sourceStatement instanceof AssignmentNode &&
      insts[2].sourceStatement.indirectStore === true,
  );
}

// Both handles print as __token:RuntimeFieldHandle(). The path determines
// the field unless the two operands really do name the same field.
function joinedValue(left: string, right: string, reverse: boolean) {
  const fn = new IRFunction("handles", 0x1000);
  const parser = new DisassemblyParser();
  const entry = fn.createBlock(0x1000);
  const arms = [fn.createBlock(0x1010), fn.createBlock(0x1020)];
  const join = fn.createBlock(0x1030);
  entry.addInstruction(
    parser.parseOp({
      addr: entry.addr,
      size: 1,
      type: "load",
      disasm: "ldarg.0",
    }),
  );
  entry.addInstruction(
    parser.parseOp({
      addr: entry.addr + 1,
      size: 2,
      type: "cjmp",
      disasm: "brtrue.s 0x1020",
    }),
  );
  for (const i of reverse ? [1, 0] : [0, 1]) {
    const arm = arms[i];
    arm.addInstruction(
      parser.parseOp({
        addr: arm.addr,
        size: 5,
        type: "load",
        disasm: [left, right][i],
      }),
    );
    entry.successors.add(arm);
    arm.predecessors.add(entry);
    arm.successors.add(join);
    join.predecessors.add(arm);
  }
  join.addInstruction(
    parser.parseOp({ addr: join.addr, size: 1, type: "ret", disasm: "ret" }),
  );
  new CilStackRecovery().apply(fn);
  return join.instructions[0].sourceReturn;
}
for (const reverse of [false, true]) {
  const mixed = joinedValue(
    "ldtoken X.left:long",
    "ldtoken X.right:long",
    reverse,
  );
  const same = joinedValue(
    "ldtoken X.left:long",
    "ldtoken X.left:long",
    reverse,
  );
  assert(
    "different field tokens stay unresolved in either predecessor order",
    mixed instanceof VarRefExpr && mixed.name === "stack0",
  );
  assert(
    "a common field token survives the join",
    same instanceof CallExpr && same.metadataToken === "X.left:long",
  );
}

for (const operand of ['""', "0x1234", '"unterminated']) {
  const result = recover([
    { disasm: "ldstr " + operand, type: "load", size: 5 },
    { disasm: "ret", type: "ret" },
  ])[1].sourceReturn;
  assert(
    "CIL ldstr retains only decoded literals: " + operand,
    operand === '""'
      ? result instanceof ConstExpr && result.value === ""
      : result instanceof CallExpr && result.callKind === "unknown-value" &&
        result.addrRange[0] === 0x1000 && result.typeInfo?.name === "string",
  );
}

{
  const args = [
    { disasm: "ldc.i4.0", type: "push" },
    { disasm: "call 0x06000001", type: "call" },
    { disasm: "ret", type: "ret" },
  ];
  const value = recover(args, "Example.Demo.run():int")[2].sourceReturn;
  assert(
    "unknown call effects cannot turn an argument into a return value",
    value instanceof CallExpr && value.callKind === "unknown-value" &&
      value.typeInfo?.name === "int" && value.addrRange[0] === 0x1002,
  );
  assert(
    "empty stack at a void return is valid",
    recover(args, "Example.Demo.run():void")[2].sourceReturn === null,
  );
  const known =
    recover([args[0], args[2]], "Example.Demo.run():int")[1].sourceReturn;
  assert(
    "a real zero return survives",
    known instanceof ConstExpr && known.value === 0,
  );
}

{
  const result = recover([
    { disasm: "ldc.i4.1", type: "push" },
    { disasm: "sub", type: "sub" },
    { disasm: "ret", type: "ret" },
  ])[2].sourceReturn;
  assert(
    "underflow retains the location of the consuming instruction",
    result instanceof BinaryExpr && result.left instanceof CallExpr &&
      result.left.callKind === "unknown-value" &&
      result.left.addrRange[0] === 0x1001,
  );
}

for (
  const [disasm, expected] of [
    ["ldc.i4.s -128", "-128"],
    ["ldc.i4 0xffffffff", "-1"],
    ["ldc.i8 0xffffffffffffffff", "-1L"],
    ["ldc.i8 0x0020000000000001", "9007199254740993L"],
    ["ldc.i8 0x0000000000000000", "0L"],
    ["ldc.i4 0x100000000", undefined],
    ["ldc.i8", undefined],
  ] as const
) {
  const expr = recover([
    { disasm, type: "push" },
    { disasm: "ret", type: "ret" },
  ])[1].sourceReturn;
  assert(
    "preserve signed CIL integer " + disasm,
    expected === undefined
      ? expr instanceof CallExpr && expr.callKind === "unknown-value"
      : expr instanceof ConstExpr &&
        new CSharpCodeGenerator().generateExpression(expr) === expected,
  );
}

console.log("cil-stack-recovery: all assertions passed");
