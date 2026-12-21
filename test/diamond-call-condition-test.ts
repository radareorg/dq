import { Structurer } from "../src/analysis/Structurer.ts";
import { countAst, walkAst } from "../src/ast/AstTraversal.ts";
import {
  AssignmentNode,
  CallExpr,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
function fixture(extra?: IRInstruction | IRInstruction[], code = "cbnz") {
  const fn = new IRFunction("diamond", 0x1000, new TypeInfo("void", 0));
  fn.args = [{ name: "entryValue", type: TypeInfo.integer(64), ref: "x0" }];
  const entry = fn.createBlock(0x1000);
  const yes = fn.createBlock(0x1100);
  const no = fn.createBlock(0x1200);
  const join = fn.createBlock(0x1300);
  const call = new IRInstruction(0x1000, 0x1004, IROpcode.Call, [{
    toString: () => "test_value",
  }]);
  const branch = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.CJmp,
    [new IRRegister("w0", 32), new IRConstant(yes.addr, 64)],
    new AssignExpression(
      new RegisterExpression(new IRRegister("pc", 64)),
      new ConstantExpression(new IRConstant(yes.addr, 64)),
    ),
    undefined,
    code,
  );
  Object.assign(branch, { condCode: code, jump: yes.addr, fail: no.addr });
  entry.addInstruction(call);
  for (const inst of Array.isArray(extra) ? extra : extra ? [extra] : []) {
    entry.addInstruction(inst);
  }
  entry.addInstruction(branch);
  entry.addSuccessor(yes);
  entry.addSuccessor(no);
  for (
    const [block, name] of [[yes, "yes_effect"], [no, "no_effect"]] as const
  ) {
    block.addInstruction(
      new IRInstruction(block.addr, block.addr + 4, IROpcode.Call, [{
        toString: () => name,
      }]),
    );
    const jump = new IRInstruction(
      block.addr + 4,
      block.addr + 8,
      IROpcode.Jmp,
      [new IRConstant(join.addr, 64)],
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 64)),
        new ConstantExpression(new IRConstant(join.addr, 64)),
      ),
    );
    (jump as any).jump = join.addr;
    block.addInstruction(jump);
    block.addSuccessor(join);
  }
  join.addInstruction(
    new IRInstruction(join.addr, join.addr + 4, IROpcode.Ret),
  );
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: [
        { role_str: "A0", reg: "x0" },
        { role_str: "R0", reg: "x0" },
        { role_str: "PC", reg: "pc" },
      ],
      reg_info: [
        { name: "x0", size: 64, offset: 0, type_str: "gpr" },
        {
          name: "w0",
          size: 32,
          offset: 0,
          type_str: "gpr",
        },
        { name: "pc", size: 64, offset: 128, type_str: "gpr" },
        { name: "x8", size: 64, offset: 192, type_str: "gpr" },
        { name: "w8", size: 32, offset: 192, type_str: "gpr" },
        { name: "zf", size: 1, offset: 256, type_str: "flg" },
      ],
    }),
    getFunctionType: (name: string) => ({
      name,
      ret: name === "test_value" ? "int" : "void",
      args: [],
    }),
    getFunctionSignature: () => undefined,
    getStrings: () => [],
    getVars: () => ({ reg: [], sp: [], bp: [] }),
    getNameAt: () => undefined,
  };
  return { fn, r2, branch };
}
const { fn, r2 } = fixture();
const result = new Structurer(r2).structure(fn);
let condition = "";
walkAst(result, (node) => {
  if (node instanceof IfNode) condition = node.condition.toString();
});
assert(
  "CFG diamond tests the call result instead of the entry argument",
  condition.includes("test_value(") && !condition.includes("entryValue"),
);
assert(
  "CFG diamond evaluates its predicate call once",
  countAst(
    result,
    (node) => node instanceof CallExpr && node.func === "test_value",
  ) === 1,
);
for (
  const [name, effect] of [
    [
      "register overwrite",
      new IRInstruction(
        0x1002,
        0x1004,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new RegisterExpression(new IRRegister("w0", 32)),
          new ConstantExpression(new IRConstant(9, 32)),
        ),
      ),
    ],
    [
      "unknown effect",
      new IRInstruction(
        0x1002,
        0x1004,
        IROpcode.Invalid,
        [],
        new UnknownEffectExpression("opaque"),
      ),
    ],
    [
      "void call",
      new IRInstruction(0x1002, 0x1004, IROpcode.Call, [{
        toString: () => "clobber",
      }]),
    ],
    [
      "memory store",
      new IRInstruction(
        0x1002,
        0x1004,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new MemoryExpression(
            new IRMemoryRef(new IRRegister("output", 64), 0, undefined, 1, 64),
          ),
          new ConstantExpression(new IRConstant(1, 64)),
        ),
      ),
    ],
  ] as const
) {
  const { fn, r2 } = fixture(effect);
  const result = new Structurer(r2).structure(fn);
  let condition = "";
  walkAst(result, (node) => {
    if (node instanceof IfNode) condition = node.condition.toString();
  });
  assert(
    `CFG diamond call recovery stops at ${name}`,
    !condition.includes("test_value(") && !condition.includes("clobber(") &&
      !condition.includes("entryValue"),
  );
  if (name === "memory store") {
    const sourceIndex = result.body.statements.findIndex((node) =>
      (node instanceof AssignmentNode
        ? node.value
        : node instanceof VariableDeclNode
        ? node.initializer
        : undefined) instanceof CallExpr
    );
    const storeIndex = result.body.statements.findIndex((node) =>
      node instanceof AssignmentNode && !(node.target instanceof VarRefExpr)
    );
    assert(
      "diamond predicate cannot move a call past a memory store",
      sourceIndex >= 0 && storeIndex > sourceIndex,
    );
  }
}

