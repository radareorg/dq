import { recoverRustLoopCopies } from "../src/semantics/Rust.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
const arch = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "x0", size: 64, offset: 0, type_str: "gpr" },
    { name: "x20", size: 64, offset: 1280, type_str: "gpr" },
  ],
});
function fixture() {
  const r: [number, number] = [0x1000, 0x1100];
  const type = TypeInfo.integer(32);
  const ref = (name: string) => new VarRefExpr(r, name, type);
  const assign = (target: string, source: AstNode) =>
    new AssignmentNode(r, ref(target), source);
  const loop = new LoopNode(
    r,
    LoopType.DoWhile,
    undefined,
    new BinaryExpr(r, BinaryOperator.Lt, ref("x0"), ref("limit")),
    undefined,
    new BlockNode(r, [
      new ExprStmtNode(
        r,
        new CallExpr(r, "println!", [
          new ConstExpr(r, "item {}"),
          ref("value"),
        ]),
      ),
      assign("x0", new CallExpr(r, "step", [ref("x20")], type)),
      assign("x20", ref("x0")),
      assign("value", ref("x0")),
    ]),
  );
  const decl = new VariableDeclNode(
    r,
    "value",
    type as any,
    new ConstExpr(r, 0),
  );
  const fn = new FunctionNode(
    r,
    "run",
    {
      name: "run",
      returnType: new TypeInfo("void", 0),
      parameters: [{ name: "limit", type }],
    } as any,
    new BlockNode(r, [
      new VariableDeclNode(r, "x0", type as any),
      new VariableDeclNode(r, "x20", type as any),
      decl,
      new IfNode(
        r,
        new BinaryExpr(r, BinaryOperator.Ge, ref("limit"), new ConstExpr(r, 1)),
        new BlockNode(r, [assign("x20", new ConstExpr(r, 0)), loop]),
      ),
      new ReturnNode(r),
    ]),
  );
  return { fn, loop, decl, ref, assign, r };
}
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
const f = fixture();
recoverRustLoopCopies(f.fn, arch);
const first = new RustCodeGenerator().generateFunction(f.fn);
assert(
  "Rust's synchronized register/spill copies become one source loop variable",
  first.includes("while (value < limit)") &&
    first.includes("value = step(value)") && !first.includes("x20") &&
    !first.includes("x0"),
);
recoverRustLoopCopies(f.fn, arch);
assert(
  "Rust loop recovery is idempotent",
  first === new RustCodeGenerator().generateFunction(f.fn),
);
const guarded = fixture();
((guarded.fn.body.statements[3] as IfNode).condition as BinaryExpr).right =
  new ConstExpr(guarded.r, 2);
recoverRustLoopCopies(guarded.fn, arch);
assert(
  "a stronger entry guard is preserved",
  guarded.loop.loopType === LoopType.DoWhile &&
    guarded.fn.body.statements.some((n) => n instanceof IfNode),
);
for (
  const [name, mutate] of [
    ["an effectful temporary initializer", (f: ReturnType<typeof fixture>) => {
      (f.fn.body.statements[0] as VariableDeclNode).initializer = new CallExpr(
        f.r,
        "effect",
        [],
      );
    }],
    [
      "a spill address escaping before the loop",
      (f: ReturnType<typeof fixture>) => {
        f.fn.body.statements.splice(
          3,
          0,
          new ExprStmtNode(
            f.r,
            new CallExpr(f.r, "stash", [
              new UnaryExpr(f.r, UnaryOperator.AddressOf, f.ref("value")),
            ]),
          ),
        );
      },
    ],
    [
      "a returned temporary",
      (f: ReturnType<typeof fixture>) =>
        f.fn.body.statements.push(new ReturnNode(f.r, f.ref("x0"))),
    ],
    [
      "different initial values",
      (f: ReturnType<typeof fixture>) =>
        f.decl.initializer = new ConstExpr(f.r, 1),
    ],
    [
      "an escaping spill address",
      (f: ReturnType<typeof fixture>) =>
        f.loop.body.statements.unshift(
          new ExprStmtNode(
            f.r,
            new CallExpr(f.r, "escape", [
              new UnaryExpr(f.r, UnaryOperator.AddressOf, f.ref("value")),
            ]),
          ),
        ),
    ],
    [
      "a modified spill before update",
      (f: ReturnType<typeof fixture>) =>
        f.loop.body.statements.unshift(
          f.assign("value", new ConstExpr(f.r, 4)),
        ),
    ],
    [
      "a temporary read before its definition",
      (f: ReturnType<typeof fixture>) =>
        f.loop.body.statements.unshift(
          new ExprStmtNode(f.r, new CallExpr(f.r, "consume", [f.ref("x0")])),
        ),
    ],
  ] as const
) {
  const f = fixture();
  mutate(f);
  recoverRustLoopCopies(f.fn, arch);
  assert(
    `retains Rust loop copies with ${name}`,
    f.loop.loopType === LoopType.DoWhile &&
      f.loop.body.statements.some((n) =>
        n instanceof AssignmentNode && n.target instanceof VarRefExpr &&
        n.target.name === "x20"
      ),
  );
}

