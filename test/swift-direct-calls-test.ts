import {
  bindSwiftTailOverloads,
  recoverSwiftDirectCalls,
} from "../src/semantics/SwiftDirectCalls.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import {
  BlockNode,
  CallExpr,
  ConstExpr,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";

const wrapper = swiftSymbolInfo("$s6Shapes5wholeySdSi_S2dtF")!;
const maker = "$s6Shapes9makeTupleySd_SdtSgSi_S2dtF";
const reader = "$s6Shapes7consumeyS2d_SdtSgF";
function fixture() {
  const fn = new IRFunction("whole", 0x1000);
  fn.args = ["x0", "d0", "d1"].map((ref, i) => ({
    name: "arg" + i,
    ref,
    type: TypeInfo.integer(64),
  }));
  const emit = (
    block: number,
    opcode: IROpcode,
    mnemonic: string,
    ...args: (IRRegister | IRConstant)[]
  ) => {
    const bb = fn.createBlock(block);
    const inst = new IRInstruction(
      bb.endAddr,
      bb.endAddr + 4,
      opcode,
      args,
      undefined,
      undefined,
      mnemonic,
    );
    bb.addInstruction(inst);
    return inst;
  };
  const produce = (block: number) =>
    emit(block, IROpcode.Call, "bl").callTargetAddr = 0x2000;
  const symbols = {
    getMangledName: (addr: number) =>
      addr === 0x2000 ? maker : addr === 0x3000 ? reader : undefined,
  };
  return { fn, emit, produce, symbols };
}

const changes = [
  "",
  "mask",
  "bad-mask",
  "w2",
  "x1",
  "call",
  "alias",
  "override",
];
for (const tail of [false, true]) {
  for (const change of changes) {
    const { fn, emit, produce, symbols } = fixture();
    const block = fn.addr;
    produce(block);
    if (change === "mask" || change === "bad-mask") {
      const tag = new IRRegister("w2", 32);
      const mask = new IRConstant(change === "mask" ? 1 : 2, 32);
      emit(block, IROpcode.And, "and", tag, tag, mask);
    }
    if (change === "call") {
      emit(block, IROpcode.Call, "bl").callTargetAddr = 0x4000;
    }
    if (change === "w2" || change === "x1") {
      emit(
        block,
        IROpcode.Assign,
        "mov",
        new IRRegister(change, change === "w2" ? 32 : 64),
        new IRConstant(0, 32),
      );
    }
    if (!tail) emit(block, IROpcode.Call, "bl").callTargetAddr = 0x3000;
    const exit = tail
      ? emit(block, IROpcode.Jmp, "b")
      : emit(block, IROpcode.Ret, "ret");
    if (tail) exit.jump = 0x3000;
    const ok = recoverSwiftDirectCalls(fn, wrapper, {
      ...symbols,
      getMangledNames: () => change === "alias" ? [maker, reader] : [],
      getFunctionSignature: () =>
        change === "override" ? { reflowExactSignature: true } as any : null,
    }, []);
    if (ok !== (!change || change === "mask")) {
      throw Error("wrong proof: " + change);
    }
    if (!ok) {
      if (
        fn.createBlock(block).instructions.some((i) =>
          i.sourceReturn || i.sourceStatement
        )
      ) {
        throw Error("partial rewrite");
      }
      continue;
    }
    const value = exit.sourceStatement instanceof ReturnNode
      ? exit.sourceStatement.expr
      : exit.sourceReturn;
    if (value?.toString() !== "Shapes.consume(Shapes.makeTuple(x0, d0, d1))") {
      throw Error("duplicated or dropped input: " + value);
    }
  }
}

