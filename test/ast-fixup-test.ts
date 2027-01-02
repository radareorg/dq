import { unassignedLocalReads } from "../src/ast/AstTraversal.ts";
// test/ast-fixup-test.ts
// Focused tests for non-semantic AST fixups.

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { resolveSwiftPropertyAccessors } from "../src/semantics/SwiftState.ts";
import { foldSwiftSmallStringArgs } from "../src/semantics/SwiftABI.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

{
  const range: [number, number] = [0x1000, 0x1004];
  const register = () => new VarRefExpr(range, "r6");
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "r6" }],
    reg_info: [{ name: "r6", size: 32, offset: 0, type_str: "gpr" }],
  });
  const address = new AssignmentNode(
    range,
    register(),
    new ConstExpr(range, 5),
  );
  const store = new AssignmentNode(range, register(), new ConstExpr(range, 7));
  store.indirectStore = true;
  const indirect = [address, store];
  const fixup = new AstFixup();
  for (const kind of ["trap", "input", "opaque", "resumes"]) {
    const call = new CallExpr(
      range,
      "__reflow_control_trap",
      kind === "input" ? [register()] : [new ConstExpr(range, 1)],
    );
    call.callKind = "system-effect";
    call.doesNotReturn = kind !== "resumes";
    call.machineClobbers = kind === "opaque" ? "all" : [];
    const end = new ExprStmtNode(range, call);
    const list = [address, end];
    fixup.removeUnreadRegisterAssignments(list, arch);
    assert(
      "only terminal control traps release unrelated registers " + kind,
      list.at(-1) === end && list.length === (kind === "trap" ? 1 : 2),
    );
  }
  const throughText = [
    address,
    new ExprStmtNode(range, new CallExpr(range, "(*r6)", [])),
  ];
  fixup.removeUnreadRegisterAssignments(throughText, arch);
  assert(
    "textual calls keep the callee register live",
    throughText.length === 2,
  );
  fixup.removeUnreadRegisterAssignments(indirect, arch);
  fixup.removeOverwrittenRegisterAssignments(indirect, arch);
  assert(
    "by-reference stores read the address and survive register cleanup",
    indirect.length === 2,
  );
  assert(
    "backward liveness keeps the address of a by-reference store",
    new PrologueEpilogueFilter(arch).reduceToMeaningful(indirect).length === 2,
  );
  const decl = new VariableDeclNode(range, "r6", TypeInfo.integer(32));
  const self = new AssignmentNode(range, register(), register());
  self.indirectStore = true;
  const stores = [decl, store, self];
  fixup.mergeDeclarationsWithFirstAssignment(stores);
  assert(
    "indirect writes neither initialize the pointer nor form self copies",
    stores.length === 3 && !decl.initializer,
  );
  const load = new MemExpr(range, register());
  load.hardwareRegister = { name: "STATUS", address: 5, bits: 32, fields: [] };
  assert(
    "a standalone device read is observable",
    new PrologueEpilogueFilter(arch).reduceToMeaningful([
      address,
      new ExprStmtNode(range, load),
    ]).length === 2,
  );
  for (const priorDefinition of [false, true]) {
    const statements: AstNode[] = [
      ...(priorDefinition
        ? [new AssignmentNode(range, register(), new ConstExpr(range, 5))]
        : []),
      new IfNode(
        range,
        new VarRefExpr(range, "condition"),
        new BlockNode(range, [
          new AssignmentNode(range, register(), new ConstExpr(range, 7)),
        ]),
      ),
      new ReturnNode(range, register()),
    ];
    new AstFixup().renameInputRegisters(statements, [{
      name: "input",
      storage: "r6",
      type: TypeInfo.integer(32),
    }], arch);
    const first = statements[0];
    const capturesInput = first instanceof AssignmentNode &&
      first.value instanceof VarRefExpr && first.value.name === "input";
    assert(
      priorDefinition
        ? "conditional writes retain a prior definition without recapturing the parameter"
        : "conditional writes initialize storage for the untouched input path",
      capturesInput !== priorDefinition,
    );
  }
}

{
  const r: [number, number] = [0x1000, 0x1004];
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [{ name: "r4", size: 32, offset: 0 }],
  });
  for (
    const [name, pointee, accessBits, expectArray, op = BinaryOperator.Add] of [
      ["opaque class", new TypeInfo("Device", 0), 32, false],
      ["partial integer", TypeInfo.integer(32), 8, false],
      ["complete integer", TypeInfo.integer(32), 32, true],
      ["subtraction", TypeInfo.integer(32), 32, false, BinaryOperator.Sub],
      ["mask", TypeInfo.integer(32), 32, false, BinaryOperator.And],
    ] as const
  ) {
    const copy = new AssignmentNode(
      r,
      new VarRefExpr(r, "r4"),
      new VarRefExpr(r, "object", TypeInfo.pointer(pointee)),
    );
    const store = new AssignmentNode(
      r,
      new MemExpr(
        r,
        new BinaryExpr(
          r,
          op,
          new VarRefExpr(r, "r4"),
          new ConstExpr(r, 4),
        ),
        TypeInfo.integer(accessBits),
      ),
      new ConstExpr(r, 7),
    );
    new AstFixup().propagateRegisterTemporaries([copy, store], arch);
    assert(
      `byte offsets become element indices only for a matching known pointee: ${name}`,
      expectArray
        ? store.target instanceof ArrayAccessExpr
        : store.target instanceof MemExpr,
    );
  }
}