for (const clobbered of [false, true]) {
  const source = new IRRegister("w8", 32);
  const zero = new IRConstant(0, 32);
  const cmp = new IRInstruction(
    0x1001,
    0x1002,
    IROpcode.Cmp,
    [source, zero],
    new AssignExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      new BinaryOpExpression(
        "==",
        new RegisterExpression(source),
        new ConstantExpression(zero),
      ),
    ),
    undefined,
    "cmp",
  );
  cmp.setsFlags = true;
  const rewrite = new IRInstruction(
    0x1002,
    0x1004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(clobbered ? "w8" : "w0", 32)),
      new ConstantExpression(new IRConstant(4, 32)),
    ),
  );
  const { fn, r2, branch } = fixture([cmp, rewrite], "eq");
  branch.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 64)),
        new ConstantExpression(new IRConstant(0x1100, 64)),
      ),
    ],
    [],
  );
  const ast = new Structurer(r2).structure(fn);
  let condition = "";
  walkAst(ast, (node) => {
    if (node instanceof IfNode) condition = node.condition.toString();
  });
  assert(
    clobbered
      ? "overwritten comparison operands retain the prior flag value"
      : "unrelated writes retain the recovered comparison",
    clobbered
      ? condition === "zf"
      : condition.includes("w8") && !condition.includes("zf"),
  );
}

for (const pointerBits of [32, 64]) {
  const { fn, r2 } = fixture();
  const originalProfile = r2.getRegisterProfile;
  r2.getRegisterProfile = () => {
    const profile = originalProfile();
    profile.alias_info.push({ role_str: "SP", reg: "sp" });
    profile.reg_info.push({
      name: "sp",
      size: pointerBits,
      offset: 256,
      type_str: "gpr",
    });
    return profile;
  };
  r2.getFunctionType = (name: string) => ({
    name,
    ret: name === "test_value" ? "size_t" : "void",
    args: [],
  });
  const result = new Structurer(r2).structure(fn);
  let predicate = "";
  walkAst(result, (node) => {
    if (node instanceof IfNode) predicate = node.condition.toString();
  });
  assert(
    `size_t call results use ${pointerBits}-bit target pointer width`,
    predicate.includes("test_value(") === (pointerBits === 32),
  );
}

