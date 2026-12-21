import {
  ConstantExpression,
  IRInstruction,
  IROpcode,
  TypeInfo,
} from "../src/ir/IR.ts";
// test/dart-runtime-test.ts
// Dart AOT runtime idioms folded by recoverDartRuntime: stack-overflow checks,
// Smi boxing, compressed array elements and label/goto loops; plus the
// constant decisions DartSmi makes for untagged values.

import {
  dartCompressedValue,
  recoverDartBooleanSelections,
  recoverDartCall,
  recoverDartFields,
  recoverDartRuntime,
  recoverDartSdkCalls,
  recoverDartStackGuard,
} from "../src/semantics/DartRuntime.ts";
import { DartCodeGenerator } from "../src/codegen/DartCodeGenerator.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const r: [number, number] = [0, 0];
const v = (name: string) => new VarRefExpr(r, name);
const c = (value: number) => new ConstExpr(r, value as any);
const bin = (op: BinaryOperator, a: ExprNode, b: ExprNode) =>
  new BinaryExpr(r, op, a, b);
const set = (name: string, value: ExprNode) =>
  new AssignmentNode(r, v(name), value);
const mem = (addr: ExprNode, bits = 64) =>
  new MemExpr(r, addr, TypeInfo.integer(bits, false));
const call = (name: string) => new CallExpr(r, name, []);

function render(stmts: AstNode[]): string {
  const fn = new FunctionNode(
    r,
    "f",
    { name: "f", returnType: { name: "void" }, parameters: [] } as any,
    new BlockNode(r, stmts),
  );
  recoverDartRuntime(fn.body);
  return new DartCodeGenerator().generateFunction(fn);
}

// Stack-overflow check and its out-of-line stub tail disappear; the label it
// returned to is dropped once nothing jumps there.
{
  const text = render([
    set("x16", mem(bin(BinaryOperator.Add, v("x26"), c(0x38)))),
    new IfNode(
      r,
      bin(BinaryOperator.Le, v("x15"), v("x16")),
      new BlockNode(r, [new GotoNode(r, 0x40, "label_40")]),
    ),
    new LabelNode(r, "label_20"),
    new ReturnNode(r, v("x0")),
    new LabelNode(r, "label_40"),
    new ExprStmtNode(
      r,
      call("stub__iso_stub_StackOverflowSharedWithoutFPURegsStub"),
    ),
    new GotoNode(r, 0x20, "label_20"),
  ]);
  assert("stack check removed", !text.includes("thr + 56"));
  assert(
    "stub tail removed",
    !text.includes("stub__iso_stub_StackOverflowSharedWithoutFPURegsStub"),
  );
  assert("orphan label removed", !text.includes("label_20"));
}

// Smi untag-or-unbox and tag-or-box sequences fold into helper calls, even
// with a dead overflow-flag write in between.
{
  const text = render([
    set(
      "x1",
      bin(
        BinaryOperator.Shr,
        bin(BinaryOperator.And, c(0xfffffffe), v("x0")),
        c(1),
      ),
    ),
    new IfNode(
      r,
      bin(BinaryOperator.Ne, bin(BinaryOperator.And, v("x0"), c(1)), c(0)),
      new BlockNode(r, [
        set("x1", mem(bin(BinaryOperator.Add, v("x0"), c(7)))),
      ]),
    ),
    set(
      "x0",
      bin(
        BinaryOperator.Shl,
        bin(BinaryOperator.And, c(0x7fffffff), v("x6")),
        c(1),
      ),
    ),
    set("vf", c(0)),
    new IfNode(
      r,
      bin(BinaryOperator.Ne, v("x6"), bin(BinaryOperator.Shr, v("x0"), c(1))),
      new BlockNode(r, [
        set("x0", call("fn_allocmint")),
        new AssignmentNode(
          r,
          mem(bin(BinaryOperator.Add, v("x0"), c(7))),
          v("x6"),
        ),
      ]),
    ),
    new ReturnNode(r, v("x0")),
  ]);
  assert("unbox folded", text.includes("x1 = unboxInt(x0);"));
  assert("box folded", text.includes("x0 = boxInt(x6);"));
  assert("box allocation hidden", !text.includes("fn_allocmint"));
}