// Saved loads must keep their original value across possibly aliasing stores.
{
  const fixup = new AstFixup();
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: ["x1", "x2", "x8", "x9"].map((name, index) => ({
      name,
      size: 64,
      offset: index * 64,
    })),
  });
  const reg = (name: string) => new VarRefExpr(r, name);
  const load = () => new MemExpr(r, reg("x1"));
  const savedLoad = () => new AssignmentNode(r, reg("x8"), load());
  const store = () => new AssignmentNode(r, load(), new ConstExpr(r, 9));
  const returnedRegister = (node: ReturnNode, name = "x8") =>
    node.expr instanceof VarRefExpr && node.expr.name === name;

  const lvalues = [
    ["dereference", load],
    ["possibly aliasing pointer", () => new MemExpr(r, reg("x2"))],
    [
      "unary dereference",
      () => new UnaryExpr(r, "*" as UnaryOperator, reg("x1")),
    ],
    [
      "array element",
      () => new ArrayAccessExpr(r, reg("x1"), new ConstExpr(r, 0)),
    ],
    ["member", () => new MemberAccessExpr(r, reg("x1"), "field")],
    ["named local", () => reg("local")],
    [
      "normalized local address",
      () =>
        new MemExpr(r, new UnaryExpr(r, UnaryOperator.AddressOf, reg("local"))),
    ],
  ] as const;
  for (const [name, target] of lvalues) {
    const definition = savedLoad();
    const result = new ReturnNode(r, reg("x8"));
    const statements = [
      definition,
      new AssignmentNode(r, target(), new ConstExpr(r, 9)),
      result,
    ];
    fixup.propagateRegisterTemporaries(statements, arch);
    assert(
      `saved load survives a store through ${name}`,
      returnedRegister(result) && statements.includes(definition),
    );
  }

  for (
    const memoryValue of [
      () => reg("local"),
      () => new ArrayAccessExpr(r, reg("x1"), new ConstExpr(r, 0)),
      () => new MemberAccessExpr(r, reg("x1"), "field"),
      () => new UnaryExpr(r, "*" as UnaryOperator, reg("x1")),
    ]
  ) {
    const definition = new AssignmentNode(r, reg("x8"), memoryValue());
    const result = new ReturnNode(r, reg("x8"));
    const statements = [definition, store(), result];
    fixup.propagateRegisterTemporaries(statements, arch);
    assert(
      `cached memory expression survives an aliasing store (${definition.value})`,
      returnedRegister(result) && statements.includes(definition),
    );
  }

  const computed = new AssignmentNode(
    r,
    reg("x8"),
    new BinaryExpr(r, BinaryOperator.Add, load(), new ConstExpr(r, 1)),
  );
  const copy = new AssignmentNode(r, reg("x9"), reg("x8"));
  const copyResult = new ReturnNode(r, reg("x9"));
  const copied = [computed, copy, store(), copyResult];
  fixup.propagateRegisterTemporaries(copied, arch);
  assert(
    "nested loads copied through registers survive aliasing stores",
    returnedRegister(copyResult, "x9") && copied.includes(copy),
  );

  const branchResult = new ReturnNode(r, reg("x8"));
  const branch = new IfNode(
    r,
    reg("condition"),
    new BlockNode(r, [store(), branchResult]),
  );
  const branchDefinition = savedLoad();
  const branched = [branchDefinition, branch];
  fixup.propagateRegisterTemporaries(branched, arch);
  assert(
    "stores inside a branch invalidate incoming cached loads",
    returnedRegister(branchResult) && branched.includes(branchDefinition),
  );

  const blockResult = new ReturnNode(r, reg("x8"));
  fixup.propagateRegisterTemporaries(
    [savedLoad(), new BlockNode(r, [store(), blockResult])],
    arch,
  );
  assert(
    "nested blocks honor store invalidation",
    returnedRegister(blockResult),
  );

  const catchResult = new ReturnNode(r, reg("x8"));
  const tryNode = new TryNode(
    r,
    new BlockNode(r, [store(), new ThrowNode(r, reg("error"))]),
    "error",
    new BlockNode(r, [catchResult]),
  );
  fixup.propagateRegisterTemporaries([savedLoad(), tryNode], arch);
  assert(
    "catch paths preserve loads saved before a storing try",
    returnedRegister(catchResult),
  );

  const fallthroughResult = new ReturnNode(r, reg("x8"));
  const switchNode = new SwitchNode(r, reg("tag"), [
    new SwitchCase(r, 1, new BlockNode(r, [store()])),
    new SwitchCase(r, 2, new BlockNode(r, [fallthroughResult])),
  ]);
  fixup.propagateRegisterTemporaries([savedLoad(), switchNode], arch);
  assert(
    "switch fallthrough preserves saved loads across case stores",
    returnedRegister(fallthroughResult),
  );

  for (const mode of ["direct", "dependent", "terminated"]) {
    const read = new ReturnNode(r, reg("x8"));
    const write = new AssignmentNode(
      r,
      reg(mode === "dependent" ? "x9" : "x8"),
      new ConstExpr(r, 7),
    );
    const first = new BlockNode(r, [write]);
    if (mode === "terminated") {
      first.statements.push(new ReturnNode(r, reg("x8")));
    }
    const cases = new SwitchNode(r, reg("tag"), [
      new SwitchCase(r, 1, first),
      new SwitchCase(r, 2, new BlockNode(r, [])),
      new SwitchCase(r, "default", new BlockNode(r, [read])),
    ]);
    const start = new AssignmentNode(
      r,
      reg("x8"),
      mode === "dependent" ? reg("x9") : new ConstExpr(r, 1),
    );
    fixup.propagateRegisterTemporaries([start, cases], arch);
    assert(
      "switch fallthrough register facts " + mode,
      mode === "terminated"
        ? read.expr instanceof ConstExpr && read.expr.value === 1
        : returnedRegister(read),
    );
  }

  for (const location of ["initializer", "body", "iteration"] as const) {
    const copy = new AssignmentNode(r, reg("x8"), reg("x9"));
    const clobber = new AssignmentNode(r, reg("x9"), new ConstExpr(r, 3));
    const repeated = new LoopNode(
      r,
      LoopType.For,
      location === "initializer" ? clobber : undefined,
      reg("x8"),
      location === "iteration" ? clobber : undefined,
      new BlockNode(r, location === "body" ? [clobber] : []),
    );
    fixup.propagateRegisterTemporaries([copy, repeated], arch);
    assert(
      "loop condition keeps a copy across source writes in " + location,
      repeated.condition instanceof VarRefExpr &&
        repeated.condition.name === "x8",
    );
    const definition = savedLoad();
    const loop = new LoopNode(
      r,
      LoopType.For,
      location === "initializer" ? store() : undefined,
      reg("x8"),
      location === "iteration" ? store() : undefined,
      new BlockNode(r, location === "body" ? [store()] : []),
    );
    const statements = [definition, loop];
    fixup.propagateRegisterTemporaries(statements, arch);
    assert(
      `loop conditions preserve saved loads when the ${location} stores`,
      loop.condition instanceof VarRefExpr && loop.condition.name === "x8" &&
        statements.includes(definition),
    );
  }

  const rhsStore = new AssignmentNode(r, load(), reg("x8"));
  fixup.propagateRegisterTemporaries([savedLoad(), rhsStore], arch);
  assert(
    "store RHS consumes cached values before the store invalidates them",
    rhsStore.value instanceof MemExpr,
  );

  const pointerLoad = new AssignmentNode(r, reg("x8"), load());
  const indirectStore = new AssignmentNode(
    r,
    new MemExpr(r, reg("x8")),
    new ConstExpr(r, 9),
  );
  const pointerResult = new ReturnNode(r, reg("x8"));
  fixup.propagateRegisterTemporaries([
    pointerLoad,
    indirectStore,
    pointerResult,
  ], arch);
  assert(
    "store addresses consume cached values before invalidation",
    indirectStore.target instanceof MemExpr &&
      indirectStore.target.expr instanceof MemExpr &&
      returnedRegister(pointerResult),
  );

  const arithmetic = new AssignmentNode(
    r,
    reg("x8"),
    new BinaryExpr(r, BinaryOperator.Add, reg("x1"), new ConstExpr(r, 1)),
  );
  const arithmeticResult = new ReturnNode(r, reg("x8"));
  fixup.propagateRegisterTemporaries(
    [arithmetic, store(), arithmeticResult],
    arch,
  );
  assert(
    "pure register arithmetic still propagates across stores",
    arithmeticResult.expr instanceof BinaryExpr,
  );

  const address = new AssignmentNode(
    r,
    reg("x8"),
    new UnaryExpr(r, UnaryOperator.AddressOf, reg("local")),
  );
  const addressResult = new ReturnNode(r, reg("x8"));
  fixup.propagateRegisterTemporaries([address, store(), addressResult], arch);
  assert(
    "taking a local address stays safe across stores",
    addressResult.expr instanceof UnaryExpr &&
      addressResult.expr.op === UnaryOperator.AddressOf,
  );

  const directStore = new AssignmentNode(
    r,
    new MemExpr(r, reg("x8")),
    new ConstExpr(r, 9),
  );
  fixup.propagateRegisterTemporaries([
    new AssignmentNode(
      r,
      reg("x8"),
      new UnaryExpr(r, UnaryOperator.AddressOf, reg("local")),
    ),
    directStore,
  ], arch);
  assert(
    "address temporaries still resolve store destinations",
    directStore.target instanceof VarRefExpr &&
      directStore.target.name === "local",
  );
}

const fixup = new AstFixup();
const stmts: any[] = [];
fixup.ensureReturn(stmts, 0x200);
const synthetic = stmts[0] as ReturnNode;
assert("ensureReturn inserts a return", synthetic.kind === AstKind.Return);
assert(
  "ensureReturn marks synthetic return",
  synthetic.expr instanceof CallExpr &&
    synthetic.expr.callKind === "unknown-value" &&
    synthetic.annotation === "undefined return value" &&
    (synthetic as any).synthetic === true &&
    (synthetic as any).confidence === "low" &&
    (synthetic as any).provenance.includes("unknown-return-value"),
);

const voidStmts: any[] = [];
fixup.ensureReturn(voidStmts, 0x204, new TypeInfo("void", 0));
const voidReturn = voidStmts[0] as ReturnNode;
assert(
  "ensureReturn does not invent a value for authoritative void",
  voidReturn.kind === AstKind.Return && voidReturn.expr === undefined,
);

const throwOnly = [
  new ThrowNode([0x208, 0x20c], new VarRefExpr([0x208, 0x20c], "error")),
];
fixup.ensureReturn(throwOnly, 0x20c);
assert(
  "ensureReturn does not append an unreachable return after throw",
  throwOnly.length === 1 && throwOnly[0].kind === AstKind.Throw,
);

const terminalSwitch = [
  new SwitchNode([0x210, 0x240], new VarRefExpr([0x210, 0x214], "tag"), [
    new SwitchCase(
      [0x220, 0x220],
      0,
      new BlockNode([0x220, 0x220], []),
    ),
    new SwitchCase(
      [0x220, 0x224],
      2,
      new BlockNode([0x220, 0x224], [
        new ReturnNode([0x220, 0x224], new ConstExpr([0x220, 0x224], 1)),
      ]),
    ),
    new SwitchCase(
      [0x230, 0x234],
      "default",
      new BlockNode([0x230, 0x234], [
        new ReturnNode([0x230, 0x234], new ConstExpr([0x230, 0x234], 0)),
      ]),
    ),
  ]),
];
fixup.ensureReturn(terminalSwitch, 0x240);
assert(
  "ensureReturn accepts exhaustive all-return switches",
  terminalSwitch.length === 1 && terminalSwitch[0].kind === AstKind.Switch,
);

const terminalTry = [
  new TryNode(
    [0x240, 0x260],
    new BlockNode([0x240, 0x248], [
      new ReturnNode([0x244, 0x248], new ConstExpr([0x244, 0x248], 1)),
    ]),
    "error",
    new BlockNode([0x250, 0x258], [
      new ThrowNode(
        [0x254, 0x258],
        new VarRefExpr([0x254, 0x258], "error"),
      ),
    ]),
  ),
];
fixup.ensureReturn(terminalTry, 0x260);
assert(
  "ensureReturn accepts fully terminating try/catch regions",
  terminalTry.length === 1 && terminalTry[0].kind === AstKind.Try,
);

