import { TypeInfo } from "../src/ir/IR.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { type FunctionParameter } from "../src/ir/IRTypes.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";
import { createRenderer } from "../src/codegen/Renderers.ts";
import { JSONCodeGenerator } from "../src/codegen/StructuredCodeGenerator.ts";
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
function fn(attrs: string, ret = "int", parameters: FunctionParameter[] = []) {
  const node = new FunctionNode(
    [0, 1],
    "sample",
    {
      name: "sample",
      returnType: new TypeInfo(ret, 0),
      parameters,
    },
    new BlockNode([0, 1]),
  );
  node.attributes = functionAttributes(attrs);
  return node;
}
const c = new CCodeGenerator();
assert(
  "C internal inline declarations retain linkage",
  c.generateFunction(fn("SI")).startsWith("static inline int sample"),
);
assert(
  "external C inline retains a note without changing definition linkage",
  c.generateFunction(fn("I")).includes("int sample() { /* inline */"),
);
assert(
  "C noreturn is a declaration modifier",
  c.generateFunction(fn("N")).startsWith("_Noreturn int sample"),
);
const entry = fn("N");
entry.name = "sym.main";
assert(
  "C keeps noreturn as a note on main",
  c.generateFunction(entry).startsWith("int main() { /* noreturn */"),
);
assert(
  "C++ uses the standard noreturn attribute",
  new CPlusPlusCodeGenerator().generateFunction(fn("N")).startsWith(
    "[[noreturn]] int sample",
  ),
);
for (const [letter, name] of [["C", "constructor"], ["D", "destructor"]]) {
  assert(
    `${name} denotes process lifecycle rather than a class member`,
    c.generateFunction(fn(letter, "void")).includes(
      `__attribute__((${name})) void sample`,
    ),
  );
  assert(
    `${name} with incompatible parameters remains metadata`,
    !c.generateFunction(
      fn(letter, "int", [{ name: "arg", type: new TypeInfo("int", 0) }]),
    ).includes("__attribute__"),
  );
}
const custom = c.generateFunction(fn("KQ"));
assert(
  "custom machine frames never receive unsafe compiler ABI modifiers",
  custom.includes("naked, interrupt") && !custom.includes("__attribute__"),
);
const reported = c.generateFunction(fn("P"));
assert(
  "unverified purity remains an attributed hint",
  reported.includes("pure (r2 hint)") && !reported.includes("__attribute__"),
);
const verified = fn("P");
verified.summary = {
  address: 0,
  name: "sample",
  attributes: verified.attributes,
  variadic: false,
  doesNotReturn: false,
  effects: { memory: "none", mayThrow: false, returns: true },
};
assert(
  "verified purity receives a compiler annotation",
  c.generateFunction(verified).includes("__attribute__((pure))"),
);
const variadic = fn("V", "int", [{
  name: "arguments",
  type: new TypeInfo("int", 0),
}, {
  name: "...",
  type: new TypeInfo("...", 0),
}]);
assert(
  "C variadics emit a single ellipsis",
  c.generateFunction(variadic).includes("int arguments, ...)") &&
    !c.generateFunction(variadic).includes("... ..."),
);
assert(
  "Swift variadic parameters avoid fixed-parameter name collisions",
  new SwiftCodeGenerator().generateFunction(variadic).includes(
    "_ arguments_: CVarArg...",
  ),
);
assert(
  "Python variadics use a valid star parameter",
  new PythonCodeGenerator().generateFunction(variadic).includes(
    "arguments, *arguments_",
  ),
);
const swift = new SwiftCodeGenerator().generateFunction(fn("INS"));
assert(
  "Swift emits inline, visibility and Never",
  swift.includes("@inline(__always)") &&
    swift.includes("private func sample() -> Never"),
);
assert(
  "Rust represents nonreturning functions with its never type",
  new RustCodeGenerator().generateFunction(fn("NI")).includes(
    "#[inline]\nfn sample() -> !",
  ),
);
assert(
  "Python nonreturning functions import their annotation",
  new PythonCodeGenerator().generateFunction(fn("N")).includes(
    "from typing import NoReturn\ndef sample() -> NoReturn",
  ),
);
const client = new Radare2Client(
  new MetadataContext({ cmd: () => "", fload: () => "" }),
);
assert(
  "unsupported source attributes remain visible in other backends",
  createRenderer("go", client).generateFunction(fn("QL")).includes(
    "// library, interrupt",
  ),
);
assert(
  "all flags are retained in machine-readable output",
  JSON.parse(new JSONCodeGenerator().generateFunction(fn("NIPVTLSCDKQERM")))
    .root.attributes.recursive === true,
);
assert(
  "lineal allocation cannot create source modifiers",
  c.generateFunction(fn("E")).startsWith("int sample()"),
);

const inferred = fn("", "void");
inferred.signature.returnTypeSource = "discarded";
for (const generator of [c, new CPlusPlusCodeGenerator()]) {
  assert(
    "inferred void explains the discarded result",
    generator.generateFunction(inferred).includes(
      "/* void inferred from discarded result */",
    ),
  );
  assert(
    "declared void has no inference note",
    !generator.generateFunction(fn("", "void")).includes("inferred"),
  );
}