// `t = B + (I << 2); x = [t + 15]; x = decompress(x)` reads element B[I].
{
  const text = render([
    set(
      "x16",
      bin(BinaryOperator.Add, v("x4"), bin(BinaryOperator.Shl, v("x6"), c(2))),
    ),
    set("x0", mem(bin(BinaryOperator.Add, v("x16"), c(15)), 32)),
    set(
      "x0",
      bin(
        BinaryOperator.Add,
        v("x0"),
        bin(BinaryOperator.Shl, v("x28"), c(32)),
      ),
    ),
    set("x16", c(0x54)),
    set("x6", bin(BinaryOperator.Xor, v("x0"), v("x16"))),
    new ReturnNode(r, v("x6")),
  ]);
  assert("array element folded", text.includes("x0 = x4[x6];"));
  assert("decompress folded", !text.includes("decompress"));
  assert("xor key stays raw hex", text.includes("x16 = 0x54;"));
}

// `L: if (c) { body; goto L; }` with L used once becomes a while loop.
{
  const text = render([
    new LabelNode(r, "label_10"),
    new IfNode(
      r,
      bin(BinaryOperator.Lt, v("x5"), c(5)),
      new BlockNode(r, [
        set("x5", bin(BinaryOperator.Add, v("x5"), c(1))),
        new GotoNode(r, 0x10, "label_10"),
      ]),
    ),
    new ReturnNode(r, v("x5")),
  ]);
  assert("while loop recovered", text.includes("while ((x5 < 5)) {"));
  assert("loop goto removed", !text.includes("goto"));
}

// An unboxed 64-bit field compared with 2 is a plain integer, not Smi 1.
{
  const text = render([
    set("x1", mem(bin(BinaryOperator.Add, v("x0"), c(0x2b)))),
    new IfNode(
      r,
      bin(BinaryOperator.Ne, v("x1"), c(2)),
      new BlockNode(r, [new ReturnNode(r, c(0))]),
    ),
    new ReturnNode(r, v("x1")),
  ]);
  assert("unboxed field compare stays raw", text.includes("(x1 != 2)"));
}

// Constant element stores staged through a scratch register initialize the
// list: `x17 = C; [x0 + 15 + 4k] = x17` becomes setAll(x0, 0, ...).
{
  const stmts: AstNode[] = [];
  [0x62, 0x8c, 0x42].forEach((value, k) => {
    stmts.push(set("x17", c(value)));
    stmts.push(
      new AssignmentNode(
        r,
        mem(bin(BinaryOperator.Add, v("x0"), c(15 + 4 * k)), 32),
        v("x17"),
      ),
    );
  });
  stmts.push(new ReturnNode(r, v("x0")));
  const text = render(stmts);
  assert(
    "list literal folded with Smi values",
    text.includes(
      "setAll(x0, 0, 49 /* smi 0x62 */, 70 /* smi 0x8c */, 33 /* smi 0x42 */);",
    ),
  );
}

// Loop-head stack check structured as `if (SP > limit) { body } stub();
// goto L;` keeps only the body; the write barrier after a heap store goes.
{
  const text = render([
    set("x16", mem(bin(BinaryOperator.Add, v("x26"), c(0x38)))),
    new LabelNode(r, "label_50"),
    new IfNode(
      r,
      bin(BinaryOperator.Gt, v("x15"), v("x16")),
      new BlockNode(r, [
        new AssignmentNode(
          r,
          mem(bin(BinaryOperator.Add, v("x1"), c(15)), 32),
          v("x0"),
        ),
        new IfNode(
          r,
          bin(BinaryOperator.Ne, bin(BinaryOperator.And, v("x0"), c(1)), c(0)),
          new BlockNode(r, [
            set("x16", mem(bin(BinaryOperator.Add, v("x1"), c(-1)), 8)),
            new IfNode(
              r,
              bin(
                BinaryOperator.Eq,
                bin(
                  BinaryOperator.And,
                  v("x16"),
                  bin(BinaryOperator.Shr, v("x28"), c(32)),
                ),
                c(0),
              ),
              new BlockNode(r, [new GotoNode(r, 0x60, "label_60")]),
            ),
            new ExprStmtNode(r, call("fn_barrier")),
          ]),
        ),
        new LabelNode(r, "label_60"),
      ]),
    ),
    new ExprStmtNode(
      r,
      call("stub__iso_stub_StackOverflowSharedWithoutFPURegsStub"),
    ),
    new GotoNode(r, 0x50, "label_50"),
  ]);
  assert(
    "inverted stack check removed",
    !text.includes("stub__iso_stub_StackOverflowSharedWithoutFPURegsStub"),
  );
  assert("write barrier removed", !text.includes("fn_barrier"));
  assert("guarded body kept", text.includes("store((x1 + 15), x0);"));
}