for (const barrier of ["none", "operand overwrite", "call", "unknown"]) {
  const source = new IRRegister("w8", 32);
  const zero = new IRConstant(0, 32);
  const cmp = new IRInstruction(
    0x1001,
    0x1002,
    IROpcode.Cmp,
    [source, zero],
    new AssignExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      new BinaryOpExpression(
        "==",
        new RegisterExpression(source),
        new ConstantExpression(zero),
      ),
    ),
    undefined,
    "cmp",
  );
  cmp.setsFlags = true;
  const ccmp = new IRInstruction(
    0x1003,
    0x1004,
    IROpcode.Invalid,
    [new IRRegister("w9", 32), new IRConstant(7, 32), new IRConstant(0, 4)],
    new ConditionalEffectExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      [],
      [
        new AssignExpression(
          new RegisterExpression(new IRRegister("pstate", 32)),
          new ConstantExpression(new IRConstant(0, 32)),
        ),
      ],
    ),
    undefined,
    "ccmp",
  );
  ccmp.setsFlags = true;
  (ccmp as any).disasm = "ccmp w9, 7, 0, eq";
  const middle = barrier === "operand overwrite"
    ? new IRInstruction(
      0x1002,
      0x1003,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(source),
        new ConstantExpression(new IRConstant(3, 32)),
      ),
    )
    : barrier === "call"
    ? new IRInstruction(0x1002, 0x1003, IROpcode.Call, [{
      toString: () => "clobber",
    }])
    : barrier === "unknown"
    ? new IRInstruction(
      0x1002,
      0x1003,
      IROpcode.Invalid,
      [],
      new UnknownEffectExpression("unknown"),
    )
    : undefined;
  if (!middle) cmp.endAddr = ccmp.addr;
  const { fn, r2, branch } = fixture(
    [cmp, ...(middle ? [middle] : []), ccmp],
    "eq",
  );
  const profile = r2.getRegisterProfile;
  r2.getRegisterProfile = () => {
    const result = profile();
    result.reg_info.push({
      name: "w9",
      size: 32,
      offset: 320,
      type_str: "gpr",
    });
    return result;
  };
  branch.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 64)),
        new ConstantExpression(new IRConstant(0x1100, 64)),
      ),
    ],
    [],
  );
  const result = new Structurer(r2).structure(fn);
  let predicate = "";
  walkAst(result, (node) => {
    if (node instanceof IfNode) predicate = node.condition.toString();
  });
  assert(
    `CCMP chain validates both producer points across ${barrier}`,
    barrier === "none"
      ? predicate.includes("w8") && predicate.includes("w9") &&
        predicate.includes("&&")
      : predicate === "zf",
  );
}

{
  const memory = new IRMemoryRef(
    new IRRegister("output", 64),
    0,
    undefined,
    1,
    32,
  );
  const zero = new IRConstant(0, 32);
  const cmp = new IRInstruction(
    0x1001,
    0x1002,
    IROpcode.Cmp,
    [memory, zero],
    new AssignExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      new BinaryOpExpression(
        "==",
        new MemoryExpression(memory),
        new ConstantExpression(zero),
      ),
    ),
    undefined,
    "cmp",
  );
  cmp.setsFlags = true;
  const store = new IRInstruction(
    0x1002,
    0x1004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(memory),
      new ConstantExpression(new IRConstant(1, 32)),
    ),
  );
  const { fn, r2, branch } = fixture([cmp, store], "eq");
  branch.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 64)),
        new ConstantExpression(new IRConstant(0x1100, 64)),
      ),
    ],
    [],
  );
  const result = new Structurer(r2).structure(fn);
  let condition = "";
  walkAst(result, (node) => {
    if (node instanceof IfNode) condition = node.condition.toString();
  });
  assert(
    "memory compare retains saved flags after an intervening store",
    condition === "zf",
  );
}

{
  const memory = new IRMemoryRef(
    new IRRegister("output", 64),
    0,
    undefined,
    1,
    32,
  );
  const zero = new IRConstant(0, 32);
  const cmp = new IRInstruction(
    0x1001,
    0x1002,
    IROpcode.Cmp,
    [memory, zero],
    new AssignExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      new BinaryOpExpression(
        "==",
        new MemoryExpression(memory),
        new ConstantExpression(zero),
      ),
    ),
    undefined,
    "cmp",
  );
  cmp.setsFlags = true;
  const store = new IRInstruction(
    0x1002,
    0x1004,
    IROpcode.Assign,
    [],
    new ConditionalEffectExpression(
      new RegisterExpression(new IRRegister("gate", 1)),
      [
        new AssignExpression(
          new MemoryExpression(memory),
          new ConstantExpression(new IRConstant(0, 32)),
        ),
      ],
      [],
    ),
  );
  const { fn, r2, branch } = fixture([cmp, store], "eq");
  branch.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 64)),
        new ConstantExpression(new IRConstant(0x1100, 64)),
      ),
    ],
    [],
  );
  const result = new Structurer(r2).structure(fn);
  let condition = "";
  walkAst(result, (node) => {
    if (node instanceof IfNode) condition = node.condition.toString();
  });
  assert(
    "memory compare retains saved flags after a conditional store",
    condition === "zf",
  );
}