const fallthroughCatch: AstNode[] = [
  new TryNode(
    [0x260, 0x280],
    new BlockNode([0x260, 0x268], [
      new ReturnNode([0x264, 0x268], new ConstExpr([0x264, 0x268], 1)),
    ]),
    "error",
    new BlockNode([0x270, 0x278], []),
  ),
];
fixup.ensureReturn(fallthroughCatch, 0x280);
assert(
  "ensureReturn retains a fallback for a fallthrough catch",
  fallthroughCatch.length === 2 &&
    fallthroughCatch[1].kind === AstKind.Return,
);

const bareReturn = new ReturnNode([0x300, 0x304]);
new PrologueEpilogueFilter().fixReturnExpression([bareReturn]);
assert(
  "return fixup marks defaulted return expression",
  bareReturn.expr instanceof CallExpr &&
    bareReturn.expr.callKind === "unknown-value" &&
    bareReturn.annotation === "undefined return value" &&
    (bareReturn as any).synthetic === true,
);

const authoritativeVoidReturn = new ReturnNode([0x304, 0x308]);
new PrologueEpilogueFilter().fixReturnExpression(
  [authoritativeVoidReturn],
  new TypeInfo("void", 0),
);
assert(
  "return fixup leaves authoritative void returns valueless",
  authoritativeVoidReturn.expr === undefined,
);

const fpReturnArch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "R0", reg: "x0" },
    { role_str: "F0", reg: "d0" },
  ],
  reg_info: [
    { type_str: "gpr", name: "x0", size: 64, offset: 0 },
    { type_str: "gpr", name: "w0", size: 32, offset: 0 },
    { type_str: "fpu", name: "s0", size: 32, offset: 0 },
    { type_str: "fpu", name: "d0", size: 64, offset: 0 },
  ],
});
for (
  const value of [
    new CallExpr([0x300, 0x304], "allocate", []),
    new MemExpr([0x300, 0x304], new VarRefExpr([0x300, 0x304], "p")),
  ]
) {
  const dst = new VarRefExpr([0x300, 0x304], "x0");
  const definition = new AssignmentNode(dst.addrRange, dst, value);
  const ret = new ReturnNode([0x308, 0x30c]);
  const body = [
    definition,
    new AssignmentNode(
      [0x304, 0x308],
      new MemExpr([0x304, 0x308], new VarRefExpr([0x304, 0x308], "p")),
      new ConstExpr([0x304, 0x308], 1),
    ),
    ret,
  ];
  new PrologueEpilogueFilter(fpReturnArch).fixReturnExpression(
    body,
    TypeInfo.integer(64),
    "x0",
  );
  assert(
    "a return cannot replay a load or call after a store",
    body[0] === definition && ret.expr instanceof VarRefExpr &&
      ret.expr.name === "x0",
  );
}
const fpResult = new AssignmentNode(
  [0x308, 0x30c],
  new VarRefExpr([0, 0], "s0"),
  new ConstExpr([0, 0], 7),
);
{
  const returned = new ReturnNode(
    [0x30c, 0x310],
    new VarRefExpr([0, 0], "d0", TypeInfo.float(64)),
  );
  const scalar = new ConstExpr([0, 0], 0xbfa00000);
  const write = new AssignmentNode(
    [0x308, 0x30c],
    new VarRefExpr([0, 0], "s0"),
    scalar,
  );
  fixup.propagateRegisterTemporaries([write, returned], fpReturnArch);
  assert(
    "a scalar FP lane keeps its literal through a wider view",
    returned.expr === scalar,
  );
}
const integerCallResult = new AssignmentNode(
  [0x30c, 0x310],
  new VarRefExpr([0, 0], "x0"),
  new ConstExpr([0, 0], 99),
);
const bareFloatReturn = new ReturnNode([0x310, 0x314]);
const fpReturnStatements = [fpResult, integerCallResult, bareFloatReturn];
new PrologueEpilogueFilter(fpReturnArch).fixReturnExpression(
  fpReturnStatements,
  new TypeInfo("jfloat", 32),
  "s0",
);
assert(
  "return fixup keeps function FP storage separate from integer call results",
  bareFloatReturn.expr === fpResult.value &&
    fpReturnStatements.length === 2 &&
    fpReturnStatements[0] === integerCallResult,
);

// A Swift payload can return unchanged in x0 while a different arm
// writes a constant. These exits are adjacent only in the flat AST.
for (
  const exit of [
    new ReturnNode([0x310, 0x314], integerCallResult.value),
    new GotoNode([0x310, 0x314], 0x380),
  ]
) {
  const otherReturn = new ReturnNode([0x314, 0x318]);
  const arms = [integerCallResult, exit, otherReturn];
  new PrologueEpilogueFilter(fpReturnArch).fixReturnExpression(
    arms,
    new TypeInfo("Int", 64),
    "x0",
  );
  assert(
    "return fixup cannot reuse a definition across another arm's exit",
    arms.length === 3 && otherReturn.expr instanceof VarRefExpr &&
      otherReturn.expr.name === "x0",
  );
}

const conditionalArg = new ConditionalExpr(
  [0x400, 0x404],
  new BinaryExpr(
    [0x400, 0x404],
    BinaryOperator.Gt,
    new VarRefExpr([0, 0], "argc"),
    new ConstExpr([0, 0], 1),
  ),
  new VarRefExpr([0, 0], "argv[1]"),
  new ConstExpr([0, 0], "World"),
);
const call = new CallExpr([0x400, 0x404], "printf", [
  conditionalArg,
  new VarRefExpr([0, 0], "arg"),
]);
const callStmt = new ExprStmtNode([0x400, 0x404], call);
const callStmts: any[] = [callStmt];

fixup.ensureLocalDeclarations(callStmts, new Map());
assert(
  "ast fixups do not rewrite conditional call arguments",
  callStmts[0] === callStmt &&
    call.args.length === 2 &&
    call.args[0] === conditionalArg &&
    call.args[1] instanceof VarRefExpr,
);

const parameterRef = new ExprStmtNode(
  [0, 1],
  new CallExpr([0, 1], "puts", [new VarRefExpr([0, 0], "s")]),
);
const parameterLocals = new Map([["frame:rbp:8", "s"]]);
const parameterStmts: any[] = [parameterRef];
fixup.ensureLocalDeclarations(
  parameterStmts,
  parameterLocals,
  undefined,
  new Set(["s"]),
);
assert(
  "local declarations never duplicate function parameters",
  parameterStmts.length === 1 && parameterStmts[0] === parameterRef,
);

const autoLocalStmts: any[] = [
  new ReturnNode([0, 1], new VarRefExpr([0, 0], "var_18h")),
];
fixup.ensureLocalDeclarations(
  autoLocalStmts,
  new Map([["frame:fp:-24", "var_18h"]]),
  () => TypeInfo.integer(64),
);
assert(
  "auto-named afvj width locals retain weak type provenance",
  autoLocalStmts[0] instanceof VariableDeclNode &&
    (autoLocalStmts[0] as any).weakType === true,
);

// r2 spells same-offset kind clashes and duplicates as `var_bp_8h`,
// `var_sp_8h`, `var_0h_2`; those are auto names with the same weak width.
for (const name of ["var_bp_8h", "var_sp_10h", "var_0h_2", "arg_20h"]) {
  const stmts: any[] = [new ReturnNode([0, 1], new VarRefExpr([0, 0], name))];
  fixup.ensureLocalDeclarations(
    stmts,
    new Map([["frame:fp:-8", name]]),
    () => TypeInfo.integer(64),
  );
  assert(
    `auto-named ${name} width local retains weak type provenance`,
    stmts[0] instanceof VariableDeclNode && (stmts[0] as any).weakType === true,
  );
}

const namedLocalStmts: any[] = [
  new ReturnNode([0, 1], new VarRefExpr([0, 0], "count")),
];
fixup.ensureLocalDeclarations(
  namedLocalStmts,
  new Map([["frame:fp:-32", "count"]]),
  () => TypeInfo.integer(64),
);
assert(
  "named afvj width locals remain authoritative",
  namedLocalStmts[0] instanceof VariableDeclNode &&
    !(namedLocalStmts[0] as any).weakType,
);

