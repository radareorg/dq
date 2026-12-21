import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { recoverRustLeaf } from "../src/semantics/RustLeaf.ts";

const generator = new RustCodeGenerator();
function recover(
  ops: string[],
  type = "u32",
  ret = "Option<u32>",
  rust?: FunctionNode["rust"],
  second: string | null = type,
  third?: string,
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
    { parameters: [], returnType: new TypeInfo("void", 0) } as any,
    new BlockNode([0, 0], []),
  );
  fn.rust = rust;
  const source = {
    name: "other",
    ret,
    args: [
      { name: "a", type },
      ...second ? [{ name: "b", type: second }] : [],
      ...third ? [{ name: "c", type: third }] : [],
    ],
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

for (
  const variant of [
    "valid",
    "chain",
    "carry",
    "wrong exit",
    "signed",
    "effect",
    "mask",
    "jump",
    "payload",
  ]
) {
  const ir = new IRFunction("scaled", 0x1000);
  const chain = ["chain", "carry", "wrong exit"].includes(variant);
  const ops = [
    "cmp x2, x1",
    variant === "signed" ? "b.ge 0x101c" : "b.hs 0x101c",
    "ldr w9, [x0, x2, lsl 2]",
    ...chain
      ? ["adds w9, w9, w3", variant === "carry" ? "b.lo 0x1024" : "b.hs 0x1024"]
      : [],
    ...variant === "effect" ? ["str w9, [x4]"] : [],
    variant === "payload" ? "umull x0, w9, w3" : "umull x1, w9, w3",
    variant === "mask" ? "tst x1, 1" : "tst x1, -0x100000000",
    "cset w0, eq",
    "ret",
    "mov w0, 0",
    "ret",
  ];
  const absent = ir.addr + 4 * (ops.length - 2);
  ir.addEdge(ir.addr, ir.addr + 8);
  ir.addEdge(ir.addr, absent);
  if (chain) {
    ir.addEdge(ir.addr + 8, ir.addr + 20);
    ir.addEdge(ir.addr + 8, absent);
  }
  for (const [i, op] of ops.entries()) {
    const addr = ir.addr + 4 * i;
    const inst = new IRInstruction(
      addr,
      addr + 4,
      op === "ret"
        ? IROpcode.Ret
        : i === 1 || chain && i === 4
        ? IROpcode.CJmp
        : IROpcode.Assign,
      [],
    );
    if (chain && i === 4) {
      inst.jump = variant === "wrong exit" ? absent + 4 : absent;
    }
    if (i === 1) inst.jump = variant === "jump" ? absent + 4 : absent;
    inst.disasm = op;
    ir.addInstruction(
      inst,
      addr >= absent
        ? absent
        : chain && i >= 5
        ? ir.addr + 20
        : i < 2
        ? ir.addr
        : ir.addr + 8,
    );
  }
  const fn = new FunctionNode([ir.addr, absent + 8], "scaled", {
    name: "scaled",
    parameters: [],
    returnType: new TypeInfo("void", 0),
  }, new BlockNode([0, 0], []));
  const ok = recoverRustLeaf(fn, ir, {
    name: "scaled",
    ret: "Option<u32>",
    args: [{ name: "xs", type: "&[u32]" }, { name: "i", type: "usize" }, {
      name: "k",
      type: "u32",
    }],
  });
  if (
    ok !== (variant === "valid" || variant === "chain") ||
    ok &&
      !generator.generateFunction(fn).includes(
        chain
          ? "xs.get(i)?.checked_add(k)?.checked_mul(k)"
          : "xs.get(i)?.checked_mul(k)",
      )
  ) throw Error(variant);
}

for (
  const [ty, select, op, method] of [[
    "i32",
    "csel w8, wzr, w2, ne",
    "add w1, w8, w1",
    "wrapping_add",
  ], ["u64", "csinc x8, x2, xzr, eq", "mul x1, x8, x1", "wrapping_mul"]]
) {
  const result = `Result<${ty}, ${ty}>`;
  const check = (test: string, last = op) =>
    recover(["tst w0, 1", test, last], result, result, undefined, ty);
  if (
    !check(select)?.includes(`Ok(a?.${method}(b))`) ||
    check(select.replace(/(ne|eq)$/, "lo")) ||
    check(select, op.replace("1,", "0,"))
  ) throw Error("preserve Result errors and discriminant");
}

const resultType = "Result<i32, i32>";
const blend = ["madd w8, w2, w1, w3", "tst w0, 1", "csel w1, w1, w8, ne"];
const transform = (ops: string[], third?: string) =>
  recover(ops, resultType, resultType, undefined, "i32", third);
if (
  !transform(blend, "i32")?.includes(
    "Ok(a?.wrapping_mul(b).wrapping_add(c))",
  ) ||
  transform(blend) || transform(blend, "u32") ||
  transform(blend.with(2, "csel w1, w8, w1, ne"), "i32") ||
  !transform(["add w8, w1, w2", "tst w0, 1", "csinc w1, w1, w8, ne"])?.includes(
    "Ok(a?.wrapping_add(b).wrapping_add(1))",
  ) ||
  !transform(["tst w0, 1", "csel w8, wzr, w2, ne", "sub w1, w1, w8"])?.includes(
    "Ok(a?.wrapping_sub(b))",
  )
) throw Error("Result expressions must preserve Err and arithmetic order");
