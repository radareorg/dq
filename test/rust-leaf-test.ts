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
) {
  const ir = new IRFunction("other", 0x1000);
  for (const [i, op] of [...ops, "ret"].entries()) {
    const addr = ir.addr + i * 4;
    const inst = new IRInstruction(
      addr,
      addr + 4,
      op === "ret" ? IROpcode.Ret : IROpcode.Assign,
    );
    inst.disasm = op;
    ir.addInstruction(inst, ir.addr);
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
    args: [{ name: "a", type }, { name: "b", type }],
  };
  return recoverRustLeaf(fn, ir, source)
    ? generator.generateFunction(fn)
    : undefined;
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