const registerStmts: any[] = [
  new AssignmentNode(
    [0x500, 0x504],
    new VarRefExpr([0, 0], "x9", TypeInfo.integer(64)),
    new ConstExpr([0, 0], 1),
  ),
  new ReturnNode([0x504, 0x508], new VarRefExpr([0, 0], "x9")),
];
const registerArch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [{ name: "x9", size: 64, offset: 0 }],
});
fixup.ensureRegisterDeclarations(registerStmts, new Set(), registerArch);
assert(
  "surviving register temporaries are declared",
  registerStmts[0].kind === AstKind.VariableDecl &&
    registerStmts[0].name === "x9" &&
    registerStmts[0].typeInfo.name === "int64_t",
);

{
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "PC", reg: "pc" }],
    reg_info: [
      { name: "r2", size: 32, offset: 0 },
      { name: "r4", size: 32, offset: 32 },
      { name: "pc", size: 32, offset: 64 },
    ],
  });
  for (const join of [8, 12]) {
    const test = new IfNode(
      [0, 4],
      new VarRefExpr(r, "cond"),
      new BlockNode(r, [new GotoNode([0, 4], join)]),
    );
    const copy = new AssignmentNode(
      [4, 8],
      new VarRefExpr(r, "r4"),
      new VarRefExpr(r, "param1"),
    );
    const ret = new ReturnNode([12, 16], new VarRefExpr(r, "r4"));
    fixup.propagateParameterCopies([test, copy, ret], arch, [{
      name: "param1",
    }]);
    assert(
      "a branch to " + join + " bypasses the parameter copy before the return",
      ret.expr instanceof VarRefExpr && ret.expr.name === "r4",
    );
  }
  const parameterCopy = new AssignmentNode(
    r,
    new VarRefExpr(r, "r4"),
    new VarRefExpr(r, "param1"),
  );
  const iteratorLoad = new AssignmentNode(
    r,
    new VarRefExpr(r, "r2"),
    new MemberAccessExpr(r, new VarRefExpr(r, "r4"), "length"),
  );
  const loop = new LoopNode(
    r,
    LoopType.For,
    undefined,
    new ConstExpr(r, 1),
    new BlockNode(r, [iteratorLoad]),
    new BlockNode(r, []),
  );
  fixup.propagateParameterCopies(
    [parameterCopy, loop],
    arch,
    [{ name: "param0" }, { name: "param1" }],
  );
  const object = (iteratorLoad.value as MemberAccessExpr).object;
  assert(
    "parameter copies propagate into loop iteration sequences",
    object instanceof VarRefExpr && object.name === "param1",
  );

  for (const inIterator of [false, true]) {
    const ref = (name: string) => new VarRefExpr(r, name);
    const copy = new AssignmentNode(r, ref("r2"), ref("param0"));
    const conditional = new LoopNode(
      r,
      LoopType.For,
      parameterCopy,
      ref("run"),
      inIterator ? copy : undefined,
      new BlockNode(r, inIterator ? [] : [copy]),
    );
    const result = new BinaryExpr(r, BinaryOperator.Add, ref("r2"), ref("r4"));
    fixup.propagateParameterCopies(
      [conditional, new ReturnNode(r, result)],
      arch,
      [{ name: "param0" }, { name: "param1" }],
    );
    assert(
      `only the initializer copy survives a skipped ${
        inIterator ? "iterator" : "body"
      }`,
      result.left instanceof VarRefExpr && result.left.name === "r2" &&
        result.right instanceof VarRefExpr && result.right.name === "param1",
    );
  }

  const stop = new IfNode(
    r,
    new VarRefExpr(r, "stop"),
    new BlockNode(r, [new BreakNode(r)]),
  );
  const postTest = new LoopNode(
    r,
    LoopType.DoWhile,
    undefined,
    new VarRefExpr(r, "again"),
    undefined,
    new BlockNode(r, [stop, parameterCopy]),
  );
  const after = new ReturnNode(r, new VarRefExpr(r, "r4"));
  fixup.propagateParameterCopies([postTest, after], arch, [{ name: "param1" }]);
  assert(
    "an early break can skip a copy even in a do-while loop",
    after.expr instanceof VarRefExpr && after.expr.name === "r4",
  );
}

// A self-referential register definition describes the old register value.
// Forwarding it into a later use would re-evaluate it against the new value:
// `r7 = r7.prop; env[3] = r7.prop` is not equivalent to `env[3] = r7`.
{
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "r2", size: 32 },
      { name: "r7", size: 32 },
    ],
  });
  const memberLoad = new AssignmentNode(
    r,
    new VarRefExpr(r, "r7"),
    new MemberAccessExpr(r, new VarRefExpr(r, "r7"), "hasOwnProperty"),
  );
  const store = new AssignmentNode(
    r,
    new ArrayAccessExpr(r, new VarRefExpr(r, "r2"), new ConstExpr(r, 3)),
    new VarRefExpr(r, "r7"),
  );
  const statements = [memberLoad, store];
  fixup.propagateRegisterTemporaries(statements, arch);
  assert(
    "self-referential register values are not forwarded",
    store.value instanceof VarRefExpr && store.value.name === "r7",
  );
}

// Forwarded expressions also depend on every register they read. Reassigning
// one of those inputs must invalidate the cached expression.
{
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "r0", size: 32 },
      { name: "r9", size: 32 },
      { name: "r10", size: 32 },
    ],
  });
  const saveCallee = new AssignmentNode(
    r,
    new VarRefExpr(r, "r10"),
    new MemberAccessExpr(r, new VarRefExpr(r, "r0"), "concat"),
  );
  const clobberInput = new AssignmentNode(
    r,
    new VarRefExpr(r, "r0"),
    new ConstExpr(r, "__d"),
  );
  const invoke = new CallExpr(r, "r10", []);
  invoke.callee = new VarRefExpr(r, "r10");
  const useCallee = new AssignmentNode(r, new VarRefExpr(r, "r9"), invoke);
  const statements = [saveCallee, clobberInput, useCallee];
  fixup.propagateRegisterTemporaries(statements, arch);
  assert(
    "register clobbers invalidate dependent forwarded expressions",
    invoke.callee instanceof VarRefExpr && invoke.callee.name === "r10" &&
      statements.includes(saveCallee),
  );
}

// -- use-before-def elimination ----------------------------------------------
{
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
    reg_info: [
      { name: "x0", size: 64 },
      { name: "x19", size: 64 },
      { name: "x20", size: 64 },
      { name: "x21", size: 64 },
      { name: "sp", size: 64 },
    ],
  });
  const filter = new PrologueEpilogueFilter(arch);
  const remove = (stmts: any[]) =>
    (filter as any).removeDeadHoistedInitializers(stmts);

  // A dead csel hoisted above its inputs' definitions: `arg` is never read and
  // reads x21/x19 before they are defined -> a mis-recovered artifact.
  const deadHoisted = new AssignmentNode(
    r,
    new VarRefExpr(r, "arg"),
    new ConditionalExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.And,
        new VarRefExpr(r, "x21"),
        new ConstExpr(r, 1),
      ) as any,
      new VarRefExpr(r, "x19"),
      new VarRefExpr(r, "x19"),
    ),
  );
  const defineX21 = new AssignmentNode(
    r,
    new VarRefExpr(r, "x21"),
    new ConstExpr(r, 123),
  );
  const useX21 = new ReturnNode(r, new VarRefExpr(r, "x21"));
  {
    const stmts: any[] = [deadHoisted, defineX21, useX21];
    remove(stmts);
    assert(
      "dead statement reading an undefined register is dropped",
      stmts.length === 2 && stmts[0] === defineX21,
    );
  }

  // A dead copy of an argument register is NOT use-before-def (args are live
  // on entry), so this pass leaves it for the ordinary dead-store sweep.
  {
    const argCopy = new AssignmentNode(
      r,
      new VarRefExpr(r, "keep"),
      new VarRefExpr(r, "x0"),
    );
    const stmts: any[] = [argCopy];
    remove(stmts);
    assert(
      "dead copy of an argument register is preserved here",
      stmts.length === 1,
    );
  }

  // A dead computation over an already-defined register stays as evidence.
  {
    const defX20 = new AssignmentNode(
      r,
      new VarRefExpr(r, "x20"),
      new ConstExpr(r, 5),
    );
    const deadOverDefined = new AssignmentNode(
      r,
      new VarRefExpr(r, "dead"),
      new BinaryExpr(
        r,
        BinaryOperator.And,
        new VarRefExpr(r, "x20"),
        new ConstExpr(r, 1),
      ) as any,
    );
    const stmts: any[] = [defX20, deadOverDefined];
    remove(stmts);
    assert(
      "dead computation over a defined register is kept",
      stmts.length === 2,
    );
  }
}

