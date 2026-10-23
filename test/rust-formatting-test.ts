import {
  decodeRustFormatTemplate,
  recoverRustPrint,
} from "../src/semantics/RustFormatting.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ConstExpr } from "../src/ast/HighLevelAST.ts";
import {
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
} from "../src/ir/IR.ts";
const utf8 = new TextEncoder();
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
const template = [2, ...utf8.encode("λ"), 0xc0, 1, 10, 0];
assert(
  "Rust template lengths count UTF-8 bytes",
  decodeRustFormatTemplate(template)?.pieces.join("|") === "λ|\n",
);
assert(
  "explicit Rust placeholder indices survive",
  decodeRustFormatTemplate([0xc8, 2, 0, 0])?.indices[0] === 2,
);
assert(
  "implicit Rust indices continue from the preceding explicit index",
  decodeRustFormatTemplate([0xc8, 2, 0, 0xc0, 0])?.indices.join(",") === "2,3",
);
for (
  const malformed of [
    [0xc0],
    [0xc8, 1],
    [0xc1, 0],
    [2, 65],
    [2, 0xc0, 0x80, 0],
    [0x81, 0],
    [0x80, 2, 0, 65],
  ]
) {
  assert(
    `reject malformed or unsupported Rust template ${malformed}`,
    decodeRustFormatTemplate(malformed) === undefined,
  );
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "A1", reg: "x1" }, {
    role_str: "SP",
    reg: "sp",
  }],
  reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }, {
    name: "x1",
    size: 64,
    offset: 64,
    type_str: "gpr",
  }, { name: "sp", size: 64, offset: 128, type_str: "gpr" }],
});
const call = new IRInstruction(0x1000, 0x1004, IROpcode.Call);
const text = "Hello {world}!\n";
const bytes = [...utf8.encode(text)];
const snapshot = {
  regs: new Map([
    ["x0", new ConstantExpression(new IRConstant(0x4000, 64))],
    ["x1", new ConstantExpression(new IRConstant(bytes.length * 2 + 1, 64))],
  ]),
  mem: new Map(),
};
const ctx: any = {
  r2: {
    readBytes: (address: number, length: number) =>
      address === 0x4000 ? bytes.slice(0, length) : undefined,
  },
  argSnapshots: new Map([[call.addr, snapshot]]),
  callArgRecovery: { archModel: () => arch },
};
const print = recoverRustPrint(ctx, call, "dbg.std::io::stdio::_print");
assert(
  "literal tag reconstructs println and escapes braces",
  print?.func === "println!" &&
    (print.args[0] as ConstExpr).value === "Hello {{world}}!",
);
assert(
  "stderr printing remains stderr",
  recoverRustPrint(ctx, call, "sym.std::io::stdio::_eprint")?.func ===
    "eprintln!",
);
assert(
  "user print names are not compiler evidence",
  !recoverRustPrint(ctx, call, "sym.my_module::_print"),
);
snapshot.regs.delete("x1");
assert(
  "missing ABI words cannot justify print recovery",
  !recoverRustPrint(ctx, call, "sym.std::io::stdio::_print"),
);
