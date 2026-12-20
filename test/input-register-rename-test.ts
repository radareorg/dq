// ABI input registers become source-level parameters only while their entry
// values are still live; x0/eax reads after calls remain return registers.

import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "R0", reg: "x0" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64 },
    { name: "x9", size: 64, offset: 128 },
  ],
});

{
  const methodArch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x0" }],
    reg_info: [{ name: "x0", size: 64, offset: 0 }],
  });
  methodArch.applyCallingConvention(["x0"], "x0", "x0");
  const receiver = new VarRefExpr([0, 0], "x0");
  new AstFixup().renameInputRegisters([new ReturnNode([0, 0], receiver)], [{
    name: "this",
    storage: "x0",
  }], methodArch);
  assert(
    "explicit source receiver names outrank generic convention roles",
    receiver.name === "this",
  );
}

const inputBase = new VarRefExpr([0, 0], "x0");
const callResult = new VarRefExpr([0, 0], "x0");
const stmts = [
  new AssignmentNode(
    [0x1000, 0x1004],
    new VarRefExpr([0, 0], "x9"),
    new MemExpr(
      [0, 0],
      new BinaryExpr(
        [0, 0],
        BinaryOperator.Add,
        inputBase,
        new ConstExpr([0, 0], 96),
      ),
    ),
  ),
  new ExprStmtNode(
    [0x1004, 0x1008],
    new CallExpr([0x1004, 0x1008], "callee", []),
  ),
  new ReturnNode([0x1008, 0x100c], callResult),
];

new AstFixup().renameInputRegisters(
  stmts,
  [{ name: "arg1" }, { name: "arg2" }],
  arch,
);

assert(
  "untouched argument-register reads use parameter names",
  inputBase.name === "arg1",
);
assert(
  "assignment destinations keep register names",
  (stmts[0] as AssignmentNode).target.name === "x9",
);
assert(
  "x0 reads after a call remain return-register uses",
  callResult.name === "x0",
);

const latchValue = new VarRefExpr([0x200c, 0x2010], "w0");
const rotated = new LoopNode(
  [0x2000, 0x2014],
  LoopType.DoWhile,
  undefined,
  new BinaryExpr(
    [0x200c, 0x2010],
    BinaryOperator.Lt,
    latchValue,
    new VarRefExpr([0, 0], "limit"),
  ),
  undefined,
  new BlockNode([0x2000, 0x200c], [
    new AssignmentNode(
      [0x2000, 0x2004],
      new VarRefExpr([0, 0], "x0"),
      new CallExpr([0x2000, 0x2004], "step", [new VarRefExpr([0, 0], "value")]),
    ),
  ]),
);
new AstFixup().renameInputRegisters([rotated], [{
  name: "limit",
  storage: "x0",
}], arch);
assert(
  "a do/while latch reads the updated return register rather than the entry parameter",
  latchValue.name === "w0",
);

{
  const call = new CallExpr([0, 4], "invoke", []);
  const target = new VarRefExpr([0, 4], "x0");
  call.callee = target;
  const after = new VarRefExpr([4, 8], "x0");
  new AstFixup().renameInputRegisters(
    [new ExprStmtNode([0, 4], call), new ReturnNode([4, 8], after)],
    [{ name: "callback", storage: "x0" }],
    arch,
  );
  assert(
    "the indirect target reads the input before the call replaces its register",
    target.name === "callback" && after.name === "x0",
  );
}