// -- Swift @State accessor connection ----------------------------------------
{
  const r: [number, number] = [0, 0];
  const selfField = () =>
    new MemberAccessExpr(r, new VarRefExpr(r, "self"), "_password");
  const getter = () =>
    new CallExpr(r, "sym.imp.SwiftUI.State.wrappedValue_...g_", []);

  // `q0 = self._password` then `if (getter() == x)` -> `if (self.password == x)`
  const cond = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    getter(),
    new VarRefExpr(r, "x22"),
  );
  const stmts: any[] = [
    new VariableDeclNode(r, "q0", { name: "int128_t" } as any, selfField()),
    new IfNode(r, cond, new BlockNode(r, [])),
  ];
  resolveSwiftPropertyAccessors(stmts);
  assert(
    "getter connects to the preceding self.field (underscore dropped)",
    cond.left instanceof MemberAccessExpr &&
      (cond.left as MemberAccessExpr).member === "password" &&
      ((cond.left as MemberAccessExpr).object as VarRefExpr).name === "self",
  );

  const nested = new ReturnNode(r, getter());
  resolveSwiftPropertyAccessors([
    new VariableDeclNode(r, "q0", TypeInfo.integer(128), selfField()),
    new IfNode(r, new VarRefExpr(r, "choice"), new BlockNode(r, [nested])),
  ]);
  assert(
    "an outer field copy does not identify a nested getter",
    nested.expr instanceof CallExpr,
  );
  const two = new CallExpr(r, "consume", [getter(), getter()]);
  resolveSwiftPropertyAccessors([
    new VariableDeclNode(r, "q0", TypeInfo.integer(128), selfField()),
    new ExprStmtNode(r, two),
  ]);
  assert(
    "one field copy cannot identify two getters",
    two.args.every((arg) => arg instanceof CallExpr),
  );

  const canonical = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    new CallExpr(r, "SwiftUI.State.wrappedValue.getter", []),
    new ConstExpr(r, 0),
  );
  resolveSwiftPropertyAccessors([
    new VariableDeclNode(r, "q0", { name: "int128_t" } as any, selfField()),
    new IfNode(r, canonical, new BlockNode(r, [])),
  ]);
  assert(
    "resolved thunk accessor names retain Swift property recovery",
    canonical.left instanceof MemberAccessExpr &&
      canonical.left.member === "password",
  );
  const lone = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    getter(),
    new VarRefExpr(r, "x"),
  );
  const stmts2: any[] = [new IfNode(r, lone, new BlockNode(r, []))];
  resolveSwiftPropertyAccessors(stmts2);
  assert(
    "getter with no field source stays a call",
    lone.left.kind === AstKind.Call,
  );

  // Indirect result: `x8 = &var_20h; getter(); x20 = var_28h; x2 = var_20h;
  // if ((x2 == K1) && (x20 == K2)) ...; compare(K1, K2, var_20h, var_28h, 0)`
  // binds the slot pair to the field: the two-word compare becomes
  // `self.password == "password123"` and the (lo, hi) argument pair the field.
  const packed = (text: string): bigint => {
    let value = 0n;
    for (let i = 0; i < text.length; i++) {
      value |= BigInt(text.charCodeAt(i)) << BigInt(i * 8);
    }
    return value;
  };
  const k1 = packed("password");
  const k2 = packed("123") | (BigInt(0xe0 | 11) << 56n);
  const indirect = {
    register: "x8",
    nextWord: (slot: string) => slot === "var_20h" ? "var_28h" : undefined,
  };
  const wordCompare = new IfNode(
    r,
    new BinaryExpr(
      r,
      BinaryOperator.LogAnd,
      new BinaryExpr(
        r,
        BinaryOperator.Eq,
        new VarRefExpr(r, "x2"),
        new VarRefExpr(r, "x22"),
      ),
      new BinaryExpr(
        r,
        BinaryOperator.Eq,
        new VarRefExpr(r, "x20"),
        new VarRefExpr(r, "x21"),
      ),
    ),
    new BlockNode(r, []),
  );
  const slowCompare = new CallExpr(r, "stringCompare", [
    new ConstExpr(r, k1 as any),
    new ConstExpr(r, k2 as any),
    new VarRefExpr(r, "var_20h"),
    new VarRefExpr(r, "var_28h"),
    new ConstExpr(r, 0),
  ]);
  const setter = new CallExpr(r, "sym.imp.SwiftUI.State.wrappedValue_...s_", [
    new UnaryExpr(r, UnaryOperator.AddressOf, new VarRefExpr(r, "var_20h")),
  ]);
  const afterSetter = new AssignmentNode(
    r,
    new VarRefExpr(r, "x3"),
    new VarRefExpr(r, "var_20h"),
  );
  const stmts3: any[] = [
    new AssignmentNode(
      r,
      new VarRefExpr(r, "x21"),
      new ConstExpr(r, k2 as any),
    ),
    new AssignmentNode(
      r,
      new VarRefExpr(r, "x22"),
      new ConstExpr(r, k1 as any),
    ),
    new VariableDeclNode(r, "q0", { name: "int128_t" } as any, selfField()),
    new AssignmentNode(
      r,
      new VarRefExpr(r, "x8"),
      new UnaryExpr(r, UnaryOperator.AddressOf, new VarRefExpr(r, "var_20h")),
    ),
    new ExprStmtNode(r, getter()),
    new AssignmentNode(
      r,
      new VarRefExpr(r, "x20"),
      new VarRefExpr(r, "var_28h"),
    ),
    new AssignmentNode(
      r,
      new VarRefExpr(r, "x2"),
      new VarRefExpr(r, "var_20h"),
    ),
    wordCompare,
    new AssignmentNode(r, new VarRefExpr(r, "x0"), slowCompare),
    new ExprStmtNode(r, setter), // the slot's address escapes: binding ends
    afterSetter,
  ];
  resolveSwiftPropertyAccessors(stmts3, indirect);
  assert(
    "indirect getter: address setup and bare call are removed",
    stmts3.length === 9 &&
      !stmts3.some((s) =>
        s.kind === AstKind.ExprStmt &&
        (s as ExprStmtNode).expr.kind === AstKind.Call &&
        /g_$/.test(String(((s as ExprStmtNode).expr as CallExpr).func))
      ) &&
      !stmts3.some((s) =>
        s.kind === AstKind.Assignment &&
        ((s as AssignmentNode).target as VarRefExpr).name === "x8"
      ),
  );
  const folded = wordCompare.condition as BinaryExpr;
  assert(
    "indirect getter: two-word compare folds to self.field == literal",
    folded.op === BinaryOperator.Eq &&
      folded.left instanceof MemberAccessExpr &&
      (folded.left as MemberAccessExpr).member === "password" &&
      folded.right instanceof ConstExpr &&
      (folded.right as ConstExpr).value === "password123",
  );
  assert(
    "indirect getter: (lo, hi) argument pair becomes the field",
    slowCompare.args.length === 4 &&
      slowCompare.args[2] instanceof MemberAccessExpr &&
      (slowCompare.args[2] as MemberAccessExpr).member === "password",
  );
  assert(
    "indirect getter: word copies into registers stay raw for dead-code removal",
    (stmts3[3] as AssignmentNode).value instanceof VarRefExpr &&
      ((stmts3[3] as AssignmentNode).value as VarRefExpr).name === "var_28h",
  );
  assert(
    "indirect getter: a read after the slot's address escapes is not the field",
    afterSetter.value instanceof VarRefExpr &&
      (afterSetter.value as VarRefExpr).name === "var_20h",
  );
}