import { recoverRustValues } from "../src/semantics/Rust.ts";
for (
  const [type, op, expected] of [
    ["Option<&i64>", BinaryOperator.Ne, "n.is_some()"],
    [
      "Option<core::num::nonzero::NonZero<u32>>",
      BinaryOperator.Eq,
      "n.is_none()",
    ],
    ["Option<u32>", BinaryOperator.Eq, undefined],
    ["Option<&[u8]>", BinaryOperator.Ne, undefined],
  ] as const
) {
  const range: [number, number] = [0, 4], t = new TypeInfo(type, 0);
  const test = new BinaryExpr(
    range,
    op,
    new VarRefExpr(range, "n", t),
    new ConstExpr(range, 0n),
  );
  const audit = new CallExpr(range, "_audit", []);
  audit.targetAddr = 0x1000;
  const effect = new ExprStmtNode(range, audit);
  const branch = new IfNode(range, test, new BlockNode(range, [effect]));
  const fn = new FunctionNode(range, "guard", {
    name: "guard",
    parameters: [{ name: "n", type: t }],
    returnType: new TypeInfo("void", 0),
  }, new BlockNode(range, [branch]));
  const source = { name: "guard", ret: "()", args: [{ name: "n", type }] };
  recoverRustValues(
    fn,
    source,
    (addr) => addr === 0x1000 ? "audit" : undefined,
  );
  if (audit.func !== "audit") throw Error("linked Rust name");
  if (
    (expected
      ? new RustCodeGenerator().generateExpression(branch.condition) !==
        expected
      : branch.condition !== test) || branch.thenBlock.statements[0] !== effect
  ) throw Error(type);
  branch.condition = test;
  fn.body.statements.unshift(
    new AssignmentNode(
      range,
      new VarRefExpr(range, "n"),
      new ConstExpr(range, 1),
    ),
  );
  recoverRustValues(fn, source);
  if (branch.condition !== test) throw Error("overwritten option");
}

for (const readsOld of [true, false]) {
  const r: [number, number] = [0, 4],
    t = new TypeInfo("Option<core::num::NonZero<u32>>", 32);
  const ref = () => new VarRefExpr(r, "x0", t);
  const temp = new VariableDeclNode(r, "x0", t, new VarRefExpr(r, "n", t));
  temp.weakType = true;
  const effect = new CallExpr(r, "audit", readsOld ? [ref()] : []);
  const branch = new IfNode(
    r,
    new BinaryExpr(r, BinaryOperator.Ne, ref(), new ConstExpr(r, 0)),
    new BlockNode(r, [new AssignmentNode(r, ref(), effect)]),
  );
  const fn = new FunctionNode(r, "guard", {
    name: "guard",
    parameters: [{ name: "n", type: t }],
    returnType: TypeInfo.integer(32, false),
  }, new BlockNode(r, [temp, branch, new ReturnNode(r, ref())]));
  recoverRustValues(fn, {
    name: "guard",
    ret: "u32",
    args: [{ name: "n", type: t.name }],
  });
  const text = new RustCodeGenerator().generateFunction(fn);
  if (
    readsOld
      ? fn.body.statements[0] !== temp
      : !text.includes("if n.is_some()") || !text.includes("return audit();") ||
        !text.includes("return 0;")
  ) throw Error(text);
}
