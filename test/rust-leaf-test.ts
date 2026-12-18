import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode } from "../src/ir/IR.ts";
import { recoverRustLeaf } from "../src/semantics/RustLeaf.ts";

const generator = new RustCodeGenerator();
function recover(
  ops: string[],
  type = "u32",
  ret = "Option<u32>",
  rust?: FunctionNode["rust"],
  second: string | null = type,
) {
  const ir = new IRFunction("other", 0x1000);
  const guarded = ops[0]?.startsWith("cbz ");
  if (guarded) {
    ir.addEdge(0x1000, 0x1004);
    ir.addEdge(0x1000, 0x1008);
    ir.addEdge(0x1004, 0x1008);
  }
  for (const [i, op] of [...ops, "ret"].entries()) {
    const addr = ir.addr + i * 4;
    const inst = new IRInstruction(
      addr,
      addr + 4,
      op === "ret"
        ? IROpcode.Ret
        : (guarded && !i)
        ? IROpcode.CJmp
        : IROpcode.Assign,
    );
    inst.disasm = op;
    if (guarded && !i) inst.jump = 0x1008;
    ir.addInstruction(inst, guarded ? Math.min(0x1008, addr) : ir.addr);
  }
  const fn = new FunctionNode(
    [ir.addr, ir.entryBlock.endAddr],
    ir.name,
    { parameters: [], returnType: { name: "void" } } as any,
    new BlockNode([0, 0], []),
  );
  fn.rust = rust;
  const source = {
    name: "other",
    ret,
    args: [{ name: "a", type }, ...second ? [{ name: "b", type: second }] : []],
  };
  return recoverRustLeaf(fn, ir, source)
    ? generator.generateFunction(fn)
    : undefined;
}
const nonzero = "Option<core::num::nonzero::NonZero<u32>>";
const newValue = recover([], "u32", nonzero, undefined, null);
if (
  !newValue?.includes("Option<core::num::NonZero<u32>>") ||
  !newValue.includes("core::num::NonZero::new(a)") ||
  recover([], "i32", nonzero, undefined, null) ||
  recover([], "u32", "Option<u32>", undefined, null) ||
  recover(["mov w0, 0"], "u32", nonzero, undefined, null)
) throw new Error("identity return alone cannot establish NonZero");
const borrow = ["cbz x0, 0x1008", "ldr x1, [x0]", "mov x0, x1"];
const copied = (ops: string[]) =>
  recover(ops, "Option<&i64>", "i64", undefined, "i64");
if (
  !copied(borrow)?.includes("a.copied().unwrap_or(b)") ||
  copied(borrow.with(0, "cbz x1, 0x1008")) ||
  copied(borrow.with(1, "ldr w1, [x0]")) ||
  copied([...borrow, "str x1, [x2]"]) ||
  recover(borrow, "Option<i64>", "i64", undefined, "i64")
) {
  throw new Error(
    "copying a borrowed value requires a null guard and an exact load",
  );
}
const add = ["add w1, w1, w0", "cmp w1, w0", "cset w0, hs"];
const product = [
  "mul x8, x0, x1",
  "smulh x9, x0, x1",
  "cmp x9, x8, asr 63",
  "cset w0, eq",
  "mov x1, x8",
];
const overflow = ["subs x0, x0, x1", "cset w1, lo"];
if (
  !recover(product, "i64", "Option<i64>")?.includes(".checked_mul(") ||
  !recover(overflow, "u64", "(u64, bool)")?.includes(".overflowing_sub(") ||
  recover(overflow, "i64", "(i64, bool)") ||
  recover(overflow, "u64", "Option<u64>") ||
  recover(product, "u64", "Option<u64>") ||
  recover(product.with(4, "mov x1, x9"), "i64", "Option<i64>") ||
  recover(
    product.map((op) => op.replaceAll("x8", "x0")),
    "i64",
    "Option<i64>",
  ) ||
  recover(["umull x1, w0, w1", "tst x1, -0x10000", "cset w0, eq"])
) throw new Error("both result registers and the overflow test must agree");
const external = recover(add, "u32", "Option<u32>", { external: true });
if (!external?.includes("a.checked_add(b)") || external.includes("pub fn")) {
  throw new Error("external linkage must not imply public access");
}
if (
  !recover(add, "u32", "Option<u32>", { access: "public", external: false })
    ?.startsWith("pub fn")
) throw new Error("preserve explicit public access even for internal symbols");
if (
  recover(add, "u32", "Option<u32>", { nocall: true }) ||
  recover(add, "i32", "Option<i32>") ||
  recover(add, "u32", "u32") || recover([...add, "str w0, [x2]"]) ||
  recover([add[0], add[1], "cset w0, lo"]) ||
  recover(["add w2, w1, w0", add[1], add[2]]) ||
  recover(["adds w8, w0, w1", "csinv w0, w9, wzr, lo"], "u32", "u32")
) {
  throw new Error(
    "mismatched type, carry, value register, ABI or extra effect must retain the machine body",
  );
}
console.log(
  "PASS Rust leaf operations require complete type, register and flag evidence",
);