// -- parameter-copy propagation stops at call clobbers -----------------------
{
  const r: [number, number] = [0, 0];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x0" }],
    reg_info: [
      { name: "x0", size: 64 },
      { name: "x19", size: 64 },
      { name: "x21", size: 64 },
    ],
  });
  // x19 = x0 (entry: x0 holds the parameter)  -> a use of x19 becomes `p0`.
  // foo()                                     -> clobbers x0 (caller-saved).
  // x21 = x0 (post-call: x0 is foo's result)  -> a use of x21 stays `x21`.
  const useX19 = new ReturnNode(r, new VarRefExpr(r, "x19"));
  const useX21 = new ReturnNode(r, new VarRefExpr(r, "x21"));
  const stmts: AstNode[] = [
    new AssignmentNode(r, new VarRefExpr(r, "x19"), new VarRefExpr(r, "x0")),
    useX19,
    new ExprStmtNode(r, new CallExpr(r, "foo", [])),
    new AssignmentNode(r, new VarRefExpr(r, "x21"), new VarRefExpr(r, "x0")),
    useX21,
  ];
  new AstFixup().propagateParameterCopies(stmts, arch, [{ name: "p0" }]);
  assert(
    "callee-saved copy before any call resolves to the parameter",
    (useX19.expr as VarRefExpr).name === "p0",
  );
  assert(
    "arg-register copy after a call is NOT the parameter (x0 was clobbered)",
    (useX21.expr as VarRefExpr).name === "x21",
  );

  // A later call setup can reload x0 from the saved parameter. The call still
  // clobbers that temporary mapping, so its result must not become `p0`.
  const useReloadedResult = new ReturnNode(r, new VarRefExpr(r, "x21"));
  const secondCall = new CallExpr(r, "second", [new VarRefExpr(r, "x0")]);
  const reloaded: AstNode[] = [
    new AssignmentNode(r, new VarRefExpr(r, "x19"), new VarRefExpr(r, "x0")),
    new ExprStmtNode(r, new CallExpr(r, "first", [])),
    new AssignmentNode(r, new VarRefExpr(r, "x0"), new VarRefExpr(r, "x19")),
    new ExprStmtNode(r, secondCall),
    new AssignmentNode(r, new VarRefExpr(r, "x21"), new VarRefExpr(r, "x0")),
    useReloadedResult,
  ];
  new AstFixup().propagateParameterCopies(reloaded, arch, [{ name: "p0" }]);
  assert(
    "a call kills a reloaded parameter mapping in its result register",
    (secondCall.args[0] as VarRefExpr).name === "p0" &&
      (useReloadedResult.expr as VarRefExpr).name === "x21",
  );

  const floatArch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x0" }],
    reg_info: [
      { name: "x0", size: 64 },
      { name: "s0", size: 32 },
    ],
  });
  const floatUse = new ReturnNode(r, new VarRefExpr(r, "s0"));
  new AstFixup().renameInputRegisters(
    [floatUse],
    [{ name: "value", storage: "s0" }],
    floatArch,
  );
  assert(
    "explicit parameter storage maps FP-register inputs by name",
    (floatUse.expr as VarRefExpr).name === "value",
  );

  const floatCall = new CallExpr(r, "produce_float", []);
  floatCall.returnStorage = "s0";
  const postCallFloatUse = new ReturnNode(r, new VarRefExpr(r, "s0"));
  new AstFixup().renameInputRegisters(
    [new ExprStmtNode(r, floatCall), postCallFloatUse],
    [{ name: "value", storage: "s0" }],
    floatArch,
  );
  assert(
    "an FP call result is not renamed to the incoming FP parameter",
    (postCallFloatUse.expr as VarRefExpr).name === "s0",
  );
}

// -- Swift small-string call argument folding --------------------------------
{
  const r: [number, number] = [0, 0];
  // Text.Storage(19279 /* "OK" */, <0xE2 discriminator>) -> Text.Storage("OK")
  // Keep the complete 64-bit machine word exact, as IR immediates do.
  const disc = -2161727821137838080n; // 0xE200000000000000 as signed
  const call = new CallExpr(r, "SwiftUI.Text.Storage", [
    new ConstExpr(r, 19279),
    new ConstExpr(r, disc as any),
  ]);
  const stmts: any[] = [new ExprStmtNode(r, call)];
  foldSwiftSmallStringArgs(stmts);
  assert(
    "small-string (payload, discriminator) pair folds to one arg",
    call.args.length === 1,
  );
  assert(
    "the folded arg carries the decoded string",
    (call.args[0] as any).asciiComment === "OK",
  );
  const unsafeWords = new CallExpr(r, "SwiftUI.Text.Storage", [
    new ConstExpr(r, 19279),
    new ConstExpr(r, Number(disc)),
  ]);
  foldSwiftSmallStringArgs([new ExprStmtNode(r, unsafeWords)]);
  assert(
    "unsafe Number words remain separate call arguments",
    unsafeWords.args.length === 2 &&
      (unsafeWords.args[0] as any).asciiComment === undefined,
  );

  // A literal longer than 8 bytes spans both words: the payload word holds
  // the first 8 bytes, the discriminator word the tail plus 0xE0|len.
  const packedTail = (text: string): bigint => {
    let value = 0n;
    for (let i = 0; i < text.length; i++) {
      value |= BigInt(text.charCodeAt(i)) << BigInt(i * 8);
    }
    return value;
  };
  const long = new CallExpr(r, "stringCompare", [
    new ConstExpr(r, packedTail("password") as any),
    new ConstExpr(r, (packedTail("123") | (BigInt(0xeb) << 56n)) as any),
    new VarRefExpr(r, "other"),
  ]);
  foldSwiftSmallStringArgs([new ExprStmtNode(r, long)]);
  assert(
    "a two-word small-string literal folds to one arg",
    long.args.length === 2 &&
      (long.args[0] as any).asciiComment === "password123",
  );

  // A plain two-int call is left untouched (no discriminator).
  const plain = new CallExpr(r, "foo", [
    new ConstExpr(r, 1),
    new ConstExpr(r, 2),
  ]);
  foldSwiftSmallStringArgs([new ExprStmtNode(r, plain)]);
  assert("non-string args are untouched", plain.args.length === 2);
}

// -- constant self-update folding --------------------------------------------
{
  const r: [number, number] = [0, 0];
  // int w8 = 100; w8 = (argc * w8)  ->  int w8 = (argc * 100)
  const decl = new VariableDeclNode(
    r,
    "w8",
    { name: "int32_t" } as any,
    new ConstExpr(r, 100),
  );
  const update = new AssignmentNode(
    r,
    new VarRefExpr(r, "w8"),
    new BinaryExpr(
      r,
      BinaryOperator.Mul,
      new VarRefExpr(r, "argc"),
      new VarRefExpr(r, "w8"),
    ),
  );
  const stmts: any[] = [decl, update];
  new AstFixup().foldClosedRegisterUses(stmts);
  assert("self-update collapses to one decl", stmts.length === 1);
  const init = (stmts[0] as VariableDeclNode).initializer as BinaryExpr;
  assert(
    "the constant is folded into the update",
    init?.kind === AstKind.Binary && (init.right as ConstExpr).value === 100,
  );

  // A non-self-update (does not read w8) is left as two statements.
  const decl2 = new VariableDeclNode(
    r,
    "w8",
    { name: "int32_t" } as any,
    new ConstExpr(r, 100),
  );
  const plain = new AssignmentNode(
    r,
    new VarRefExpr(r, "w8"),
    new VarRefExpr(r, "argc"),
  );
  const stmts2: any[] = [decl2, plain];
  new AstFixup().foldClosedRegisterUses(stmts2);
  assert("non-self-update is not folded", stmts2.length === 2);
}

// removeUnreachableTrailingReturns drops a trailing return only when the
// preceding statement returns on every path, and never a label target.
{
  const f = new AstFixup();
  const mkRet = (v: number) => new ReturnNode([0, 1], new ConstExpr([0, 1], v));

  // if/else where both arms return -> trailing return is unreachable.
  const ifBoth = new IfNode(
    [0, 1],
    new ConstExpr([0, 1], 1),
    new BlockNode([0, 1], [mkRet(1)]),
    new BlockNode([0, 1], [mkRet(2)]),
  );
  const list1: any[] = [ifBoth, mkRet(0)];
  f.removeUnreachableTrailingReturns(list1);
  assert(
    "drops trailing return after an all-paths-return if/else",
    list1.length === 1 && list1[0] === ifBoth,
  );

  // if without else does not terminate all paths -> keep the trailing return.
  const ifNoElse = new IfNode(
    [0, 1],
    new ConstExpr([0, 1], 1),
    new BlockNode([0, 1], [mkRet(1)]),
  );
  const list2: any[] = [ifNoElse, mkRet(0)];
  f.removeUnreachableTrailingReturns(list2);
  assert(
    "keeps trailing return when the if has no else",
    list2.length === 2,
  );

  // A label before the trailing return marks it reachable via a jump.
  const list3: any[] = [ifBoth, new LabelNode([0, 1], "L0"), mkRet(0)];
  f.removeUnreachableTrailingReturns(list3);
  assert(
    "keeps a trailing return guarded by a label",
    list3.length === 3,
  );
}

// An initializer must not read the local being introduced: the RHS here is
// incoming machine state, not a previously initialized C local.
{
  const r: [number, number] = [0, 4];
  const decl = new VariableDeclNode(r, "lp", TypeInfo.integer(32));
  const selfRead = new AssignmentNode(
    r,
    new VarRefExpr(r, "lp"),
    new MemExpr(r, new VarRefExpr(r, "lp")),
  );
  const statements: AstNode[] = [decl, selfRead];
  new AstFixup().mergeDeclarationsWithFirstAssignment(statements);
  assert(
    "a self-referential incoming-register read is never merged into its declaration",
    statements.length === 2 && decl.initializer === undefined,
  );
  const initialized = new VariableDeclNode(
    r,
    "next_lp",
    TypeInfo.integer(32),
  );
  const fromInput = new AssignmentNode(
    r,
    new VarRefExpr(r, "next_lp"),
    new MemExpr(r, new VarRefExpr(r, "incoming_lp")),
  );
  const same = new AssignmentNode(
    r,
    new VarRefExpr(r, "next_lp"),
    new VarRefExpr(r, "next_lp"),
  );
  const safe: AstNode[] = [initialized, new BlockNode(r, [same]), fromInput];
  new AstFixup().mergeDeclarationsWithFirstAssignment(safe);
  assert(
    "an assignment from a distinct input merges safely into its local declaration",
    safe.length === 2 && safe[0] instanceof BlockNode &&
      safe[0].statements.length === 0 && safe[1] === initialized &&
      initialized.initializer === fromInput.value,
  );
}