{
  const address = (offset: number) =>
    bin(BinaryOperator.Add, v("x22"), c(offset));
  const positive = bin(BinaryOperator.Gt, v("arg1"), c(0));
  function select(a: number, b: number, clobber = false) {
    const result = set(
      "result",
      new ConditionalExpr(r, positive, address(a), address(b)),
    );
    const body = new BlockNode(
      r,
      clobber ? [set("w22", c(0)), result] : [result],
    );
    recoverDartBooleanSelections(body);
    return result.value;
  }
  assert("paired Dart booleans", select(32, 48) === positive);
  const inverse = select(48, 32);
  assert(
    "reverse boolean choice",
    inverse instanceof BinaryExpr && inverse.op === BinaryOperator.Le,
  );
  assert(
    "unknown offsets and overwritten null register stay explicit",
    select(32, 64) instanceof ConditionalExpr &&
      select(32, 48, true) instanceof ConditionalExpr,
  );
}

{
  const cfg: import("../src/r2/RadareInterface.ts").FunctionCFG = {
    blocks: [
      {
        addr: 4,
        jump: 20,
        fail: 16,
        succs: [16, 20],
        ops: [{ addr: 4, opcode: "ldr x16, [x26, 0x48]" }, {
          addr: 8,
          opcode: "cmp x15, x16",
        }, { addr: 12, opcode: "b.ls 20", jump: 20 }],
      },
      { addr: 16, succs: [], ops: [{ addr: 16, opcode: "ret" }] },
      {
        addr: 20,
        succs: [16],
        ops: [{ addr: 20, opcode: "bl 100", jump: 100 }, {
          addr: 24,
          opcode: "b 16",
          jump: 16,
        }],
      },
    ],
  };
  const stub = () => "stub__iso_stub_StackOverflowSharedWithoutFPURegsStub";
  const clean = recoverDartStackGuard(cfg, 4, stub);
  assert(
    "Dart overflow paths share one continuation",
    clean.blocks.length === 2 && clean.blocks[0].succs.join() === "16" &&
      cfg.blocks.length === 3,
  );
  assert(
    "retain application calls",
    recoverDartStackGuard(cfg, 4, () => "method.log") === cfg,
  );
  cfg.blocks[1].succs.push(20);
  assert(
    "retain shared stub blocks",
    recoverDartStackGuard(cfg, 4, stub) === cfg,
  );
}

for (
  const [signature, valid] of [
    ["dynamic(dynamic)", true],
    ["void(String)", true],
    ["int()", false],
    ["void(int)", false],
    ["void(dynamic,dynamic)", false],
  ] as const
) {
  const prev = new IRInstruction(4, 8, IROpcode.Assign);
  prev.disasm = "ldr x1, [x27, 0x1750]";
  const call = new IRInstruction(8, 12, IROpcode.Call);
  call.mnemonic = "bl";
  call.callTargetAddr = 100;
  recoverDartCall(call, [prev], {
    getDartFunction: () => ({ signature }),
    resolveDartPoolRef: (off) =>
      off === 0x1750 ? { kind: "string", name: "Hello, Dart!" } : undefined,
  });
  const arg = call.explicitCallArgs?.[0];
  assert(
    "Dart register argument " + signature,
    valid
      ? arg instanceof ConstantExpression &&
        arg.constant.resolvedString === "Hello, Dart!"
      : !arg,
  );
}