// Zero flags from a modeled AND describe the stored result, not a replay of
// inputs whose registers or memory may already have changed.
for (
  const variant of [
    "eq",
    "ne",
    "width view",
    "entry-marked operand",
    "memory snapshot",
    "later alias write",
    "trailing alias write",
    "trailing conditional alias write",
    "add",
    "gt",
    "discard",
    "unknown view",
    "mismatched operand view",
    "memory destination",
  ]
) {
  const written = new IRRegister(
    variant === "discard"
      ? "wzr"
      : variant === "unknown view"
      ? "mystery"
      : variant === "entry-marked operand"
      ? "x0"
      : "x8",
    variant === "discard" ? 32 : 64,
  );
  const view = new IRRegister(variant === "discard" ? "wzr" : "w8", 32);
  if (variant === "entry-marked operand") written.entry = true;
  const source = new RegisterExpression(view);
  const memory = new IRMemoryRef(
    new IRRegister("output", 64),
    0,
    undefined,
    1,
    32,
  );
  const assignment = new AssignExpression(
    variant === "memory destination"
      ? new MemoryExpression(memory)
      : new RegisterExpression(written),
    new BinaryOpExpression(
      variant === "add" ? "+" : "&",
      source,
      new ConstantExpression(new IRConstant(3, 32)),
    ),
  );
  const producer = new IRInstruction(
    0x1003,
    0x1004,
    variant === "add" ? IROpcode.Add : IROpcode.And,
    [
      variant === "width view"
        ? view
        : variant === "mismatched operand view"
        ? new IRRegister("w0", 32)
        : written,
      new IRConstant(3, 32),
    ],
    assignment,
    undefined,
    "ands.w",
  );
  producer.setsFlags = true;
  const overwrite = new AssignExpression(
    new RegisterExpression(new IRRegister("w8", 32)),
    new ConstantExpression(new IRConstant(99, 32)),
  );
  if (variant.startsWith("trailing")) {
    producer.exprs = [
      assignment,
      variant === "trailing conditional alias write"
        ? new ConditionalEffectExpression(
          new RegisterExpression(new IRRegister("zf", 1)),
          [overwrite],
          [],
        )
        : overwrite,
    ];
  }
  const extra: IRInstruction[] = [];
  if (variant === "memory snapshot") {
    extra.push(
      new IRInstruction(
        0x1001,
        0x1002,
        IROpcode.Assign,
        [],
        new AssignExpression(source, new MemoryExpression(memory)),
      ),
      new IRInstruction(
        0x1002,
        0x1003,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new MemoryExpression(memory),
          new ConstantExpression(new IRConstant(1, 32)),
        ),
      ),
    );
  }
  extra.push(producer);
  if (variant === "later alias write") {
    extra.push(
      new IRInstruction(0x1003, 0x1004, IROpcode.Assign, [], overwrite),
    );
  }
  const { fn, r2, branch } = fixture(
    extra,
    variant === "ne" ? "ne" : variant === "gt" ? "gt" : "eq",
  );
  const profile = r2.getRegisterProfile;
  r2.getRegisterProfile = () => {
    const result = profile();
    result.reg_info.push({
      name: "wzr",
      size: 32,
      offset: 512,
      type_str: "gpr",
    });
    return result;
  };
  branch.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [],
    [],
  );
  const result = new Structurer(r2).structure(fn);
  const predicates: string[] = [];
  walkAst(result, (node) => {
    if (node instanceof IfNode) predicates.push(node.condition.toString());
  });
  const positive = [
    "eq",
    "ne",
    "width view",
    "memory snapshot",
    "entry-marked operand",
  ].includes(variant);
  assert(
    `AND zero flag preserves stored result across ${variant}`,
    positive
      ? predicates.some((value) =>
        value.includes(variant === "entry-marked operand" ? "x0" : "x8") &&
        (variant === "width view"
          ? value.includes("4294967295")
          : !value.includes("&")) &&
        !value.includes("output") &&
        value.includes(variant === "ne" ? "!=" : "==")
      )
      : predicates.at(-1) === "zf",
  );
}