{
  const r: [number, number] = [0, 4];
  const local = (name: string) =>
    new VariableDeclNode(r, name, TypeInfo.integer(32));
  const a = local("a");
  const b = local("b");
  const c = local("c");
  const first = new AssignmentNode(
    r,
    new VarRefExpr(r, "b"),
    new VarRefExpr(r, "a"),
  );
  const second = new AssignmentNode(
    r,
    new VarRefExpr(r, "a"),
    new ConstExpr(r, 1),
  );
  const use = new BlockNode(r, [new ReturnNode(r, new VarRefExpr(r, "c"))]);
  const last = new AssignmentNode(
    r,
    new VarRefExpr(r, "c"),
    new ConstExpr(r, 2),
  );
  const list: AstNode[] = [a, b, c, local("unused"), first, second, use, last];
  const fixup = new AstFixup();
  fixup.pruneUnusedDeclarations(list);
  fixup.mergeDeclarationsWithFirstAssignment(list);
  assert(
    "declaration merging respects earlier reads in other initializers and nested blocks",
    list.length === 6 && list[0] === a && list[1] === c &&
      list[2] === b && b.initializer === first.value && list[3] === second &&
      list[4] === use && list[5] === last,
  );
}

{
  const range: [number, number] = [4, 8];
  const sp = new VarRefExpr(range, "top");
  const frame = new BinaryExpr(
    range,
    BinaryOperator.Sub,
    sp,
    new ConstExpr(range, 16),
  );
  const address = (offset: number) =>
    new BinaryExpr(
      range,
      BinaryOperator.Add,
      frame,
      new ConstExpr(range, offset),
    );
  const cleanup = new PrologueEpilogueFilter(
    ArchModel.fromRegisterProfile({
      alias_info: [{ role_str: "SP", reg: "top" }],
      reg_info: [{ name: "top", size: 64 }],
    }),
  );
  const setup = new AssignmentNode(range, sp, frame);
  const uses = [setup, new ReturnNode(range, address(8))];
  cleanup.removeUnusedFrame(uses);
  assert(
    "the frame remains while a raw stack address escapes",
    uses.length === 2,
  );
  uses.pop();
  cleanup.removeUnusedFrame(uses);
  assert("unobserved stack updates disappear", !uses.length);
  const load = new MemExpr(range, address(8), TypeInfo.integer(8));
  const outside = address(16);
  const call = new CallExpr(range, "consume", [load, outside, address(8)]);
  const names = new AstFixup().resolveStackAddresses(
    [new ExprStmtNode(range, call)],
    ArchModel.fromRegisterProfile({
      alias_info: [{ role_str: "SP", reg: "top" }],
      reg_info: [{ name: "top", size: 64 }],
    }),
    [8, 16].map((offset) => ({
      kind: "local",
      name: "slot" + offset,
      storage: { kind: "stack", base: "top", baseRole: "stack", offset },
      source: "afvj",
      confidence: "high",
    })),
    { sp: -16, fp: undefined, saves: new Map() },
  );
  assert(
    "frame address rewrite reports each new local once",
    names.size === 1 && names.has("slot8"),
  );
  assert(
    "a typed read and the first address beyond the frame survive",
    call.args[0] === load && load.typeInfo?.size === 8 &&
      load.expr instanceof UnaryExpr &&
      load.expr.op === UnaryOperator.AddressOf && call.args[1] === outside &&
      call.args[2] instanceof UnaryExpr,
  );
}

{
  const arch = ArchModel.fromRegisterProfile({ alias_info: [], reg_info: [] });
  const r: [number, number] = [4, 8];
  const local = () => new VarRefExpr(r, "value");
  const write = () => new AssignmentNode(r, local(), new ConstExpr(r, 1));
  const check = (other?: AstNode) =>
    unassignedLocalReads(
      new BlockNode(r, [
        new VariableDeclNode(r, "value", TypeInfo.integer(32)),
        new IfNode(
          r,
          new VarRefExpr(r, "flag"),
          new BlockNode(r, [write()]),
          other ? new BlockNode(r, [other]) : undefined,
        ),
        new ReturnNode(r, local()),
      ]),
      arch,
    );
  const element = (i: number) =>
    new ArrayAccessExpr(r, local(), new ConstExpr(r, i));
  const store = (i: number) =>
    new AssignmentNode(r, element(i), new ConstExpr(r, 42));
  const arrayReads = (...stmts: AstNode[]) =>
    unassignedLocalReads(
      new BlockNode(r, [
        new VariableDeclNode(
          r,
          "value",
          TypeInfo.array(TypeInfo.integer(32), 2),
        ),
        ...stmts,
      ]),
      arch,
    );
  assert(
    "full array writes initialize the local",
    !arrayReads(store(0), store(1), new ReturnNode(r, element(1))).size,
  );
  assert(
    "duplicate stores leave an element uninitialized",
    arrayReads(store(0), store(0), new ReturnNode(r, element(1))).has(4),
  );
  assert(
    "the RHS reads the old element",
    arrayReads(new AssignmentNode(r, element(0), element(0))).has(4),
  );
  assert("one missing assignment reaches the read", check().has(4));
  assert(
    "both definitions and an exiting arm protect the read",
    !check(write()).size && !check(new ReturnNode(r)).size,
  );
  assert(
    "an escaped address may have been initialized externally",
    !check(
      new ExprStmtNode(
        r,
        new CallExpr(r, "fill", [
          new UnaryExpr(r, UnaryOperator.AddressOf, local()),
        ]),
      ),
    ).size,
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "t0", size: 64, offset: 0, type_str: "gpr" },
    ],
  });
  const r: [number, number] = [4, 8];
  const t = () => new VarRefExpr(r, "t0");
  for (const join of [true, false]) {
    const store = new AssignmentNode(
      r,
      new MemExpr(r, new VarRefExpr(r, "ptr")),
      t(),
    );
    const list = [
      new AssignmentNode(r, t(), new ConstExpr(r, 1)),
      ...(join ? [new LabelNode(r, "entry")] : []),
      store,
      new AssignmentNode(r, t(), new ConstExpr(r, 2)),
    ];
    new AstFixup().foldClosedRegisterUses(list, arch);
    assert(
      "a closed constant lifetime respects labels " + join,
      list.length === (join ? 4 : 2) &&
        store.value.toString() === (join ? "t0" : "1"),
    );
  }
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: ["t0", "t1"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
  });
  const r: [number, number] = [4, 8];
  const t = () => new VarRefExpr(r, "t0");
  const address = new UnaryExpr(
    r,
    UnaryOperator.AddressOf,
    new VarRefExpr(r, "compare"),
  );
  address.address = { bits: 64, unit: "bytes", absolute: 4096 };
  const predicate = new ConditionalExpr(
    r,
    new BinaryExpr(r, BinaryOperator.Ne, t(), new ConstExpr(r, 0)),
    new ConstExpr(r, 1),
    new ConstExpr(r, 0),
  );
  for (const narrow of [false, true]) {
    const input = new VarRefExpr(r, narrow ? "unknown" : "t1");
    const first = new BinaryExpr(r, BinaryOperator.Or, t(), input);
    const second = new BinaryExpr(
      r,
      BinaryOperator.Or,
      t(),
      new VarRefExpr(r, "t1"),
    );
    const list = [
      new AssignmentNode(r, t(), first),
      new AssignmentNode(r, t(), second),
    ];
    new AstFixup().foldClosedRegisterUses(list, arch);
    assert(
      "require known equal widths for bitwise chains " + narrow,
      (second.left === first) === !narrow,
    );
  }
  const select = new ConditionalExpr(
    r,
    new VarRefExpr(r, "flag"),
    t(),
    new VarRefExpr(r, "t1"),
  );
  new AstFixup().foldClosedRegisterUses([
    new AssignmentNode(r, t(), address),
    new AssignmentNode(r, t(), select),
  ], arch);
  assert(
    "select can consume the address before replacing it",
    select.whenTrue === address,
  );
  for (const mask of [1, 0x100000000]) {
    const first = new BinaryExpr(
      r,
      BinaryOperator.Or,
      t(),
      new VarRefExpr(r, "t1"),
    );
    const test = new BinaryExpr(
      r,
      BinaryOperator.And,
      t(),
      new ConstExpr(r, mask),
    );
    const choice = new ConditionalExpr(
      r,
      test,
      new ConstExpr(r, 2),
      new ConstExpr(r, 3),
    );
    const list = [
      new AssignmentNode(r, t(), first),
      new AssignmentNode(r, t(), choice),
    ];
    new AstFixup().foldClosedRegisterUses(list, arch);
    assert(
      "only fold the proven low bit " + mask,
      (test.left === first) === (mask === 1),
    );
  }
  for (const value of [address, predicate]) {
    for (const closed of [false, true]) {
      const use = new AssignmentNode(
        r,
        new VarRefExpr(r, "t1"),
        value === address
          ? t()
          : new BinaryExpr(r, BinaryOperator.Or, t(), new VarRefExpr(r, "t1")),
      );
      const list = [
        new AssignmentNode(r, t(), value),
        use,
        ...closed ? [new AssignmentNode(r, t(), new ConstExpr(r, 2))] : [],
      ];
      new AstFixup().foldClosedRegisterUses(list, arch);
      assert(
        "only forward a closed temporary " + value.toString() + closed,
        (list[0] === use) === closed,
      );
    }
  }
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "x10", size: 64, offset: 0, type_str: "gpr" },
      { name: "w10", size: 32, offset: 0, type_str: "gpr" },
      { name: "lo", size: 8, offset: 0, type_str: "gpr" },
      { name: "x0", size: 64, offset: 64, type_str: "gpr" },
    ],
  });
  const r: [number, number] = [4, 8];
  const v = (name: string) => new VarRefExpr(r, name);
  const set = (name: string) =>
    new AssignmentNode(r, v(name), new ConstExpr(r, 1));
  for (
    const mode of [
      "both",
      "after",
      "call",
      "implicit",
      "explicit",
      "partial",
      "condition",
      "read",
      "goto",
      "missing",
      "unknown",
    ]
  ) {
    const inst = new IRInstruction(4, 8, IROpcode.Call);
    inst.callTarget = "direct";
    inst.callStorage = {
      argumentRegisters: [mode === "implicit" ? "x10" : "x0"],
    };
    const call = new CallExpr(
      r,
      "direct",
      mode === "explicit" ? [v("lo")] : [],
    );
    const invoke = new AssignmentNode(r, v("x0"), call);
    const yes = mode === "partial"
      ? set("lo")
      : mode === "read"
      ? new AssignmentNode(r, v("x0"), v("lo"))
      : mode === "goto"
      ? new GotoNode(r, 20)
      : ["call", "implicit", "explicit", "unknown"].includes(mode)
      ? invoke
      : set("w10");
    const initial = set("x10");
    const list: AstNode[] = [
      initial,
      new IfNode(
        r,
        v(mode === "condition" ? "w10" : "x0"),
        new BlockNode(r, [yes]),
        mode === "both" || mode === "partial"
          ? new BlockNode(r, [set("x10")])
          : undefined,
      ),
    ];
    if (!["both", "missing", "partial"].includes(mode)) list.push(set("x10"));
    new AstFixup().removeOverwrittenRegisterAssignments(
      list,
      arch,
      new Map(mode === "unknown" ? [] : [[4, inst]]),
    );
    assert(
      "all paths must overwrite before a register read " + mode,
      list.includes(initial) === !["both", "after", "call"].includes(mode),
    );
  }
}