for (const op of [BinaryOperator.Gt, BinaryOperator.Le]) {
  const user = new ExprStmtNode(r, call("recordLimit"));
  const text = render([
    set("x16", mem(bin(BinaryOperator.Add, v("x26"), c(56)))),
    new IfNode(
      r,
      bin(op, v("x15"), v("x16")),
      new BlockNode(r, [
        op === BinaryOperator.Gt ? new ReturnNode(r, v("x0")) : user,
      ]),
    ),
    ...(op === BinaryOperator.Gt ? [user] : []),
  ]);
  assert(
    "stack-shaped application check stays conditional " + op,
    text.includes("recordLimit(") && text.includes("if ("),
  );
}

{
  const dst = mem(c(4096));
  const store = new AssignmentNode(r, dst, mem(c(4096)));
  const body = new BlockNode(r, [store]);
  let reads = 0;
  recoverDartRuntime(body, () => {
    reads++;
    return { kind: "string", name: "hello" };
  });
  assert(
    "resolve pool reads without rewriting store destinations",
    reads === 1 && store.target === dst && store.value instanceof ConstExpr &&
      store.value.value === "hello",
  );
}

for (const kind of ["Constructor", "RegularFunction"]) {
  const copy = new IRInstruction(0, 4, IROpcode.Assign);
  copy.disasm = "mov x2, x0";
  const prep = new IRInstruction(4, 8, IROpcode.Assign);
  prep.disasm = "mov x1, x22";
  const invoke = new IRInstruction(8, 12, IROpcode.Call);
  invoke.callTargetAddr = 100;
  invoke.mnemonic = "bl";
  recoverDartCall(invoke, [copy, prep], {
    getDartFunction: () => ({
      name: "method.Items.Items.fromList",
      signature: "dynamic(Items)",
    }),
    getDartMethod: () => ({ name: "Items.fromList", kind, owner: "Items" }),
  });
  assert(
    "Dart constructor register evidence " + kind,
    kind === "Constructor"
      ? invoke.callStorage?.argumentRegisters.join() === "x1,x2"
      : !invoke.callStorage,
  );
}

for (
  const [reg, bits, valid] of [["x28", 32, true], ["x28", 31, false], [
    "w28",
    32,
    false,
  ], ["x27", 32, false]] as const
) {
  const input = v("x0"), shift = bin(BinaryOperator.Shl, v(reg), c(bits));
  for (
    const sum of [
      bin(BinaryOperator.Add, shift, input),
      bin(BinaryOperator.Add, input, shift),
    ]
  ) {
    assert(
      "compressed heap base " + reg + " shift " + bits,
      (dartCompressedValue(sum) === input) === valid,
    );
  }
}

for (
  const mode of [
    "stack",
    "register",
    "wrong offset",
    "wrong width",
    "wrong receiver",
    "wrong shift",
    "ambiguous",
  ]
) {
  const compressed = mode !== "register";
  const base = compressed
    ? mem(v(mode === "wrong receiver" ? "x14" : "x15"))
    : v("arg1");
  const load = mem(
    bin(BinaryOperator.Add, base, c(mode === "wrong offset" ? 15 : 23)),
    compressed && mode !== "wrong width" ? 32 : 64,
  );
  const value = compressed
    ? bin(
      BinaryOperator.Add,
      load,
      bin(BinaryOperator.Shl, v("x28"), c(mode === "wrong shift" ? 31 : 32)),
    )
    : load;
  const ret = new ReturnNode(r, value);
  const fn = new FunctionNode(r, "entry", {
    name: "entry",
    returnType: TypeInfo.integer(64),
    parameters: compressed
      ? []
      : [{ name: "arg1", type: TypeInfo.integer(64), storage: "x1" }],
  }, new BlockNode(r, [ret]));
  recoverDartFields(fn, 42, {
    getDartFunction: () => ({
      name: "method.Point.get:y",
      signature: "dynamic(Point)",
    }),
    getDartMethod: () =>
      mode === "ambiguous" ? undefined : {
        owner: "Point",
        name: "get:y",
        kind: "ImplicitGetter",
        field: { name: "y", bytes: compressed ? 4 : 8, offset: 24 },
      },
  });
  assert(
    "Dart getter " + mode,
    mode === "stack" || mode === "register"
      ? ret.expr?.toString() === "receiver.y"
      : ret.expr === value,
  );
}

