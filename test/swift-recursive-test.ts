import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  type IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode as Op,
  IRRegister,
} from "../src/ir/IR.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftPayloadSwitch } from "../src/semantics/SwiftPayloadSwitch.ts";
import { recursiveDescriptor } from "./fixtures/swift-recursive.ts";

const symbol = "$s5Cases8evaluateySiAA4FormOF";
const info = swiftSymbolInfo(symbol)!;
const x = (n: number) => "x" + n;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
const mem = (base: string, offset: number) =>
  new IRMemoryRef(reg(base), offset);

// An accumulator loop for the scaled child, two direct calls for the
// binary node and a shared epilogue for all terminal paths.
function graph(packed: boolean, permute: boolean, change: string) {
  const fn = new IRFunction("evaluate", 0x1000);
  fn.callingConvention = {
    name: "swift",
    args: packed ? ["x0"] : ["x0", "x1"],
    ret: "x0",
  };
  let block = fn.createBlock(fn.addr);
  const dispatch = fn.createBlock(0x1014);
  const scale = fn.createBlock(0x1020);
  const other = fn.createBlock(permute ? 0x1200 : 0x1100);
  const pair = fn.createBlock(other.addr + 4);
  const leaf = fn.createBlock(permute ? 0x1100 : 0x1200);
  const end = fn.createBlock(permute ? 0x1080 : 0x1300);
  function emit(
    op: Op,
    name: string,
    ...args: (string | number | bigint | IRMemoryRef)[]
  ) {
    const at = block.endAddr;
    const operands = args.map((a) =>
      typeof a === "string"
        ? reg(a)
        : a instanceof IRMemoryRef
        ? a
        : new IRConstant(a, 64)
    );
    const i = new IRInstruction(
      at,
      at + 4,
      op,
      operands,
      undefined,
      undefined,
      name,
    );
    block.addInstruction(i);
    return i;
  }
  function jump(to: IRBasicBlock) {
    emit(Op.Jmp, "b", to.addr).jump = to.addr;
    block.addSuccessor(to);
  }
  function call() {
    const i = emit(Op.Call, "bl", fn.addr);
    i.jump = i.callTargetAddr = fn.addr;
    i.fail = i.endAddr;
    return i;
  }
  const mask = 0x3fffffffffffffffn;
  emit(Op.Invalid, "stp", "x22", "x21", mem("sp", -48)).bytes = "f657bda9";
  emit(Op.Invalid, "stp", "x20", "x19", mem("sp", 16)).bytes = "f44f01a9";
  emit(Op.Invalid, "stp", "fp", "lr", mem("sp", 32)).bytes = "fd7b02a9";
  emit(Op.Add, "add", "fp", "sp", 32);
  emit(Op.Assign, "mov", "w22", change === "seed" ? 2 : 1);
  block.addSuccessor(dispatch);
  block = dispatch;
  if (packed) emit(Op.Shr, "lsr", "x8", "x0", change === "shift" ? 63 : 62);
  else emit(Op.And, "and", "w8", change === "source" ? "w0" : "w1", 255);
  emit(Op.Cmp, "cmp", "w8", 2);
  const branch = emit(
    Op.CJmp,
    "bne",
    change === "target" ? leaf.addr : other.addr,
  );
  branch.jump = other.addr;
  branch.fail = scale.addr;
  block.addSuccessor(other);
  block.addSuccessor(scale);
  block = scale;
  if (packed) emit(Op.And, "and", "x8", "x0", mask);
  else if (change !== "lost") emit(Op.Assign, "ldrb", "w1", mem("x0", 32));
  emit(Op.Invalid, "ldp", "x9", "x0", mem(packed ? "x8" : "x0", 16));
  if (change !== "update") emit(Op.Mul, "mul", "x22", "x9", "x22");
  jump(dispatch);
  block = other;
  const isLeaf = emit(Op.CJmp, "cbz", "w8", leaf.addr);
  isLeaf.jump = leaf.addr;
  isLeaf.fail = pair.addr;
  block.addSuccessor(leaf);
  block.addSuccessor(pair);
  block = leaf;
  if (packed) emit(Op.Assign, "ldr", "x8", mem("x0", 16));
  else emit(Op.Assign, "mov", "x8", "x0");
  jump(end);
  block = pair;
  const saved = x(change === "volatile" ? 10 : 19);
  if (packed) {
    if (change !== "unmasked") {
      emit(Op.And, "and", "x0", "x0", change === "mask" ? mask - 1n : mask);
    }
    emit(Op.Invalid, "ldp", "x9", saved, mem("x0", 16));
  } else {
    emit(Op.Assign, "ldr", "x9", mem("x0", 16));
    emit(Op.Assign, "ldr", saved, mem("x0", change === "repeat" ? 16 : 32));
    emit(Op.Assign, "ldrb", "w1", mem("x0", 24));
    emit(
      Op.Assign,
      "ldrb",
      "w20",
      mem("x0", change === "sibling" || change === "repeat" ? 24 : 40),
    );
  }
  emit(Op.Assign, "mov", "x0", "x9");
  const first = call();
  if (change === "callee") first.callTargetAddr = 0x5000;
  emit(Op.Assign, "mov", "x21", "x0");
  emit(Op.Assign, "mov", "x0", saved);
  if (!packed && change !== "stale") emit(Op.Assign, "mov", "x1", "x20");
  call();
  emit(Op.Sub, "sub", "x8", "x0", "x21");
  jump(end);
  block = end;
  if (change !== "finish") emit(Op.Mul, "mul", "x0", "x8", "x22");
  emit(Op.Invalid, "ldp", "fp", "lr", mem("sp", 32)).bytes = "fd7b42a9";
  emit(Op.Invalid, "ldp", "x20", "x19", mem("sp", change === "slot" ? 0 : 16))
    .bytes = "f44f41a9";
  emit(Op.Invalid, "ldp", "x22", "x21", mem("sp", 0), 48).bytes =
    change === "post" ? "f65743a9" : "f657c3a8";
  emit(Op.Ret, "ret");
  return fn;
}
for (const packed of [false, true]) {
  const { fact, readHex } = recursiveDescriptor(packed);
  for (const permute of [false, true]) {
    for (
      const change of [
        "",
        "target",
        "seed",
        "update",
        "volatile",
        "callee",
        "slot",
        "post",
        "finish",
        ...packed
          ? ["shift", "mask", "unmasked"]
          : ["source", "lost", "sibling", "stale", "repeat"],
      ]
    ) {
      const fn = graph(packed, permute, change);
      const apply = recoverSwiftPayloadSwitch(fn, info, { readHex }, [fact]);
      if (change) {
        if (apply) throw Error("accepted " + change);
        if (
          ["sibling", "unmasked", "lost"].includes(change) &&
          !fn.diagnostics.some((d) =>
            d.includes("incomplete Swift box projection")
          )
        ) throw Error("silent fallback for " + change);
        continue;
      }
      const ast = new FunctionNode(
        [fn.addr, 0x1400],
        "evaluate",
        { parameters: [] } as any,
        new BlockNode([fn.addr, 0x1400]),
      );
      apply?.(ast);
      const code = new SwiftCodeGenerator(true, true, () => symbol)
        .generateFunction(ast);
      // The second result is the left operand, but child1 runs first.
      if (
        !/part1: Int = evaluate\(child1\)\s+let part2: Int = evaluate\(child2\)\s+return \(part2 &- part1\)/
          .test(code) ||
        !code.includes("value &* evaluate(child)") ||
        code.match(/evaluate\(child/g)?.length !== 3
      ) throw Error(code);
    }
  }
}
