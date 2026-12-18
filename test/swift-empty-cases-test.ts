import {
  BlockNode,
  FunctionNode,
  SwitchNode,
} from "../src/ast/HighLevelAST.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import { recoverSwiftPayloadSwitch } from "../src/semantics/SwiftPayloadSwitch.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";

const symbol = swiftSymbolInfo("$s5Cases6singleySiAA6SingleOF")!;
const facts: CPlusPlusClassFact[] = [{
  name: "Cases.Single",
  swiftKind: "enum",
  methods: [],
  bases: [],
  vtables: [],
  fields: ["number", "empty", "done", "failed"].map((name, i) => ({
    name,
    type: i ? undefined : "Swift.Int",
    swiftRecord: 0x3010 + i * 12,
  })),
}];
const desc = new Uint8Array(64);
desc[8] = 2;
desc[10] = 12;
desc[12] = 4;
desc[20] = 12;
for (let i = 0; i < 4; i++) desc[24 + i * 12] = 16;
const hex = Array.from(desc, (x) => x.toString(16).padStart(2, "0")).join("");
const x = (n: number) => new IRRegister("x" + n, 64);
const imm = (n: number) => new IRConstant(n, 64);
for (
  const mode of [
    "table",
    "shared",
    "missing",
    "wrong-index",
    "stride",
    "clobber",
    "truncated",
    "writable",
  ]
) {
  const fn = new IRFunction("single", 0x1000);
  fn.callingConvention = { name: "swift", args: ["x0", "x1"], ret: "x0" };
  const head = fn.createBlock(0x1000),
    empty = fn.createBlock(0x100c),
    end = fn.createBlock(0x1040);
  let block = head;
  const emit = (
    op: IROpcode,
    name: string,
    ...args: (IRRegister | IRConstant | IRMemoryRef)[]
  ) => {
    const at = block.endAddr;
    const i = new IRInstruction(
      at,
      at + 4,
      op,
      args,
      undefined,
      undefined,
      name,
    );
    block.addInstruction(i);
    return i;
  };
  emit(IROpcode.And, "and", x(8), x(1), imm(255));
  emit(IROpcode.Cmp, "cmp", x(8), imm(1));
  const branch = emit(IROpcode.CJmp, "bne", imm(end.addr));
  branch.jump = end.addr;
  branch.fail = empty.addr;
  head.addSuccessor(empty);
  head.addSuccessor(end);
  block = empty;
  if (mode === "clobber") emit(IROpcode.Assign, "mov", x(0), imm(1));
  if (mode === "missing") emit(IROpcode.Assign, "mov", x(0), imm(44));
  else {
    emit(IROpcode.Assign, "adrp", x(8), imm(0x4000));
    emit(IROpcode.Add, "add", x(8), x(8), imm(16));
    emit(
      IROpcode.Assign,
      "ldr",
      x(0),
      new IRMemoryRef(
        x(8),
        0,
        x(mode === "wrong-index" ? 1 : 0),
        mode === "stride" ? 4 : 8,
      ),
    );
  }
  if (mode === "shared") {
    const shared = fn.createBlock(empty.endAddr);
    empty.addSuccessor(shared);
    block = shared;
  }
  emit(IROpcode.Ret, "ret");
  block = end;
  emit(IROpcode.Ret, "ret");
  let reads = 0;
  const apply = recoverSwiftPayloadSwitch(fn, symbol, {
    readHex: (at, size) => at === 0x3000 && size === 64 ? hex : "",
    readReadOnlyBytes: (at, size) => {
      reads++;
      if (at !== 0x4010 || size !== 24 || mode === "writable") return;
      const bytes = new Uint8Array(size);
      [-5, 44, 77].forEach((value, i) =>
        new DataView(bytes.buffer).setBigInt64(8 * i, BigInt(value), true)
      );
      return Array.from(bytes.slice(mode === "truncated" ? 1 : 0));
    },
  }, facts);
  if (mode === "table" || mode === "shared") {
    const ast = new FunctionNode(
      [0x1000, 0x1044],
      "single",
      { parameters: [] } as any,
      new BlockNode([0x1000, 0x1044]),
    );
    apply?.(ast);
    const sw = ast.body.statements[0];
    if (
      reads !== 1 || !(sw instanceof SwitchNode) || sw.cases.map((c) =>
          c.emptyIndex
        ).join() !== ",0,1,2" ||
      sw.cases.map((c) => c.tagValue).join() !== "0,1,1,1" ||
      !sw.cases[1].body.toString().includes("-5")
    ) throw Error(mode);
  } else if (
    apply ||
    !fn.diagnostics.some((d) =>
      d.includes("unknown Swift empty-case discriminator")
    )
  ) throw Error(mode);
}