for (const library of ["dart:typed_data", "package:app"]) {
  const factory = new CallExpr(r, "new_Uint8List.fromList", [
    v("x22"),
    v("values"),
  ]);
  factory.targetAddr = 42;
  factory.argumentStorage = ["x1", "x2"];
  recoverDartSdkCalls(new BlockNode(r, [new ReturnNode(r, factory)]), {
    getDartFunction: () => ({ name: "method.Uint8List.Uint8List.fromList" }),
    getDartMethod: () => ({
      library,
      kind: "Constructor",
      name: "Uint8List.fromList",
      owner: "Uint8List",
    }),
  });
  assert(
    "typed list factory " + library,
    library === "dart:typed_data"
      ? factory.toString() === "Uint8List.fromList(values)" &&
        factory.argumentStorage.join() === "x2" &&
        factory.typeInfo?.name === "Uint8List"
      : factory.args.length === 2,
  );
}

{
  const getter = new CallExpr(r, "codeUnits", [new ConstExpr(r, "abc")]);
  getter.targetAddr = 10;
  const local = (name: string, expr: ExprNode) =>
    new VariableDeclNode(r, name, TypeInfo.integer(64), expr);
  const units = local("units", getter),
    copy = local("copy", v("units")),
    tmp = local("tmp", v("copy"));
  const read = v("copy");
  recoverDartSdkCalls(
    new BlockNode(r, [
      units,
      copy,
      tmp,
      set("tmp", c(3)),
      new ReturnNode(r, read),
    ]),
    {
      getDartFunction: () => ({ name: "method._StringBase_42.get:codeUnits" }),
      getDartMethod: () => ({
        library: "dart:core",
        kind: "GetterFunction",
        name: "get:codeUnits",
        owner: "_StringBase@42",
      }),
    },
  );
  assert(
    "SDK getter and local copies",
    units.initializer?.toString() === '"abc".codeUnits' &&
      read.typeInfo?.name === "List<int>" && tmp.typeInfo.name === "Object?",
  );
}

for (const mode of ["formal", "raw", "overwrite", "wrong width"]) {
  const raw = mode === "raw", name = raw ? "x1" : "self";
  const slot = () =>
    mem(
      bin(BinaryOperator.Add, v(name), c(23)),
      mode === "wrong width" ? 32 : 64,
    );
  const input = slot(), invoke = new CallExpr(r, "use", [input]);
  const store = new AssignmentNode(r, slot(), c(0));
  const fn = new FunctionNode(
    r,
    "f",
    {
      name: "f",
      returnType: TypeInfo.integer(64),
      parameters: raw
        ? []
        : [{ name, storage: "x1", type: new TypeInfo("Point", 64) }],
    },
    new BlockNode(r, [
      ...raw ? [] : [mode === "overwrite" ? set(name, c(0)) : store],
      new ReturnNode(r, invoke),
    ]),
  );
  recoverDartFields(fn, 1, {
    getDartFunction: () => ({
      name: "method.Point.read",
      signature: "dynamic(Point)",
    }),
    getDartMethod: () => ({
      name: "read",
      owner: "Point",
      kind: "RegularFunction",
      instanceFields: new Map([[24, { name: "y", offset: 24, bytes: 8 }]]),
    }),
  });
  assert(
    "field inside call " + mode,
    store.target instanceof MemExpr &&
      fn.signature.parameters[0]?.name === name &&
      (mode === "overwrite" || mode === "wrong width"
        ? invoke.args[0] === input
        : invoke.args[0].toString() === name + ".y"),
  );
}