// One shared consumer, one optional value. The second arm may supply nil
// without writing payload bits, or a zero-valued pair with a present tag.
for (
  const mode of [
    "nil",
    "zero",
    "missing",
    "partial",
    "call",
    "overwrite",
    "edge",
  ]
) {
  const { fn, emit, produce, symbols } = fixture();
  const arm = 0x1004, empty = 0x1010, join = 0x1020;
  const cond = emit(fn.addr, IROpcode.CJmp, "cbz", new IRRegister("x0", 64));
  cond.jump = empty;
  cond.fail = arm;
  fn.addEdge(fn.addr, arm);
  fn.addEdge(fn.addr, empty);
  produce(arm);
  if (mode === "call") emit(arm, IROpcode.Call, "bl").callTargetAddr = 0x4000;
  const zero = (block: number, name: string, value = 0) =>
    emit(
      block,
      IROpcode.Assign,
      "mov",
      new IRRegister(name, name.startsWith("w") ? 32 : 64),
      new IRConstant(value, 64),
    );
  if (mode === "overwrite") zero(arm, "w1");
  emit(arm, IROpcode.Jmp, "b").jump = join;
  fn.addEdge(arm, join);
  if (mode === "zero" || mode === "partial") zero(empty, "x0");
  if (mode === "zero" || mode === "missing") zero(empty, "x1");
  if (mode !== "missing") {
    zero(empty, "w2", mode === "zero" || mode === "partial" ? 0 : 1);
  }
  fn.addEdge(empty, join);
  if (mode === "edge") fn.addEdge(empty, arm);
  emit(join, IROpcode.Call, "bl").callTargetAddr = 0x3000;
  const ret = emit(join, IROpcode.Ret, "ret");
  const ok = recoverSwiftDirectCalls(fn, wrapper, symbols, []);
  if (!ok) {
    if (
      mode === "zero" || mode === "nil" || fn.locals.length ||
      !fn.diagnostics.length ||
      [...fn.basicBlocks.values()].some((b) =>
        b.instructions.some((i) => i.sourceStatement || i.sourceReturn)
      )
    ) {
      throw Error("non-atomic join " + mode);
    }
    continue;
  }
  const swift = new SwiftCodeGenerator();
  const arms = (block: number) =>
    fn.createBlock(block).instructions.map((i) =>
      i.sourceStatement && !(i.sourceStatement instanceof BlockNode) &&
      swift.generateStatement(i.sourceStatement, 0).trim()
    )
      .filter(Boolean).join(" ");
  if (
    (mode !== "nil" && mode !== "zero") ||
    fn.locals.length !== 1 || fn.locals[0].type.name !== "(Double, Double)?" ||
    ret.sourceReturn?.toString() !== "Shapes.consume(result_1020)" ||
    arms(arm) !== "result_1020 = Shapes.makeTuple(x0, d0, d1)" ||
    arms(empty) !== "result_1020 = " + (mode === "zero" ? "(0, 0)" : "nil")
  ) {
    throw Error(
      "bad join " + mode + " " + arms(arm) + " " + arms(empty) + " " +
        ret.sourceReturn,
    );
  }
}

for (
  const mode of [
    "ok",
    "unverified",
    "target",
    "variadic",
    "adjust",
    "storage",
    "type",
  ]
) {
  const { fn, emit, symbols } = fixture();
  const info = swiftSymbolInfo(reader)!;
  fn.attributes = { ...fn.attributes, thunk: true };
  fn.args.forEach((v, i) => v.ref = "x" + i);
  if (mode === "storage") fn.args[1].ref = "d1";
  if (mode === "type") info.params = ["(Int, Int)?"];
  if (mode !== "unverified") {
    fn.summary = {
      name: fn.name,
      address: fn.addr,
      attributes: fn.attributes,
      doesNotReturn: false,
      variadic: mode === "variadic",
      forwardTarget: {
        name: reader,
        address: mode === "target" ? 0x4000 : 0x3000,
        chain: [fn.addr],
      },
    };
  }
  if (mode === "adjust") {
    emit(
      fn.addr,
      IROpcode.Assign,
      "mov",
      new IRRegister("w2", 32),
      new IRConstant(1, 32),
    );
  }
  const tail = emit(fn.addr, IROpcode.Jmp, "b", new IRConstant(0x3000, 64));
  tail.jump = 0x3000;
  const ok = recoverSwiftDirectCalls(fn, info, symbols, []);
  if (
    ok !== (mode === "ok") || ok !== !!tail.forwardsEntryArguments ||
    (ok && tail.sourceStatement?.toString() !== "return Shapes.consume(x0);")
  ) {
    throw Error("unsafe thunk " + mode + " " + tail.sourceStatement);
  }
}

for (const variant of ["tail", "alias", "internal", "result", "address"]) {
  const fn = new IRFunction("display", 16);
  const branch = new IRInstruction(
    16,
    20,
    IROpcode.Jmp,
    [new IRConstant(32, 64)],
    undefined,
    undefined,
    "b",
  );
  branch.jump = 32;
  fn.createBlock(16).addInstruction(branch);
  if (variant === "internal") fn.createBlock(32);
  const r: [number, number] = [16, 20];
  const call = new CallExpr(r, "target", [new ConstExpr(r, 0)]);
  call.targetAddr = variant === "address" ? 48 : 32;
  const target = variant === "result"
    ? "$s5Cycle7displayyS2iF"
    : "$s5Cycle7displayySSSiF";
  bindSwiftTailOverloads(
    new BlockNode(r, [new ReturnNode(r, call)]),
    fn,
    swiftSymbolInfo("$s5Cycle7displayySSSdF")!,
    {
      getMangledName: () => target,
      getMangledNames: () => variant === "alias" ? [target, maker] : [target],
    },
  );
  const result = new SwiftCodeGenerator().generateExpression(call);
  if (result !== (variant === "tail" ? "Cycle.display(Int(0))" : "target(0)")) {
    throw Error(variant + " " + result);
  }
}