for (const mode of ["unused", "observed", "partial mask", "argument"]) {
  const r: [number, number] = [0, 4];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }, { role_str: "A0", reg: "r0" }],
    reg_info: ["sp", "r7", "r0"].map((name, i) => ({
      name,
      size: 32,
      offset: i * 32,
    })),
  }).forTarget("arm");
  const dst = new VarRefExpr(r, mode === "argument" ? "r0" : "r7");
  const value = new BinaryExpr(
    r,
    BinaryOperator.And,
    new ConstExpr(r, mode === "partial mask" ? 255 : 0xffffffff),
    new VarRefExpr(r, "sp"),
  );
  const setup = new AssignmentNode(r, dst, value);
  const body = [
    setup,
    new ReturnNode(r, mode === "observed" ? dst : new ConstExpr(r, 1)),
  ];
  new PrologueEpilogueFilter(arch).removeUnusedFrame(body);
  assert(
    "masked stack copy " + mode,
    body.includes(setup) === (mode !== "unused"),
  );
}

for (const mode of ["mutable", "escaped", "branch", "unchanged"]) {
  const r: [number, number] = [0, 4];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [{ name: "eax", size: 32 }],
  });
  const v = (s: string) => new VarRefExpr(r, s);
  const dec = new AssignmentNode(
    r,
    v("count"),
    new BinaryExpr(r, BinaryOperator.Sub, v("eax"), new ConstExpr(r, 1)),
  );
  const ret = new ReturnNode(r, v("eax"));
  const body: AstNode[] = [new AssignmentNode(r, v("eax"), v("count"))];
  if (mode === "mutable") body.push(dec);
  if (mode === "branch") {
    body.push(new IfNode(r, v("enabled"), new BlockNode(r, [dec])));
  }
  if (mode === "escaped") {
    body.push(
      new ExprStmtNode(
        r,
        new UnaryExpr(r, UnaryOperator.AddressOf, v("count")),
      ),
    );
  }
  body.push(ret);
  new AstFixup().propagateParameterCopies(body, arch, [{ name: "count" }]);
  assert(
    "preserve snapshots of stack inputs, " + mode,
    ret.expr instanceof VarRefExpr &&
      ret.expr.name === (mode === "unchanged" ? "count" : "eax"),
  );
}

{
  const r: [number, number] = [8, 12];
  for (const mode of ["register", "direct", "named", "anotherCall"]) {
    const inner = new CallExpr(r, mode === "named" ? "compute" : "rbp", [
      new VarRefExpr(r, "n"),
      new ConstExpr(r, 7),
    ], TypeInfo.integer(32));
    if (mode === "direct") inner.targetAddr = 0x1234;
    const outer = new CallExpr(r, "print", [
      mode === "anotherCall"
        ? new CallExpr(r, "read", [])
        : new ConstExpr(r, "%d"),
      inner,
    ]);
    const list: AstNode[] = [new ExprStmtNode(r, outer)];
    new AstFixup().materializeIndirectResults(list, ["call_result"]);
    assert(
      "sequence a saved register call once before its consumer " + mode,
      mode === "register"
        ? list.length === 2 && list[0] instanceof VariableDeclNode &&
          list[0].initializer === inner &&
          outer.args[1] instanceof VarRefExpr &&
          outer.args[1].name === "call_result_2" &&
          list[0].name === outer.args[1].name
        : list.length === 1 && outer.args[1] === inner,
    );
  }
}

{
  const r: [number, number] = [8, 12];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "R0", reg: "x0" }],
    reg_info: [{ name: "x0", size: 64, offset: 0 }],
  });
  const input = () => new VarRefExpr(r, "x0");
  for (const first of [true, false]) {
    for (const liveWrite of [true, false]) {
      const done = new BlockNode(r, [
        new AssignmentNode(r, input(), new ConstExpr(r, 7)),
        new ReturnNode(r, input()),
      ]);
      const live = new BlockNode(
        r,
        liveWrite ? [new AssignmentNode(r, input(), new ConstExpr(r, 3))] : [],
      );
      const join = new ReturnNode(r, input());
      const body = [
        new IfNode(r, input(), first ? done : live, first ? live : done),
        join,
      ];
      const branch = body[0] as IfNode;
      new AstFixup().renameInputRegisters(body, [{
        name: "count",
        storage: "x0",
      }], arch);
      assert(
        "only reaching arms change argument registers at a join " + first +
          " " + liveWrite,
        body.length === 2 && branch.condition instanceof VarRefExpr &&
          branch.condition.name === "count" &&
          join.expr instanceof VarRefExpr &&
          join.expr.name === (liveWrite ? "x0" : "count") &&
          done.statements[1].toString().includes("return x0"),
      );
    }
  }
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [{ name: "r7", size: 32, offset: 0 }],
  });
  for (const mode of ["saved", "indirect", "number", "managed", "distinct"]) {
    const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
    const one = new AssignmentNode(r, v("r7"), new ConstExpr(r, "one"));
    const two = new AssignmentNode(
      r,
      v(mode === "distinct" ? "r8" : "r7"),
      new ConstExpr(r, mode === "number" ? 2 : "two"),
    );
    two.indirectStore = mode === "indirect";
    const list: AstNode[] = [
      new IfNode(r, v("ok"), new BlockNode(r, [one]), new BlockNode(r, [two])),
    ];
    new AstFixup().foldBranchAssignments(
      list,
      arch,
      mode === "managed" ? "argument" : "string",
    );
    assert(
      "string selection " + mode,
      mode === "saved"
        ? list[0] instanceof AssignmentNode &&
          list[0].value instanceof ConditionalExpr
        : list[0] instanceof IfNode,
    );
  }
}
