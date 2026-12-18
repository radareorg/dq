import { recoverSwiftDirectCalls } from "../src/semantics/SwiftDirectCalls.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { ReturnNode } from "../src/ast/HighLevelAST.ts";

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

for (const tail of [false, true]) {
  for (const change of ["", "w2", "x1", "call", "alias", "override"]) {
    const { fn, emit, produce, symbols } = fixture();
    const block = fn.addr;
    produce(block);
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
    if (ok !== !change) throw Error("wrong proof: " + change);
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
