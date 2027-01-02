import { removeRuntimeNoiseCalls } from "../src/semantics/RuntimeCalls.ts";
// test/prologue-filter-test.ts
// Focused tests for semantic statement reduction.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ContinueNode,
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
import { walkAst } from "../src/ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import {
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { ArchModel, isFlagReg } from "../src/arch/ArchUtils.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const filter = new PrologueEpilogueFilter();

// A byte update does not kill the incoming bits of a wider result.
{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "whole" }],
    reg_info: [
      { name: "whole", size: 32, offset: 0 },
      { name: "part", size: 8, offset: 0, parent: "whole" },
      { name: "middle", size: 8, offset: 8 },
      { name: "source", size: 32, offset: 32 },
      { name: "rax", size: 64, offset: 64 },
      { name: "eax", size: 32, offset: 64, parent: "rax" },
    ],
  });
  const cleanup = new PrologueEpilogueFilter(arch);
  const reg = (name: string) => new VarRefExpr([0, 1], name);
  for (const written of ["middle", "part", "source"]) {
    const save = new AssignmentNode([0, 1], reg("slot"), reg("whole"));
    const restore = new AssignmentNode([2, 3], reg("result"), reg("slot"));
    const list = [
      save,
      new AssignmentNode([1, 2], reg(written), new ConstExpr([1, 2], 7)),
      restore,
      new ReturnNode([3, 4], reg("result")),
    ];
    cleanup.eliminateDeadCode(list);
    assert(
      "spill copy respects overlapping source write " + written,
      restore.value.toString() === (written === "source" ? "whole" : "slot"),
    );
  }
  const narrow = new AssignmentNode([0, 1], reg("part"), reg("source"));
  const widened = new AssignmentNode([1, 2], reg("result"), reg("part"));
  cleanup.eliminateDeadCode([
    narrow,
    widened,
    new ReturnNode([2, 3], reg("result")),
  ]);
  assert(
    "a byte spill truncates the restored value",
    widened.value.toString() === "part",
  );
  // Both sweeps can run before register temporaries have been folded.
  for (const sweep of ["reduceToMeaningful", "eliminateDeadCode"] as const) {
    const live = (name: string, written: string, read: string) => {
      const seed = new AssignmentNode(
        [0, 1],
        reg(name),
        new ConstExpr([0, 1], 0x1234),
      );
      const update = new AssignmentNode(
        [1, 2],
        reg(written),
        new ConstExpr([1, 2], 5),
      );
      const list = [seed, update, new ReturnNode([2, 3], reg(read))];
      const kept = cleanup[sweep](list) ?? list;
      return [kept.includes(seed), kept.includes(update)];
    };
    for (const view of ["part", "middle"]) {
      const [old, byte] = live("whole", view, "whole");
      assert(
        sweep + " preserves both pieces after a write to " + view,
        old && byte,
      );
      const [dead, word] = live(view, "whole", view);
      assert(sweep + " kills only the overwritten " + view, !dead && word);
    }
    const [upper, extended] = live("rax", "eax", "rax");
    assert(sweep + " honors zero-extending writes", !upper && extended);
    const seed = new AssignmentNode([0, 1], reg("whole"), reg("input"));
    const extend = new AssignmentNode(
      [1, 2],
      reg("whole"),
      new BinaryExpr(
        [1, 2],
        BinaryOperator.SignExt,
        reg("part"),
        new ConstExpr([1, 2], 8),
      ),
    );
    const list = [seed, extend, new ReturnNode([2, 3], reg("whole"))];
    const kept = cleanup[sweep](list) ?? list;
    assert(
      sweep + " reads the low bits before sign extension overwrites them",
      kept.includes(seed) && kept.includes(extend),
    );
  }
  const resultAfter = (
    written: string,
    read: string,
    part: number | VarRefExpr = 0,
  ) => {
    const seed = new AssignmentNode([0, 1], reg(read), reg("input"));
    const update = new AssignmentNode(
      [1, 2],
      reg(written),
      typeof part === "number" ? new ConstExpr([1, 2], part) : part,
    );
    const ret = new ReturnNode([2, 3], reg(read));
    const stmts = cleanup.filter([seed, update, ret]);
    if (read === "whole") {
      assert(
        "the wider value survives a write to " + written,
        stmts.includes(seed),
      );
    }
    const fixup = new AstFixup();
    fixup.propagateParameterCopies(stmts, arch, [{ name: "input" }]);
    fixup.propagateRegisterTemporaries(stmts, arch);
    fixup.canonicalizeRegisterWidths(cleanup.reduceToMeaningful(stmts), arch);
    return ret.expr;
  };
  for (const [view, mask] of [["part", -256n], ["middle", -65281n]] as const) {
    const result = resultAfter(view, "whole");
    assert(
      "preserve all bits outside " + view,
      result instanceof BinaryExpr && result.op === BinaryOperator.And &&
        result.left instanceof VarRefExpr && result.left.name === "input" &&
        result.right instanceof ConstExpr &&
        typeof result.right.value !== "string" &&
        BigInt.asIntN(32, BigInt(result.right.value)) === mask,
    );
    const source = new VarRefExpr([1, 2], "source", TypeInfo.integer(8));
    const copy = resultAfter(view, "whole", source);
    const inserted = copy instanceof BinaryExpr ? copy.right : undefined;
    const shifted = inserted instanceof BinaryExpr &&
      inserted.op === BinaryOperator.Shl &&
      inserted.right instanceof ConstExpr &&
      inserted.right.value === 8;
    const low = shifted ? inserted.left : inserted;
    assert(
      "mask a register copy before inserting it into " + view,
      copy instanceof BinaryExpr && copy.op === BinaryOperator.Or &&
        copy.left instanceof BinaryExpr &&
        copy.left.op === BinaryOperator.And &&
        copy.left.left instanceof VarRefExpr &&
        copy.left.left.name === "input" &&
        copy.left.right instanceof ConstExpr &&
        copy.left.right.value === mask &&
        shifted === (view === "middle") && low instanceof BinaryExpr &&
        low.op === BinaryOperator.And && low.left === source &&
        low.integer?.bits === 32 && low.right instanceof ConstExpr &&
        low.right.value === 255n &&
        new CCodeGenerator().generateExpression(copy, 0).includes("& 0xff)"),
    );
  }
  const full = resultAfter("eax", "rax");
  assert(
    "a zero-extending write replaces the old value",
    full instanceof ConstExpr && full.value === 0,
  );
  const inserted = resultAfter("middle", "whole", 0x101);
  assert(
    "truncate the inserted byte before shifting it",
    inserted instanceof BinaryExpr && inserted.op === BinaryOperator.Or &&
      inserted.right instanceof ConstExpr && inserted.right.value === 0x100n,
  );
  const clear = new AssignmentNode(
    [0, 1],
    reg("part"),
    new ConstExpr([0, 1], 0),
  );
  const result = new ReturnNode(
    [1, 2],
    new VarRefExpr([1, 2], "whole", TypeInfo.integer(32)),
  );
  const stmts = [clear, result];
  const fixup = new AstFixup();
  const copy = new AssignmentNode([1, 2], reg("middle"), reg("source"));
  const ret = new ReturnNode([3, 4], reg("whole"));
  const overwritten = [
    new AssignmentNode([0, 1], reg("whole"), reg("input")),
    copy,
    new AssignmentNode([2, 3], reg("source"), reg("other")),
    ret,
  ];
  fixup.propagateRegisterTemporaries(overwritten, arch);
  const kept = cleanup.reduceToMeaningful(overwritten);
  assert(
    "keep the old source at the copy when it changes before the read",
    kept.includes(copy) && copy.target instanceof VarRefExpr &&
      copy.target.name === "whole" && copy.value instanceof BinaryExpr &&
      copy.value.op === BinaryOperator.Or && ret.expr instanceof VarRefExpr &&
      ret.expr.name === "whole",
  );
  const byteAt = () => new MemExpr([1, 2], reg("ptr"), TypeInfo.integer(8));
  for (const view of ["part", "middle"]) {
    for (const conditional of [false, true]) {
      const source = byteAt();
      const seed = new AssignmentNode([0, 1], reg("whole"), reg("input"));
      const update = new AssignmentNode([1, 2], reg(view), source);
      const branch = new IfNode(
        [1, 2],
        reg("take"),
        new BlockNode([1, 2], [update]),
      );
      const store = new AssignmentNode(
        [2, 3],
        new MemExpr([2, 3], reg("out")),
        reg(view),
      );
      const result = new ReturnNode([3, 4], reg("whole"));
      const list = [seed, conditional ? branch : update, store, result];
      fixup.propagateRegisterTemporaries(
        list,
        arch,
        true,
        conditional ? new Set([2]) : undefined,
      );
      const reduced = cleanup.reduceToMeaningful(list);
      fixup.canonicalizeRegisterWidths(reduced, arch);
      let loads = 0;
      walkAst(reduced, (node) => {
        if (node === source) loads++;
      });
      const masked = store.value;
      const word = masked instanceof BinaryExpr ? masked.left : undefined;
      const shifted = word instanceof BinaryExpr &&
        word.op === BinaryOperator.Shr &&
        word.right instanceof ConstExpr && word.right.value === 8;
      const saved = shifted ? word.left : word;
      assert(
        "read the saved " + view +
          (conditional ? " after a join" : " after a load"),
        loads === 1 && reduced.includes(seed) &&
          (conditional
            ? branch.thenBlock.statements.includes(update)
            : reduced.includes(update)) &&
          update.target instanceof VarRefExpr &&
          update.target.name === "whole" &&
          masked instanceof BinaryExpr && masked.op === BinaryOperator.And &&
          masked.right instanceof ConstExpr && masked.right.value === 255n &&
          shifted === (view === "middle") && saved instanceof VarRefExpr &&
          saved.name === "whole" && result.expr instanceof VarRefExpr &&
          result.expr.name === "whole",
      );
    }
    const port = byteAt();
    port.hardwareRegister = { name: "PORT", address: 16, bits: 8, fields: [] };
    for (
      const source of [byteAt(), port, new CallExpr([1, 2], "nextByte", [])]
    ) {
      const update = new AssignmentNode([1, 2], reg(view), source);
      const store = new AssignmentNode(
        [2, 3],
        byteAt(),
        new ConstExpr([2, 3], 0),
      );
      const twice = new BinaryExpr(
        [3, 4],
        BinaryOperator.Add,
        reg("whole"),
        reg("whole"),
      );
      const list = [
        new AssignmentNode([0, 1], reg("whole"), reg("input")),
        update,
        ...(view === "middle" ? [store] : []),
        new ReturnNode([3, 4], twice),
      ];
      fixup.propagateRegisterTemporaries(list, arch);
      const reduced = cleanup.reduceToMeaningful(list);
      let evaluations = 0;
      walkAst(reduced, (node) => {
        if (node === source) evaluations++;
      });
      assert(
        "read " + source + " once into " + view + " for both uses",
        evaluations === 1 && reduced.includes(update) &&
          (view === "part" ||
            reduced.indexOf(update) < reduced.indexOf(store)) &&
          update.target instanceof VarRefExpr &&
          update.target.name === "whole" &&
          update.value instanceof BinaryExpr &&
          update.value.op === BinaryOperator.Or &&
          twice.left instanceof VarRefExpr && twice.left.name === "whole" &&
          twice.right instanceof VarRefExpr && twice.right.name === "whole",
      );
    }
  }
  fixup.propagateRegisterTemporaries(stmts, arch);
  fixup.canonicalizeRegisterWidths(stmts, arch);
  assert(
    "a typed result with unknown upper bits retains its read at the update",
    stmts.includes(clear) && clear.target instanceof VarRefExpr &&
      clear.target.name === "whole" && clear.value instanceof BinaryExpr &&
      clear.value.left instanceof VarRefExpr &&
      clear.value.left.name === "whole" &&
      result.expr instanceof VarRefExpr && result.expr.name === "whole",
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "top" }],
    reg_info: ["top", "saved", "index"].map((name, i) => ({
      name,
      size: 32,
      offset: i * 32,
      type_str: "gpr",
    })),
  });
  const cleanup = new PrologueEpilogueFilter(arch);
  const range: [number, number] = [4, 8];
  const top = new VarRefExpr(range, "top");
  const adjust = new AssignmentNode(
    range,
    top,
    new BinaryExpr(range, BinaryOperator.Sub, top, new ConstExpr(range, 4)),
  );
  const save = (address: VarRefExpr | BinaryExpr, mask = 0xfffffffc) =>
    new AssignmentNode(
      range,
      new MemExpr(
        range,
        new BinaryExpr(
          range,
          BinaryOperator.And,
          address,
          new ConstExpr(range, mask),
        ),
        TypeInfo.integer(32),
      ),
      new VarRefExpr(range, "saved"),
    );
  const aligned = save(top);
  const indexed = save(
    new BinaryExpr(
      range,
      BinaryOperator.Add,
      top,
      new VarRefExpr(range, "index"),
    ),
  );
  const otherMask = save(top, 0xff);
  assert(
    "a register push can align its own stack address",
    !cleanup.filter([adjust, aligned]).includes(aligned),
  );
  assert(
    "keep unrelated masked stores and masked indexed writes",
    cleanup.filter([aligned]).includes(aligned) &&
      cleanup.filter([adjust, indexed]).includes(indexed) &&
      cleanup.filter([adjust, otherMask]).includes(otherMask),
  );
}

{
  const at: [number, number] = [0x1000, 0x1004];
  const ref = (name: string) => new VarRefExpr(at, name);
  const seed = (name: string) =>
    new AssignmentNode(at, ref(name), new ConstExpr(at, 3));
  const update = (name: string) =>
    new AssignmentNode(
      at,
      ref(name),
      new BinaryExpr(at, BinaryOperator.And, ref(name), new ConstExpr(at, 7)),
    );
  const loop = new LoopNode(at, LoopType.ForIn);
  loop.iterable = ref("collection");
  const arm = new SwitchCase(at, 2, new BlockNode(at, []));
  arm.whereCondition = ref("matches");
  const statements = [
    update("dead"),
    update("key"),
    seed("matches"),
    new SwitchNode(at, ref("key"), [arm]),
    seed("start"),
    seed("step"),
    new LoopNode(
      at,
      LoopType.For,
      new AssignmentNode(at, ref("i"), ref("start")),
      ref("condition"),
      new AssignmentNode(at, ref("i"), ref("step")),
    ),
    seed("collection"),
    loop,
  ];
  const expected = statements.slice(1);
  filter.eliminateDeadCode(statements);
  assert(
    "reads in switch and loop headers keep their producers live",
    statements.length === expected.length &&
      statements.every((n, i) => n === expected[i]),
  );
}

{
  const range: [number, number] = [0x1000, 0x1004];
  const call = new CallExpr(range, "print_value", []);
  const statements: AstNode[] = [
    new AssignmentNode(range, new VarRefExpr(range, "swap"), call),
  ];
  filter.eliminateDeadCode(statements);
  assert(
    "dropping an unread exchange temporary still evaluates its call once",
    statements.length === 1 && statements[0] instanceof ExprStmtNode &&
      statements[0].expr === call,
  );
}

{
  const range: [number, number] = [0x1000, 0x1004];
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [{ name: "s14", size: 32, offset: 0, type_str: "fpu" }],
  });
  const assignment = new AssignmentNode(
    range,
    new VarRefExpr(range, "s14"),
    new ConstExpr(range, 0x43b40000),
  );
  const branch = new IfNode(
    range,
    new VarRefExpr(range, "condition"),
    new BlockNode(range, [assignment]),
  );
  const use = new ReturnNode(range, new VarRefExpr(range, "s14"));
  new PrologueEpilogueFilter(arch).reduceToMeaningful([branch, use]);
  assert(
    "a nested constant definition survives when its value is read after the arm",
    branch.thenBlock.statements.includes(assignment),
  );
}

// Counter cleanup must prove compiler ownership, exact update shape, and no
// consumers outside the three statements it removes.
{
  const r: [number, number] = [0, 1];
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "x0" }],
    reg_info: [
      { name: "x0", size: 64, offset: 0 },
      { name: "x8", size: 64, offset: 64 },
      { name: "w8", size: 32, offset: 64 },
    ],
  });
  const cleanup = new PrologueEpilogueFilter(arch);
  const ref = (name: string) => new VarRefExpr(r, name);
  const triple = (global: string, temporary = "x8"): AssignmentNode[] => [
    new AssignmentNode(r, ref(temporary), new MemExpr(r, ref(global))),
    new AssignmentNode(
      r,
      ref(temporary),
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        ref(temporary),
        new ConstExpr(r, 1),
      ),
    ),
    new AssignmentNode(r, new MemExpr(r, ref(global)), ref(temporary)),
  ];
  for (
    const global of [
      "reloc.request_count",
      "aav.00102000",
      "aav.__profc_main",
      "0x102000",
      "request_profc_count",
      "sym.user___profc_counter",
      "profc_display_name",
      "sym.__profd_data",
      "sym.__covrec_data",
    ]
  ) {
    const update = triple(global);
    const result = new ReturnNode(r, ref("x8"));
    const statements = [...update, result];
    cleanup.dropInstrumentationCounters(statements);
    assert(
      `keeps ordinary/live updates to ${global}`,
      statements.length === 4 && statements[0] === update[0],
    );
    const unused = triple(global);
    cleanup.dropInstrumentationCounters(unused);
    assert(
      `name resemblance alone cannot delete ${global}`,
      unused.length === 3,
    );
  }

  const literalAddress = triple("unused");
  literalAddress[0].value = new MemExpr(r, new ConstExpr(r, 0x102000));
  literalAddress[2].target = new MemExpr(r, new ConstExpr(r, 0x102000));
  cleanup.dropInstrumentationCounters(literalAddress);
  assert(
    "anonymous literal addresses are not profiling evidence",
    literalAddress.length === 3,
  );

  for (
    const global of [
      "__profc_main",
      "sym.___profc__Users_src_main",
      "reloc.__profc_main",
      "obj.___profc__Users_src_main",
    ]
  ) {
    const statements = triple(global);
    cleanup.dropInstrumentationCounters(statements);
    assert(
      `drops a verified unconsumed profiling update (${global})`,
      statements.length === 0,
    );
  }
  const commuted = triple("sym.__profc_main");
  commuted[1].value = new BinaryExpr(
    r,
    BinaryOperator.Add,
    new ConstExpr(r, 1),
    ref("x8"),
  );
  cleanup.dropInstrumentationCounters(commuted);
  assert("accepts a commuted profiling increment", commuted.length === 0);

  const declared: AstNode[] = triple("obj.___profc_main");
  declared[0] = new VariableDeclNode(
    r,
    "x8",
    new TypeInfo("int64_t", 0),
    (declared[0] as AssignmentNode).value,
  );
  cleanup.dropInstrumentationCounters(declared);
  assert(
    "drops a counter triple whose load became a declaration",
    declared.length === 0,
  );

  const folded = (
    name = "obj.___profc_main",
    loadOffset = 8,
    storeOffset = 8,
  ) => {
    const memory = (offset: number) =>
      new MemExpr(
        r,
        new BinaryExpr(
          r,
          BinaryOperator.Add,
          ref(name),
          new ConstExpr(r, offset),
        ),
        TypeInfo.integer(64),
      );
    return new AssignmentNode(
      r,
      memory(storeOffset),
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        memory(loadOffset),
        new ConstExpr(r, 1),
      ),
    );
  };
  const foldedUpdates: AstNode[] = [
    folded(),
    new IfNode(r, ref("condition"), new BlockNode(r, [folded()])),
  ];
  cleanup.dropInstrumentationCounters(foldedUpdates);
  assert(
    "removes repeated folded counter updates in nested paths",
    foldedUpdates.length === 1 &&
      (foldedUpdates[0] as IfNode).thenBlock.statements.length === 0,
  );
  for (
    const consumer of [
      new ReturnNode(r, new MemExpr(r, ref("reloc.___profc_main"))),
      new ExprStmtNode(
        r,
        new CallExpr(r, "consume", [ref("obj.___profc_main")]),
      ),
    ]
  ) {
    const nodes = [folded(), consumer];
    cleanup.dropInstrumentationCounters(nodes);
    assert(
      "preserves folded counters read elsewhere or passed by address",
      nodes.length === 2,
    );
  }
  const kept: [string, AssignmentNode][] = [
    ["ordinary global", folded("obj.request_count")],
    ["display text in identifier", folded("obj.___profc_main + 8")],
    ["metadata", folded("obj.___profd_main")],
    ["different offsets", folded("obj.___profc_main", 0, 8)],
    ["unaligned counter", folded("obj.___profc_main", 1, 1)],
  ];
  const wide = folded();
  (wide.target as MemExpr).typeInfo = TypeInfo.integer(32);
  kept.push(["different access widths", wide]);
  const effectful = folded();
  (effectful.value as BinaryExpr).right = new CallExpr(r, "effect", []);
  kept.push(["effectful increment", effectful]);
  for (const [name, node] of kept) {
    const nodes = [node];
    cleanup.dropInstrumentationCounters(nodes);
    assert(`preserves folded update with ${name}`, nodes.length === 1);
  }
  const deadAddress: AstNode[] = [
    new VariableDeclNode(
      r,
      "x0",
      new TypeInfo("int64_t", 0),
      new UnaryExpr(r, UnaryOperator.AddressOf, ref("obj.___profc_main")),
    ),
    folded(),
    new ReturnNode(r),
  ];
  cleanup.eliminateDeadCode(deadAddress);
  assert(
    "dead counter address setup does not keep instrumentation alive",
    deadAddress.length === 1,
  );

  const malformed: [string, (nodes: AssignmentNode[]) => void][] = [
    ["adds another amount", (nodes) => {
      (nodes[1].value as BinaryExpr).right = new ConstExpr(r, 2);
    }],
    ["subtracts one", (nodes) => {
      (nodes[1].value as BinaryExpr).op = BinaryOperator.Sub;
    }],
    ["stores another register", (nodes) => {
      nodes[2].value = ref("x0");
    }],
    ["stores another counter", (nodes) => {
      nodes[2].target = new MemExpr(r, ref("sym.__profc_other"));
    }],
    ["updates another register", (nodes) => {
      nodes[1].target = ref("x0");
    }],
    ["calls in the increment", (nodes) => {
      (nodes[1].value as BinaryExpr).right = new CallExpr(r, "effect", []);
    }],
    ["calls in the store", (nodes) => {
      nodes[2].value = new CallExpr(r, "effect", [ref("x8")]);
    }],
    ["has an indirect-store effect", (nodes) => {
      nodes[0].indirectStore = true;
    }],
    ["loads and stores a computed address", (nodes) => {
      nodes[0].value = new MemExpr(
        r,
        new CallExpr(r, "sym.__profc_address", []),
      );
      nodes[2].target = new MemExpr(
        r,
        new CallExpr(r, "sym.__profc_address", []),
      );
    }],
  ];
  for (const [name, mutate] of malformed) {
    const statements = triple("sym.__profc_main");
    mutate(statements);
    cleanup.dropInstrumentationCounters(statements);
    assert(
      `retains profiling-like triple that ${name}`,
      statements.length === 3,
    );
  }

  const consumers: [string, () => AstNode][] = [
    ["returned temporary", () => new ReturnNode(r, ref("x8"))],
    ["returned alias", () => new ReturnNode(r, ref("w8"))],
    [
      "nested branch use",
      () =>
        new IfNode(
          r,
          ref("condition"),
          new BlockNode(r, [new ReturnNode(r, ref("x8"))]),
        ),
    ],
    [
      "counter read",
      () => new ReturnNode(r, new MemExpr(r, ref("sym.__profc_main"))),
    ],
    [
      "counter alias symbol",
      () => new ReturnNode(r, new MemExpr(r, ref("reloc.__profc_main"))),
    ],
    [
      "indirect callee string",
      () => new ExprStmtNode(r, new CallExpr(r, "w8", [])),
    ],
    [
      "other temporary definition",
      () => new AssignmentNode(r, ref("w8"), new ConstExpr(r, 7)),
    ],
    [
      "other temporary declaration",
      () =>
        new VariableDeclNode(
          r,
          "w8",
          TypeInfo.integer(32),
          new ConstExpr(r, 7),
        ),
    ],
  ];
  for (const [name, consumer] of consumers) {
    const update = triple("sym.__profc_main");
    const statements = [...update, consumer()];
    cleanup.dropInstrumentationCounters(statements);
    assert(
      `retains profiling values consumed by ${name}`,
      statements.includes(update[0]),
    );
  }

  const implicitReturn: AstNode[] = [
    ...triple("sym.__profc_main", "x0"),
    new ReturnNode(r),
  ];
  cleanup.dropInstrumentationCounters(implicitReturn);
  assert(
    "preserves an implicit return-register use",
    implicitReturn.length === 4,
  );

  const nestedTriple = triple("sym.__profc_main");
  const nested = new BlockNode(r, nestedTriple);
  cleanup.dropInstrumentationCounters([nested, new ReturnNode(r, ref("x8"))]);
  assert(
    "profiling liveness spans enclosing statement lists",
    nestedTriple.length === 3,
  );

  const nestedUnused = new BlockNode(r, triple("sym.__profc_main"));
  cleanup.dropInstrumentationCounters([nestedUnused]);
  assert(
    "verified profiling triples can be removed inside blocks",
    nestedUnused.statements.length === 0,
  );

  for (const edge of [new GotoNode(r, 0), new LabelNode(r, "external")]) {
    const statements: AstNode[] = [...triple("sym.__profc_main"), edge];
    cleanup.dropInstrumentationCounters(statements);
    assert(
      `retains counters when ${
        edge.kind === AstKind.Goto ? "gotos" : "labels"
      } hide register liveness`,
      statements.length === 4,
    );
  }

  const liveLoad = new AssignmentNode(
    r,
    ref("x8"),
    new MemExpr(r, ref("sym.__profc_main")),
  );
  const effect = new ExprStmtNode(
    r,
    new CallExpr(r, "consume", [ref("sym.__covrec_main")]),
  );
  const effectfulAssignment = new AssignmentNode(
    r,
    ref("sym.__profc_main"),
    new CallExpr(r, "effect", []),
  );
  const runtimeStatements: AstNode[] = [
    liveLoad,
    effect,
    effectfulAssignment,
    new ReturnNode(r, ref("x8")),
  ];
  removeRuntimeNoiseCalls(runtimeStatements);
  assert(
    "runtime cleanup preserves profiling mentions with values or effects",
    runtimeStatements.length === 4,
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "r0" }],
    reg_info: [{ type_str: "gpr", name: "r0", size: 32, offset: 0 }],
  });
  const returnFilter = new PrologueEpilogueFilter(arch);
  const transform = new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 1], "r0"),
    new MemberAccessExpr(
      [0, 1],
      new VarRefExpr([0, 1], "r0"),
      "value",
    ),
  );
  const returned = new ReturnNode([1, 2], new VarRefExpr([1, 2], "r0"));
  const statements = returnFilter.filter([transform, returned]);
  assert(
    "keeps a return-register transform consumed by a following return",
    statements.length === 2 && statements[0] === transform,
  );
}

// Runtime classifiers identify noise, while this filter owns the policy that
// only standalone calls are elided. Calls whose return values are consumed
// must remain in the AST.
{
  const swiftStandalone = new ExprStmtNode(
    [0, 1],
    new CallExpr(
      [0, 1],
      "sym.imp.___swift_instantiateConcreteTypeFromMangledName",
      [],
    ),
  );
  const objcStandalone = new ExprStmtNode(
    [1, 2],
    new CallExpr([1, 2], "sym.imp._objc_retain", []),
  );
  const swiftConsumed = new AssignmentNode(
    [2, 3],
    new VarRefExpr([2, 3], "metadata"),
    new CallExpr([2, 3], "sym.imp._swift_getWitnessTable", []),
  );
  const objcConsumed = new AssignmentNode(
    [3, 4],
    new VarRefExpr([3, 4], "owned"),
    new CallExpr([3, 4], "sym.imp._objc_retain", []),
  );
  const unrelated = new ExprStmtNode(
    [4, 5],
    new CallExpr([4, 5], "sym.imp.puts", []),
  );
  const statements: AstNode[] = [
    swiftStandalone,
    objcStandalone,
    swiftConsumed,
    objcConsumed,
    unrelated,
  ];
  removeRuntimeNoiseCalls(statements);
  assert(
    "elides standalone Swift and Objective-C runtime noise",
    !statements.includes(swiftStandalone) &&
      !statements.includes(objcStandalone),
  );
  assert(
    "keeps consumed runtime calls and unrelated standalone calls",
    statements.includes(swiftConsumed) && statements.includes(objcConsumed) &&
      statements.includes(unrelated),
  );
}

// Eliding `objc_retainAutoreleasedReturnValue(producer())` must keep the
// producing call: it defines the result register later statements read.
{
  const producer = new CallExpr([0, 1], "objc_msgSend", [
    new VarRefExpr([0, 1], "self"),
  ]);
  const statements: AstNode[] = [
    new ExprStmtNode(
      [0, 1],
      new CallExpr([0, 1], "sym.imp.objc_retainAutoreleasedReturnValue", [
        producer,
      ]),
    ),
  ];
  removeRuntimeNoiseCalls(statements);
  assert(
    "runtime noise elision keeps the call producing its operand",
    statements.length === 1 && statements[0] instanceof ExprStmtNode &&
      (statements[0] as ExprStmtNode).expr === producer,
  );
}

const liveAssignment = new AssignmentNode(
  [0, 1],
  new VarRefExpr([0, 0], "value"),
  new ConstExpr([0, 0], 7),
);
const liveReduced = filter.reduceToMeaningful([
  liveAssignment,
  new ReturnNode([1, 2], new VarRefExpr([0, 0], "value")),
]);
assert(
  "keeps assignment read by later return",
  liveReduced[0] === liveAssignment,
);

const deadReduced = filter.reduceToMeaningful([
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "w8"),
    new ConstExpr([0, 0], 1),
  ),
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("drops dead register assignment", deadReduced.length === 1);
assert(
  "keeps return after dropping dead assignment",
  deadReduced[0].kind === AstKind.Return,
);

{
  const globalLoad = new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 1], "r1"),
    new VarRefExpr([0, 1], "globalThis"),
  );
  const propertyLoad = new AssignmentNode(
    [1, 2],
    new VarRefExpr([1, 2], "r1"),
    new MemberAccessExpr(
      [1, 2],
      new VarRefExpr([1, 2], "r1"),
      "ze",
    ),
  );
  const invocation = new CallExpr([2, 3], "", []);
  invocation.callee = new VarRefExpr([2, 3], "r1");
  const callResult = new AssignmentNode(
    [2, 3],
    new VarRefExpr([2, 3], "r1"),
    invocation,
  );
  const statements = [globalLoad, propertyLoad, callResult];
  filter.eliminateDeadCode(statements);
  assert(
    "a self-targeting call keeps its prior callee definitions live",
    statements.includes(globalLoad) && statements.includes(propertyLoad) &&
      statements.includes(callResult),
  );
}

const thrownValue = new AssignmentNode(
  [0, 1],
  new VarRefExpr([0, 0], "r0"),
  new ConstExpr([0, 0], "failure"),
);
const throwStatement = new ThrowNode(
  [1, 2],
  new VarRefExpr([0, 0], "r0"),
);
const throwReduced = filter.reduceToMeaningful([
  thrownValue,
  throwStatement,
]);
assert(
  "keeps throw statements and the value they consume",
  throwReduced[0] === thrownValue && throwReduced[1] === throwStatement,
);

const memoryWrite = new AssignmentNode(
  [0, 1],
  new MemExpr([0, 0], new VarRefExpr([0, 0], "global_ptr")),
  new ConstExpr([0, 0], 42),
);
const memoryReduced = filter.reduceToMeaningful([
  memoryWrite,
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("keeps memory write side effect", memoryReduced[0] === memoryWrite);

const prologueReduced = filter.filter([
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "ebp"),
    new VarRefExpr([0, 0], "esp"),
  ),
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("filters 32-bit frame pointer setup", prologueReduced.length === 1);

const x86Arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "A0", reg: "eax" },
    { role_str: "R0", reg: "eax" },
    { role_str: "SP", reg: "esp" },
    { role_str: "BP", reg: "ebp" },
    { role_str: "PC", reg: "eip" },
  ],
  reg_info: [
    { name: "eax", size: 32 },
    { name: "esp", size: 32 },
    { name: "ebp", size: 32 },
    { name: "eip", size: 32 },
  ],
});

const multiReturnArch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "R0", reg: "x0" },
    { role_str: "R1", reg: "x1" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    ...["x8", "x9", "x20", "x21"].map((name, i) => ({
      name,
      size: 64,
      offset: 128 + i * 64,
    })),
  ],
});
const floatingReturnArch = ArchModel.fromRegisterProfile({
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
const floatingFilter = new PrologueEpilogueFilter(floatingReturnArch);
{
  const noResult = ArchModel.fromRegisterProfile({
    reg_info: ["x0", "value"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
    })),
  });
  for (const arch of [noResult, new ArchModel()]) {
    const filter = new PrologueEpilogueFilter(arch);
    for (const storage of [undefined, "value"]) {
      const call = new CallExpr([0, 4], "produce", []);
      call.returnStorage = storage;
      const read = new VarRefExpr([4, 8], storage ?? "x0");
      const copy = new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "saved"),
        read,
      );
      const stmts = [new ExprStmtNode([0, 4], call), copy];
      filter.foldCallResultsIntoAssignments(stmts);
      assert(
        storage
          ? "explicit call storage overrides an absent result bank"
          : "a register named x0 is no evidence of a result slot",
        storage
          ? stmts.length === 1 && copy.value === call
          : stmts.length === 2 && copy.value === read,
      );
    }
  }
}
const primaryCall = new CallExpr([0, 4], "scalar_result", []);
const primaryConsumer = new AssignmentNode(
  [8, 12],
  new VarRefExpr([0, 0], "saved"),
  new VarRefExpr([0, 0], "x0"),
);
const primaryStatements = [
  new ExprStmtNode([0, 4], primaryCall),
  new AssignmentNode(
    [4, 8],
    new VarRefExpr([0, 0], "w1"),
    new ConstExpr([0, 0], 0),
  ),
  primaryConsumer,
];
const resultFilter = new PrologueEpilogueFilter(multiReturnArch);
for (const mode of ["live", "overwritten", "interrupted", "unused"]) {
  const reg = (name: string) => new VarRefExpr([0, 0], name);
  const call = new CallExpr([0, 4], "produce", [reg("x8")]);
  call.returnStorage = "x0";
  const reload = new AssignmentNode(
    [4, 8],
    reg("x8"),
    new MemExpr([4, 8], reg("x9")),
  );
  const list: AstNode[] = [new ExprStmtNode([0, 4], call), reload];
  if (mode === "overwritten") {
    list.push(
      new AssignmentNode([8, 12], reg("w0"), new ConstExpr([8, 12], 0)),
    );
  }
  if (mode === "interrupted") {
    list.push(new ExprStmtNode([8, 12], new CallExpr([8, 12], "other", [])));
  }
  if (mode !== "unused") {
    list.push(new AssignmentNode([12, 16], reg("saved"), reg("x0")));
  }
  resultFilter.foldCallResultsIntoAssignments(list);
  assert(
    "bind only a live result before its input is reloaded: " + mode,
    list[1] === reload &&
      (mode === "live"
        ? list[0] instanceof AssignmentNode && list[0].value === call &&
          list[0].target.toString() === "x0"
        : list[0] instanceof ExprStmtNode && list[0].expr === call),
  );
}
for (const indirect of [true, false]) {
  const count = () => new VarRefExpr([4, 8], "count");
  const call = new CallExpr([4, 8], "flush", [new MemExpr([4, 8], count())]);
  const clear = new AssignmentNode(
    [8, 12],
    indirect ? count() : new MemExpr([8, 12], count()),
    new ConstExpr([8, 12], 0),
  );
  clear.indirectStore = indirect;
  const ret = new ReturnNode([12, 16], new VarRefExpr([12, 16], "x0"));
  const body: AstNode[] = [new ExprStmtNode(call.addrRange, call), clear, ret];
  resultFilter.foldReturnRegisterUses(body);
  assert(
    "call reads the old count before the store " + indirect,
    body.length === 3 && body[0] instanceof AssignmentNode &&
      body[0].value === call &&
      body[1] === clear && ret.expr instanceof VarRefExpr &&
      ret.expr.name === "x0",
  );
}

for (const reg of ["x1", "w0"]) {
  const call = new CallExpr([0, 4], "f", []);
  call.returnStorage = "x0";
  const ret = new ReturnNode([8, 12]);
  const body = [
    new ExprStmtNode([0, 4], call),
    new AssignmentNode(
      [4, 8],
      new VarRefExpr([4, 8], reg),
      new ConstExpr([4, 8], 1),
    ),
    ret,
  ];
  resultFilter.forwardFrameResult(body, "x0");
  assert(
    "custom epilogue keeps only live call results across " + reg,
    reg === "x1"
      ? body[0] instanceof AssignmentNode && ret.expr?.toString() === "x0"
      : !ret.expr,
  );
}
resultFilter.foldCallResultsIntoAssignments(primaryStatements);
assert(
  "secondary return-slot writes do not clobber a scalar R0 result",
  primaryStatements.length === 2 && primaryConsumer.value === primaryCall,
);

{
  const call = new CallExpr(
    [0x10, 0x14],
    "read_float",
    [],
    new TypeInfo("jfloat", 32),
  );
  call.returnStorage = "s0";
  const integerNoise = new AssignmentNode(
    [0x14, 0x18],
    new VarRefExpr([0, 0], "x0"),
    new ConstExpr([0, 0], 7),
  );
  const consumer = new AssignmentNode(
    [0x18, 0x1c],
    new VarRefExpr([0, 0], "result"),
    new VarRefExpr([0, 0], "s0"),
  );
  const statements = [
    new ExprStmtNode([0x10, 0x14], call),
    integerNoise,
    consumer,
  ];
  floatingFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "folds an s0 call result without treating x0 as its storage",
    statements.length === 2 && statements[0] === integerNoise &&
      consumer.value === call,
  );
}

{
  const call = new CallExpr(
    [0x20, 0x24],
    "read_double",
    [],
    new TypeInfo("jdouble", 64),
  );
  call.returnStorage = "d0";
  const nestedConsumer = new AssignmentNode(
    [0x28, 0x2c],
    new VarRefExpr([0, 0], "result"),
    new VarRefExpr([0, 0], "d0"),
  );
  const conditional = new IfNode(
    [0x24, 0x30],
    new VarRefExpr([0, 0], "enabled"),
    new BlockNode([0x28, 0x30], [nestedConsumer]),
  );
  const statements: AstNode[] = [
    new ExprStmtNode([0x20, 0x24], call),
    conditional,
  ];
  floatingFilter.foldCallResultsIntoAssignments(statements);
  const anchored = statements[0];
  assert(
    "anchors a d0 result read inside following control flow",
    anchored instanceof AssignmentNode &&
      anchored.target instanceof VarRefExpr &&
      anchored.target.name === "d0" && anchored.value === call &&
      statements[1] === conditional,
  );
}

{
  const call = new CallExpr(
    [0x30, 0x34],
    "return_float",
    [],
    new TypeInfo("jfloat", 32),
  );
  call.returnStorage = "s0";
  const returned = new ReturnNode(
    [0x34, 0x38],
    new VarRefExpr([0, 0], "s0"),
  );
  const statements = [new ExprStmtNode([0x30, 0x34], call), returned];
  floatingFilter.foldReturnRegisterUses(statements);
  assert(
    "folds an FP return-register use into return",
    statements.length === 1 && returned.expr === call,
  );
}

{
  const call = new CallExpr(
    [0x40, 0x44],
    "stale_float",
    [],
    new TypeInfo("jfloat", 32),
  );
  call.returnStorage = "s0";
  const overwrite = new AssignmentNode(
    [0x44, 0x48],
    new VarRefExpr([0, 0], "s0"),
    new ConstExpr([0, 0], 1),
  );
  const returned = new ReturnNode(
    [0x48, 0x4c],
    new VarRefExpr([0, 0], "s0"),
  );
  const callStmt = new ExprStmtNode([0x40, 0x44], call);
  const statements = [callStmt, overwrite, returned];
  floatingFilter.foldReturnRegisterUses(statements);
  assert(
    "does not fold an FP call through a result-register overwrite",
    statements[0] === callStmt && returned.expr instanceof VarRefExpr &&
      returned.expr.name === "s0",
  );
}

const returnRegisterAssignment = new AssignmentNode(
  [2, 3],
  new VarRefExpr([0, 0], "eax"),
  new VarRefExpr([0, 0], "counter"),
);
assert(
  "prologue filtering preserves return-register computations",
  new PrologueEpilogueFilter(x86Arch).filter([returnRegisterAssignment])[0] ===
    returnRegisterAssignment,
);

const callArgumentSetup = new AssignmentNode(
  [3, 4],
  new VarRefExpr([0, 0], "x0"),
  new VarRefExpr([0, 0], "saved_env"),
);
const foldedCallResult = new AssignmentNode(
  [4, 8],
  new VarRefExpr([0, 0], "x21"),
  new CallExpr([4, 8], "virtual_call", [new VarRefExpr([0, 0], "x0")]),
);
const setupFiltered = new PrologueEpilogueFilter(multiReturnArch).filter([
  callArgumentSetup,
  foldedCallResult,
]);
assert(
  "keeps return-register setup read by a folded call",
  setupFiltered.length === 2 && setupFiltered[0] === callArgumentSetup,
);

const localLoad = new AssignmentNode(
  [3, 4],
  new VarRefExpr([0, 0], "eax"),
  new VarRefExpr([0, 0], "parsed"),
);
{
  const r: [number, number] = [3, 4];
  const body = [
    new ExprStmtNode(
      r,
      new CallExpr(r, "read_value", [
        new UnaryExpr(r, UnaryOperator.AddressOf, new VarRefExpr(r, "parsed")),
      ]),
    ),
    localLoad,
    new ReturnNode(r, new VarRefExpr(r, "eax")),
  ];
  new PrologueEpilogueFilter(x86Arch).removeUnpairedSlotRestores(
    body,
    (name) => name === "parsed",
  );
  assert(
    "an output parameter loaded before return is not a restore",
    body.includes(localLoad),
  );
}
{
  const body = [
    localLoad,
    new ReturnNode([4, 5], new VarRefExpr([4, 5], "eax")),
  ];
  new PrologueEpilogueFilter(x86Arch).removeUnpairedSlotRestores(
    body,
    (name) => name === "parsed",
  );
  assert(
    "a return-register load is not a callee-saved restore",
    body.includes(localLoad),
  );
}
const localLoadLoop = new LoopNode(
  [3, 8],
  LoopType.For,
  undefined,
  undefined,
  undefined,
  new BlockNode([3, 8], [localLoad]),
);
new PrologueEpilogueFilter(x86Arch).removeUnpairedSlotRestores(
  [localLoadLoop],
  (name) => name === "parsed",
);
assert(
  "local loads inside loops are not mistaken for epilogue restores",
  localLoadLoop.body.statements[0] === localLoad,
);

const switchNode = new SwitchNode([0, 10], new VarRefExpr([0, 0], "x16"), [
  new SwitchCase(
    [1, 9],
    72,
    new BlockNode([1, 9], [
      new AssignmentNode(
        [1, 2],
        new VarRefExpr([0, 0], "w8"),
        new ConstExpr([0, 0], 1),
      ),
      new AssignmentNode(
        [2, 3],
        new VarRefExpr([0, 0], "x9"),
        new ConstExpr([0, 0], 4295016448),
      ),
      new AssignmentNode(
        [3, 4],
        new MemExpr([0, 0], new VarRefExpr([0, 0], "0x10000c0d4")),
        new VarRefExpr([0, 0], "w8"),
      ),
      new ContinueNode([4, 5]),
    ]),
  ),
]);
filter.reduceToMeaningful([switchNode]);
assert(
  "reduces dead base-register assignments inside switch cases",
  switchNode.cases[0].body.statements.length === 3 &&
    (switchNode.cases[0].body.statements[1] as AssignmentNode).target instanceof
      MemExpr,
);

const consumedCall = new CallExpr([0x100, 0x104], "getenv", [
  new ConstExpr([0, 0], "TERM"),
]);
const consumingCall = new CallExpr([0x104, 0x108], "puts", [consumedCall]);
const consumedStmts = [
  new ExprStmtNode([0x100, 0x104], consumedCall),
  new ExprStmtNode([0x104, 0x108], consumingCall),
];
filter.removeCallsConsumedByLaterExpressions(consumedStmts);
assert(
  "removes standalone call consumed by later expression",
  consumedStmts.length === 1 && consumedStmts[0].addrRange[0] === 0x104,
);

// --- flag-register write filtering ------------------------------------------

const flagLoopBody = new BlockNode([0x10, 0x20], [
  new ExprStmtNode(
    [0x10, 0x14],
    new CallExpr([0x10, 0x14], "printf", [new ConstExpr([0, 0], "%d")]),
  ),
  new AssignmentNode(
    [0x14, 0x18],
    new VarRefExpr([0, 0], "vf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Shr,
      new VarRefExpr([0, 0], "w20"),
      new ConstExpr([0, 0], 31),
    ),
  ),
]);
const flagLoop = new LoopNode(
  [0x10, 0x20],
  LoopType.For,
  undefined,
  new BinaryExpr(
    [0, 0],
    BinaryOperator.Ne,
    new VarRefExpr([0, 0], "w20"),
    new ConstExpr([0, 0], 3),
  ),
  undefined,
  flagLoopBody,
);
const flagStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  flagLoop,
  new ReturnNode([0x20, 0x24], new ConstExpr([0, 0], 3)),
];
filter.removeDeadFlagAssignments(flagStmts, isFlagReg);
assert(
  "removes dead flag write inside loop body",
  flagLoopBody.statements.length === 1 &&
    flagLoopBody.statements[0].kind === AstKind.ExprStmt,
);

const readFlagAssign = new AssignmentNode(
  [0x30, 0x34],
  new VarRefExpr([0, 0], "zf"),
  new ConstExpr([0, 0], 1),
);
const readFlagStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  readFlagAssign,
  new ReturnNode([0x34, 0x38], new VarRefExpr([0, 0], "zf")),
];
filter.removeDeadFlagAssignments(readFlagStmts, isFlagReg);
assert(
  "keeps flag write that is still read",
  readFlagStmts.length === 2 && readFlagStmts[0] === readFlagAssign,
);

// --- call-consumed argument setup -------------------------------------------

const argFilter = new PrologueEpilogueFilter(ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "A1", reg: "x1" }],
  reg_info: ["x0", "x1"].map((name, i) => ({ name, size: 64, offset: i * 64 })),
}));
const argSetupStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x40, 0x44],
    new VarRefExpr([0, 0], "x0"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x44, 0x48],
    new CallExpr([0x44, 0x48], "printf", [new ConstExpr([0, 0], "fmt")]),
  ),
];
argFilter.removeCallConsumedArgAssignments(argSetupStmts);
assert(
  "removes arg-register setup folded into call fact",
  argSetupStmts.length === 1 && argSetupStmts[0].kind === AstKind.ExprStmt,
);

{
  const setup = new AssignmentNode(
    [4, 8],
    new VarRefExpr([4, 8], "x0"),
    new ConstExpr([4, 8], 3),
  );
  const consume = new ExprStmtNode(
    [12, 16],
    new CallExpr([12, 16], "f", [new ConstExpr([12, 16], 4)]),
  );
  const nested = new AssignmentNode(
    [8, 12],
    new VarRefExpr([8, 12], "x8"),
    new CallExpr([8, 12], "g", []),
  );
  const body = [setup, nested, consume];
  argFilter.removeCallConsumedArgAssignments(body);
  assert("nested calls block argument cleanup", body.includes(setup));
  const joined = [new GotoNode([0, 4], 12), setup, consume];
  argFilter.removeCallConsumedArgAssignments(joined);
  assert("argument cleanup stops at a join", joined.includes(setup));
  const entry = [new GotoNode([0, 4], 4), setup, consume];
  argFilter.removeCallConsumedArgAssignments(entry);
  assert(
    "an entry on setup still executes the recovered argument",
    !entry.includes(setup),
  );
}
const spelledArgStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x50, 0x54],
    new VarRefExpr([0, 0], "x0"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x54, 0x58],
    new CallExpr([0x54, 0x58], "printf", [new VarRefExpr([0, 0], "x0")]),
  ),
];
argFilter.removeCallConsumedArgAssignments(spelledArgStmts);
assert(
  "keeps arg-register setup when call still spells the register",
  spelledArgStmts.length === 2,
);

const unrecoveredArgStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x60, 0x64],
    new VarRefExpr([0, 0], "x1"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x64, 0x68],
    new CallExpr([0x64, 0x68], "printf", [new ConstExpr([0, 0], "fmt")]),
  ),
];
argFilter.removeCallConsumedArgAssignments(unrecoveredArgStmts);
assert(
  "keeps arg-register setup when fact has no value for that slot",
  unrecoveredArgStmts.length === 2,
);

// --- consumed callsite spill stores -----------------------------------------

const spillBody = new BlockNode([0x70, 0x80], [
  new AssignmentNode(
    [0x70, 0x74],
    new VarRefExpr([0, 0], "var_0h"),
    new VarRefExpr([0, 0], "x20"),
  ),
  new ExprStmtNode(
    [0x74, 0x78],
    new CallExpr([0x74, 0x78], "printf", [
      new ConstExpr([0, 0], "fmt"),
      new VarRefExpr([0, 0], "x20"),
    ]),
  ),
]);
const spillLoop = new LoopNode(
  [0x70, 0x80],
  LoopType.For,
  undefined,
  undefined,
  undefined,
  spillBody,
);
filter.removeConsumedCallsiteStores([spillLoop], new Set([0x70]));
assert(
  "removes spill store consumed by callsite fact",
  spillBody.statements.length === 1 &&
    spillBody.statements[0].kind === AstKind.ExprStmt,
);

const namedSpill = new AssignmentNode(
  [0x90, 0x94],
  new VarRefExpr([0, 0], "arg"),
  new VarRefExpr([0, 0], "x8"),
);
const namedSpillStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  namedSpill,
  new ExprStmtNode(
    [0x94, 0x98],
    new CallExpr([0x94, 0x98], "printf", [
      new ConstExpr([0, 0], "fmt"),
      new VarRefExpr([0, 0], "arg"),
    ]),
  ),
];
filter.removeConsumedCallsiteStores(namedSpillStmts, new Set([0x90]));
assert(
  "keeps store whose variable still has readers",
  namedSpillStmts.length === 2 && namedSpillStmts[0] === namedSpill,
);

const consumedCallBody = new BlockNode([0xa0, 0xb0], [
  new ExprStmtNode(
    [0xa0, 0xa4],
    new CallExpr([0xa0, 0xa4], "CFStringGetLength", [
      new VarRefExpr([0, 0], "source"),
    ]),
  ),
  new ExprStmtNode(
    [0xa4, 0xa8],
    new CallExpr([0xa4, 0xa8], "CFStringGetMaximumSizeForEncoding", [
      new CallExpr([0xa0, 0xa4], "CFStringGetLength", [
        new VarRefExpr([0, 0], "source"),
      ]),
      new VarRefExpr([0, 0], "kCFStringEncodingUTF8"),
    ]),
  ),
]);
const consumedCallLoop = new LoopNode(
  [0xa0, 0xb0],
  LoopType.While,
  undefined,
  new ConstExpr([0, 0], 1),
  undefined,
  consumedCallBody,
);
filter.removeConsumedCallsiteStatements(
  [consumedCallLoop],
  new Set([0xa0]),
);
assert(
  "removes nested standalone calls consumed by callsite facts",
  consumedCallBody.statements.length === 1 &&
    consumedCallBody.statements[0].addrRange[0] === 0xa4,
);

const consumedBeforeRewrite = [
  new AssignmentNode(
    [0xa8, 0xac],
    new VarRefExpr([0, 0], "r1"),
    new MemberAccessExpr(
      [0, 0],
      new VarRefExpr([0, 0], "param0"),
      "type",
    ),
  ),
  new AssignmentNode(
    [0xac, 0xae],
    new VarRefExpr([0, 0], "r1"),
    new ConstExpr([0, 0], 0),
  ),
  new ReturnNode([0xae, 0xb0], new VarRefExpr([0, 0], "r1")),
];
filter.removeConsumedCallsiteStatements(
  consumedBeforeRewrite,
  new Set([0xa8]),
);
assert(
  "removes consumed assignments rewritten before their next read",
  consumedBeforeRewrite.length === 2 &&
    consumedBeforeRewrite[0].addrRange[0] === 0xac,
);

const terminalStores = [
  new AssignmentNode(
    [0xb0, 0xb2],
    new VarRefExpr([0, 0], "r1"),
    new VarRefExpr([0, 0], "env0"),
  ),
  new AssignmentNode(
    [0xb2, 0xb4],
    new VarRefExpr([0, 0], "r1"),
    new ConstExpr([0, 0], 0),
  ),
  new AssignmentNode(
    [0xb4, 0xb8],
    new VarRefExpr([0, 0], "r1"),
    new CallExpr([0xb4, 0xb8], "invoke", []),
  ),
  new ReturnNode([0xb8, 0xbc], new VarRefExpr([0, 0], "r1")),
];
filter.eliminateDeadCode(terminalStores);
assert(
  "removes overwritten plain stores in terminal case bodies",
  terminalStores.length === 2 &&
    terminalStores[0].addrRange[0] === 0xb4 &&
    terminalStores[1].kind === AstKind.Return,
);

const propertyStoreBase = [
  new AssignmentNode(
    [0xc0, 0xc4],
    new VarRefExpr([0, 0], "r2"),
    new MemberAccessExpr(
      [0, 0],
      new VarRefExpr([0, 0], "r2"),
      "publicModule",
    ),
  ),
  new AssignmentNode(
    [0xc4, 0xc8],
    new MemberAccessExpr(
      [0, 0],
      new VarRefExpr([0, 0], "r2"),
      "exports",
    ),
    new VarRefExpr([0, 0], "undefined"),
  ),
  new ThrowNode([0xc8, 0xcc], new VarRefExpr([0, 0], "error")),
];
filter.eliminateDeadCode(propertyStoreBase);
assert(
  "property store keeps its computed object base live",
  propertyStoreBase.length === 3 &&
    propertyStoreBase[0].addrRange[0] === 0xc0,
);

// A structured block must retain the same call-result folding as the outer
// statement list. This is the common shape after an early null check.
{
  const typedCall = new CallExpr(
    [0xb0, 0xb4],
    "CFStringGetCStringPtr",
    [new VarRefExpr([0, 0], "source")],
  );
  const resultAssignment = new AssignmentNode(
    [0xb4, 0xb8],
    new VarRefExpr([0, 0], "result"),
    new VarRefExpr([0, 0], "x0"),
  );
  const thenBlock = new BlockNode([0xb0, 0xb8], [
    new ExprStmtNode([0xb0, 0xb4], typedCall),
    ...Array.from(
      { length: 8 },
      (_, index) =>
        new AssignmentNode(
          [0xb1 + index, 0xb2 + index],
          new VarRefExpr([0, 0], `scratch_${index}`),
          new ConstExpr([0, 0], index),
        ),
    ),
    resultAssignment,
  ]);
  const nested = new IfNode(
    [0xb0, 0xbc],
    new VarRefExpr([0, 0], "source"),
    thenBlock,
  );
  resultFilter.foldCallResultsIntoAssignments([nested]);
  assert(
    "folds a call result into an assignment inside an if block",
    thenBlock.statements.length === 9 && resultAssignment.value === typedCall,
  );
}

{
  const oldCall = new CallExpr([0xc0, 0xc4], "old_value", []);
  const finalAssignment = new AssignmentNode(
    [0xcc, 0xd0],
    new VarRefExpr([0, 0], "result"),
    new VarRefExpr([0, 0], "x8"),
  );
  const statements = [
    new ExprStmtNode([0xc0, 0xc4], oldCall),
    new AssignmentNode(
      [0xc4, 0xc8],
      new VarRefExpr([0, 0], "x8"),
      new VarRefExpr([0, 0], "x0"),
    ),
    new AssignmentNode(
      [0xc8, 0xcc],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 7),
    ),
    finalAssignment,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "does not fold through an overwritten call-result alias",
    statements.length === 3 && statements[0] instanceof AssignmentNode &&
      statements[0].target instanceof VarRefExpr &&
      statements[0].target.name === "x8" && statements[0].value === oldCall &&
      statements[1] instanceof AssignmentNode &&
      statements[1].value instanceof ConstExpr &&
      finalAssignment.value instanceof VarRefExpr &&
      finalAssignment.value.name === "x8",
  );
}

{
  const call = new CallExpr([0xd0, 0xd4], "shared_value", []);
  const alias = new AssignmentNode(
    [0xd4, 0xd8],
    new VarRefExpr([0, 0], "x8"),
    new VarRefExpr([0, 0], "x0"),
  );
  const first = new AssignmentNode(
    [0xd8, 0xdc],
    new VarRefExpr([0, 0], "first"),
    new VarRefExpr([0, 0], "x8"),
  );
  const second = new AssignmentNode(
    [0xdc, 0xe0],
    new VarRefExpr([0, 0], "second"),
    new VarRefExpr([0, 0], "x8"),
  );
  const statements = [
    new ExprStmtNode([0xd0, 0xd4], call),
    alias,
    first,
    second,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "anchors a multiply-consumed call result at its alias definition",
    statements.length === 3 && alias.value === call &&
      first.value instanceof VarRefExpr && second.value instanceof VarRefExpr,
  );
}

{
  const call = new CallExpr([0xe0, 0xe4], "make_value", []);
  const declaration = new VariableDeclNode(
    [0xd4, 0xd8],
    "result",
    TypeInfo.integer(64),
    new VarRefExpr([0, 0], "x0"),
  );
  const statements = [new ExprStmtNode([0xd0, 0xd4], call), declaration];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "folds a call result consumed by a variable declaration",
    statements.length === 1 && declaration.initializer === call,
  );
}

{
  const voidCall = new CallExpr(
    [0xf0, 0xf4],
    "append_value",
    [],
    new TypeInfo("void", 0),
  );
  const consumer = new AssignmentNode(
    [0xf4, 0xf8],
    new VarRefExpr([0, 0], "saved"),
    new VarRefExpr([0, 0], "x0"),
  );
  const statements = [new ExprStmtNode([0xf0, 0xf4], voidCall), consumer];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "does not invent a value for a void-returning call",
    statements.length === 2 && consumer.value instanceof VarRefExpr,
  );
}

{
  const call = new CallExpr([0x100, 0x104], "shared_declaration", []);
  const first = new VariableDeclNode(
    [0x104, 0x108],
    "first",
    TypeInfo.integer(64),
    new VarRefExpr([0, 0], "x0"),
  );
  const second = new VariableDeclNode(
    [0x108, 0x10c],
    "second",
    TypeInfo.integer(64),
    new VarRefExpr([0, 0], "x0"),
  );
  const statements: AstNode[] = [
    new ExprStmtNode([0x100, 0x104], call),
    first,
    second,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "anchors a multiply-consumed declaration result in the return register",
    statements.length === 3 && statements[0] instanceof AssignmentNode &&
      statements[0].target instanceof VarRefExpr &&
      statements[0].target.name === "x0" && statements[0].value === call &&
      first.initializer instanceof VarRefExpr &&
      second.initializer instanceof VarRefExpr,
  );
}

{
  const voidCall = new CallExpr(
    [0x110, 0x114],
    "swift_void",
    [],
    new TypeInfo("Void", 0),
  );
  const consumer = new AssignmentNode(
    [0x114, 0x118],
    new VarRefExpr([0, 0], "saved"),
    new VarRefExpr([0, 0], "x0"),
  );
  const statements = [new ExprStmtNode([0x110, 0x114], voidCall), consumer];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "does not invent a value for a Swift Void call",
    statements.length === 2 && statements[0] instanceof ExprStmtNode &&
      consumer.value instanceof VarRefExpr,
  );
}

{
  const call = new CallExpr([0x120, 0x124], "side_effect", []);
  const sum = new AssignmentNode(
    [0x124, 0x128],
    new VarRefExpr([0, 0], "sum"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Add,
      new VarRefExpr([0, 0], "x0"),
      new VarRefExpr([0, 0], "x0"),
    ),
  );
  const statements = [new ExprStmtNode([0x120, 0x124], call), sum];
  resultFilter.foldCallResultsIntoAssignments(statements);
  assert(
    "does not duplicate a call used twice by one expression",
    statements.length === 2 && statements[0] instanceof AssignmentNode &&
      statements[0].value === call && sum.value instanceof BinaryExpr &&
      sum.value.left instanceof VarRefExpr &&
      sum.value.right instanceof VarRefExpr,
  );
}

{
  const call = new CallExpr([0x130, 0x134], "return_side_effect", []);
  const returned = new ReturnNode(
    [0x134, 0x138],
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Add,
      new VarRefExpr([0, 0], "x0"),
      new VarRefExpr([0, 0], "x0"),
    ),
  );
  const statements: AstNode[] = [
    new ExprStmtNode([0x130, 0x134], call),
    returned,
  ];
  resultFilter.foldReturnRegisterUses(statements);
  assert(
    "does not duplicate a call used twice by a return expression",
    statements.length === 2 && statements[0] instanceof AssignmentNode &&
      statements[0].value === call && returned.expr instanceof BinaryExpr &&
      returned.expr.left instanceof VarRefExpr &&
      returned.expr.right instanceof VarRefExpr,
  );
}

{
  const call = new CallExpr(
    [0x140, 0x144],
    "make_buffer",
    [],
    new TypeInfo("void *", 64, true),
  );
  const tableReload = new AssignmentNode(
    [0x144, 0x148],
    new VarRefExpr([0, 0], "x8"),
    new MemExpr([0, 0], new VarRefExpr([0, 0], "env")),
  );
  const savedResult = new AssignmentNode(
    [0x148, 0x14c],
    new VarRefExpr([0, 0], "x21"),
    new VarRefExpr([0, 0], "x0"),
  );
  const nextCall = new ExprStmtNode(
    [0x14c, 0x150],
    new CallExpr([0x14c, 0x150], "next_call", []),
  );
  const use = new ReturnNode([0x150, 0x154], new VarRefExpr([0, 0], "x21"));
  const statements = [
    new ExprStmtNode([0x140, 0x144], call),
    tableReload,
    savedResult,
    nextCall,
    use,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  const anchored = statements[0] as AssignmentNode;
  assert(
    "anchors a deferred call result before the next call boundary",
    statements.length === 4 && anchored instanceof AssignmentNode &&
      anchored.target instanceof VarRefExpr && anchored.target.name === "x21" &&
      anchored.value === call && statements[1] === tableReload &&
      statements[2] === nextCall && statements[3] === use,
  );
}

{
  const call = new CallExpr(
    [0x160, 0x164],
    "make_conditional_buffer",
    [],
    new TypeInfo("void *", 64, true),
  );
  const tableReload = new AssignmentNode(
    [0x164, 0x168],
    new VarRefExpr([0, 0], "x8"),
    new MemExpr([0, 0], new VarRefExpr([0, 0], "table")),
  );
  const savedResult = new AssignmentNode(
    [0x16c, 0x170],
    new VarRefExpr([0, 0], "x20"),
    new VarRefExpr([0, 0], "x0"),
  );
  const conditional = new IfNode(
    [0x168, 0x174],
    new VarRefExpr([0, 0], "enabled"),
    new BlockNode([0x16c, 0x174], [savedResult]),
  );
  const statements = [
    new ExprStmtNode([0x160, 0x164], call),
    tableReload,
    conditional,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  const anchored = statements[0] as AssignmentNode;
  assert(
    "anchors a call whose result is read inside following control flow",
    statements.length === 3 && anchored instanceof AssignmentNode &&
      anchored.target instanceof VarRefExpr && anchored.target.name === "x0" &&
      anchored.value === call && statements[1] === tableReload &&
      statements[2] === conditional &&
      savedResult.value instanceof VarRefExpr &&
      savedResult.value.name === "x0",
  );
}

{
  const call = new CallExpr([0x180, 0x184], "make_shared_value", []);
  const copyX8 = new AssignmentNode(
    [0x184, 0x188],
    new VarRefExpr([0, 0], "x8"),
    new VarRefExpr([0, 0], "x0"),
  );
  const copyX9 = new AssignmentNode(
    [0x188, 0x18c],
    new VarRefExpr([0, 0], "x9"),
    new VarRefExpr([0, 0], "x0"),
  );
  const conditional = new IfNode(
    [0x18c, 0x198],
    new VarRefExpr([0, 0], "enabled"),
    new BlockNode([0x190, 0x198], [
      new ReturnNode(
        [0x190, 0x194],
        new BinaryExpr(
          [0, 0],
          BinaryOperator.Add,
          new VarRefExpr([0, 0], "x8"),
          new VarRefExpr([0, 0], "x9"),
        ),
      ),
    ]),
  );
  const statements = [
    new ExprStmtNode([0x180, 0x184], call),
    copyX8,
    copyX9,
    conditional,
  ];
  resultFilter.foldCallResultsIntoAssignments(statements);
  const anchored = statements[0] as AssignmentNode;
  assert(
    "keeps multiple aliases feeding a following control region",
    statements.length === 4 && anchored instanceof AssignmentNode &&
      anchored.target instanceof VarRefExpr && anchored.target.name === "x0" &&
      anchored.value === call && statements[1] === copyX8 &&
      statements[2] === copyX9 && statements[3] === conditional,
  );
}

{
  const call = new CallExpr([0x140, 0x144], "foo", []);
  const overwrite = new AssignmentNode(
    [0x144, 0x148],
    new VarRefExpr([0, 0], "x0"),
    new ConstExpr([0, 0], 7),
  );
  const returnValue = new VarRefExpr([0, 0], "x0");
  const returned = new ReturnNode([0x148, 0x14c], returnValue);
  const statements = [
    new ExprStmtNode([0x140, 0x144], call),
    overwrite,
    returned,
  ];
  resultFilter.foldReturnRegisterUses(statements);
  assert(
    "does not fold a call across a primary return-register definition",
    statements.length === 3 && statements[1] === overwrite &&
      returned.expr === returnValue,
  );
}

{
  const call = new CallExpr([0x150, 0x154], "nested_result", []);
  const returned = new ReturnNode(
    [0x154, 0x158],
    new VarRefExpr([0, 0], "x0"),
  );
  const thenBlock = new BlockNode([0x150, 0x158], [
    new ExprStmtNode([0x150, 0x154], call),
    returned,
  ]);
  const statements = [
    new IfNode(
      [0x150, 0x15c],
      new VarRefExpr([0, 0], "condition"),
      thenBlock,
    ),
  ];
  resultFilter.foldReturnRegisterUses(statements);
  assert(
    "folds and removes a call consumed by a return in a nested block",
    thenBlock.statements.length === 1 && thenBlock.statements[0] === returned &&
      returned.expr === call,
  );
}

// removeOverwrittenRegisterAssignments: a pure flag store whose value is overwritten
// before any read is dead; a read (even one, elsewhere) no longer keeps every
// intermediate store alive.
const flag = (name: string, v: number) =>
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], name),
    new ConstExpr([0, 0], v),
  );
{
  const vfDead = flag("vf", 1);
  const vfRedef = flag("vf", 3);
  const list: AstNode[] = [
    vfDead,
    new AssignmentNode(
      [1, 2],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 2),
    ),
    vfRedef,
    new ReturnNode([3, 4], new VarRefExpr([0, 0], "x8")),
  ];
  new AstFixup().removeOverwrittenRegisterAssignments(
    list,
    ArchModel.fromRegisterProfile(),
  );
  assert(
    "removes a flag store overwritten before any read",
    !list.includes(vfDead) && list.includes(vfRedef),
  );
}
{
  const vfLive = flag("vf", 1);
  const read = new AssignmentNode(
    [1, 2],
    new VarRefExpr([0, 0], "nf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Or,
      new VarRefExpr([0, 0], "vf"),
      new ConstExpr([0, 0], 0),
    ),
  );
  const list: AstNode[] = [
    vfLive,
    read,
    new ReturnNode([2, 3], new VarRefExpr([0, 0], "nf")),
  ];
  new AstFixup().removeOverwrittenRegisterAssignments(
    list,
    ArchModel.fromRegisterProfile(),
  );
  assert(
    "keeps a flag store read before its redefinition",
    list.includes(vfLive),
  );
}
{
  const vfSelf = new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "vf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Or,
      new VarRefExpr([0, 0], "vf"),
      new ConstExpr([0, 0], 1),
    ),
  );
  const list: AstNode[] = [vfSelf, flag("vf", 2)];
  new AstFixup().removeOverwrittenRegisterAssignments(
    list,
    ArchModel.fromRegisterProfile(),
  );
  assert("keeps a self-referential flag store", list.includes(vfSelf));
}
{
  const vfCond = flag("vf", 1);
  const ifNode = new IfNode(
    [1, 2],
    new VarRefExpr([0, 0], "c"),
    new BlockNode([1, 2], [
      new AssignmentNode(
        [1, 2],
        new VarRefExpr([0, 0], "y"),
        new VarRefExpr([0, 0], "vf"),
      ),
    ]),
  );
  const list: AstNode[] = [vfCond, ifNode, flag("vf", 2)];
  new AstFixup().removeOverwrittenRegisterAssignments(
    list,
    ArchModel.fromRegisterProfile(),
  );
  assert(
    "keeps a flag store read inside a following conditional",
    list.includes(vfCond),
  );
}

// -- runtime-noise elision must run BEFORE call-result folding ----------------
// Regression guard for the Swift PasswordCheck closure. Result folding now
// preserves a callee-saved copy of a bare call (`noise(); x21 = x0`) as an
// explicit `x21 = noise()` assignment. removeRuntimeNoiseCalls only strips
// bare ExprStmt calls, so once a noise call has been folded into an
// assignment it can no longer be seen — the dead result assignment survives
// and corrupts downstream structuring (empty if-arms, duplicated tails).
// The Structurer therefore elides runtime noise first; these tests pin that
// ordering so it cannot silently regress again.
{
  const NOISE = "sym.imp.___swift_instantiateConcreteTypeFromMangledName";
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [
      { role_str: "A0", reg: "x0" },
      { role_str: "R0", reg: "x0" },
      { role_str: "SP", reg: "sp" },
    ],
    reg_info: [
      { name: "x0", size: 64 },
      { name: "x21", size: 64 },
      { name: "sp", size: 64 },
    ],
  });
  const orderFilter = new PrologueEpilogueFilter(arch);

  // `noise()` returns a metadata pointer into x0; `x21 = x0` is the
  // callee-saved copy whose value is never read again (a dead store).
  const scenario = (): import("../src/ast/HighLevelAST.ts").AstNode[] => [
    new ExprStmtNode(
      [0, 4],
      new CallExpr([0, 4], NOISE, [], TypeInfo.integer(64)),
    ),
    new AssignmentNode(
      [4, 8],
      new VarRefExpr([4, 8], "x21"),
      new VarRefExpr([4, 8], "x0"),
    ),
  ];

  const containsCallTo = (node: any, name: string): boolean => {
    if (!node || typeof node !== "object") return false;
    if (node.kind === AstKind.Call && node.func === name) return true;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        if (value.some((child) => containsCallTo(child, name))) return true;
      } else if (value && typeof value === "object") {
        if (containsCallTo(value, name)) return true;
      }
    }
    return false;
  };

  // Correct order (as the Structurer runs it): elide noise, then fold.
  const fixed = scenario();
  removeRuntimeNoiseCalls(fixed);
  orderFilter.foldCallResultsIntoAssignments(fixed);
  assert(
    "noise call is elided when noise removal runs before result folding",
    !fixed.some((s) => containsCallTo(s, NOISE)),
  );

  // Wrong order: folding first hides the noise call inside an assignment,
  // so removal can no longer reach it. This documents why the order matters.
  const wrong = scenario();
  orderFilter.foldCallResultsIntoAssignments(wrong);
  removeRuntimeNoiseCalls(wrong);
  assert(
    "folding before noise removal strands the noise call (hazard)",
    wrong.some((s) => containsCallTo(s, NOISE)),
  );
}

// Pure identity self-assignments (`x = x;`) are no-ops that survive dead-code
// removal (the name is read elsewhere) but read as noise. declaration cleanup
// drops them anywhere in the tree, including nested try/catch bodies, while
// leaving genuine copies and pointer stores untouched.
{
  const selfAssign = new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 1], "arg2"),
    new VarRefExpr([0, 1], "arg2"),
  );
  const realCopy = new AssignmentNode(
    [1, 2],
    new VarRefExpr([1, 2], "a"),
    new VarRefExpr([1, 2], "b"),
  );
  const nestedSelf = new AssignmentNode(
    [2, 3],
    new VarRefExpr([2, 3], "x8"),
    new VarRefExpr([2, 3], "x8"),
  );
  const block = new BlockNode([2, 4], [nestedSelf]);
  const ptrStore = new AssignmentNode(
    [4, 5],
    new MemExpr([4, 5], new VarRefExpr([4, 5], "p")),
    new MemExpr([4, 5], new VarRefExpr([4, 5], "p")),
  );
  const stmts = [selfAssign, realCopy, block, ptrStore];
  new AstFixup().mergeDeclarationsWithFirstAssignment(stmts);
  assert(
    "declaration cleanup drops a top-level x = x",
    !stmts.includes(selfAssign),
  );
  assert(
    "declaration cleanup keeps a genuine copy a = b",
    stmts.includes(realCopy),
  );
  assert(
    "declaration cleanup recurses into nested blocks",
    block.statements.length === 0,
  );
  assert(
    "declaration cleanup leaves a *(p) = *(p) pointer store alone",
    stmts.includes(ptrStore),
  );
}

{
  const callback = new CallExpr([0, 1], "sym.imp.swift_release", []);
  callback.callee = new VarRefExpr([0, 1], "callback");
  const stmts = [new ExprStmtNode([0, 1], callback)];
  removeRuntimeNoiseCalls(stmts);
  assert(
    "expression callees are not runtime calls merely because of their raw name",
    stmts.length === 1,
  );
}

// Preserve the memory effect while removing only an unused full-width register
// temporary from a consecutive read/modify/write.
{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "x0" }],
    reg_info: [
      { type_str: "gpr", name: "x0", size: 64, offset: 0 },
      {
        type_str: "gpr",
        name: "x8",
        size: 64,
        offset: 64,
      },
      { type_str: "gpr", name: "w8", size: 32, offset: 64 },
      { type_str: "gpr", name: "rax", size: 64, offset: 256 },
      { type_str: "gpr", name: "ah", size: 8, offset: 264 },
    ],
  });
  const pass = new PrologueEpilogueFilter(arch);
  const ref = (name: string) => new VarRefExpr([10, 13], name);
  const memory = (name = "global.counter", bits = 64) =>
    new MemExpr([10, 13], ref(name), TypeInfo.integer(bits));
  const make = (name = "x8"): AstNode[] => [
    new AssignmentNode([10, 11], ref(name), memory()),
    new AssignmentNode(
      [11, 12],
      ref(name),
      new BinaryExpr(
        [11, 12],
        BinaryOperator.Add,
        ref(name),
        new ConstExpr([11, 12], 1),
      ),
    ),
    new AssignmentNode([12, 13], memory(), ref(name)),
    new ReturnNode([14, 15]),
  ];
  const folded = make();
  pass.foldTerminalMemoryUpdates(folded);
  assert(
    "dead RMW temporaries fold without deleting the ordinary global store",
    folded.length === 2 && folded[0] instanceof AssignmentNode &&
      (folded[0] as AssignmentNode).target instanceof MemExpr &&
      (folded[0] as AssignmentNode).value.toString() ===
        "(*global.counter + 1)",
  );
  const reject = (label: string, mutate: (nodes: AstNode[]) => void) => {
    const nodes = make();
    mutate(nodes);
    const count = nodes.length;
    pass.foldTerminalMemoryUpdates(nodes);
    assert(`retains a memory update ${label}`, nodes.length === count);
  };
  reject(
    "whose temporary is returned through an alias",
    (nodes) => nodes[3] = new ReturnNode([14, 15], ref("w8")),
  );
  reject("whose temporary supplies the address", (nodes) => {
    (nodes[0] as AssignmentNode).value = memory("x8");
    (nodes[2] as AssignmentNode).target = memory("x8");
  });
  reject(
    "whose store width differs",
    (nodes) =>
      (nodes[2] as AssignmentNode).target = memory("global.counter", 32),
  );
  reject(
    "whose load narrows the register",
    (nodes) =>
      (nodes[0] as AssignmentNode).value = memory("global.counter", 32),
  );
  reject(
    "with a control entry in its middle",
    (nodes) => nodes.unshift(new GotoNode([1, 2], 11)),
  );
  reject(
    "whose temporary crosses an unresolved edge",
    (nodes) => nodes[3] = new GotoNode([14, 15], 100),
  );
  reject(
    "whose address has effects",
    (nodes) =>
      (nodes[0] as AssignmentNode).value = new MemExpr(
        [10, 11],
        new CallExpr([10, 11], "address", []),
        TypeInfo.integer(64),
      ),
  );
  reject(
    "whose following call may consume implicit registers",
    (nodes) =>
      nodes.splice(
        3,
        0,
        new ExprStmtNode([13, 14], new CallExpr([13, 14], "unknown", [])),
      ),
  );
  reject("whose value is a pointer", (nodes) => {
    (nodes[0] as AssignmentNode).value.typeInfo = TypeInfo.pointer(
      TypeInfo.integer(64),
    );
  });
  reject("whose value is floating point", (nodes) => {
    (nodes[0] as AssignmentNode).value.typeInfo = new TypeInfo("double", 64);
  });
  const shiftedAlias = make("ah");
  (shiftedAlias[0] as AssignmentNode).value = memory("rax", 8);
  (shiftedAlias[2] as AssignmentNode).target = memory("rax", 8);
  pass.foldTerminalMemoryUpdates(shiftedAlias);
  assert(
    "RMW addresses using a shifted overlapping register remain intact",
    shiftedAlias.length === 4,
  );
  reject("whose arithmetic temporary is floating point", (nodes) => {
    (nodes[0] as AssignmentNode).target.typeInfo = new TypeInfo("double", 64);
    (nodes[1] as AssignmentNode).value.typeInfo = new TypeInfo("double", 64);
  });
  reject("whose increment constant is floating point", (nodes) => {
    ((nodes[1] as AssignmentNode).value as BinaryExpr).right.typeInfo =
      new TypeInfo("double", 64);
  });
  for (const bank of ["fpu", undefined]) {
    const regs = ArchModel.fromRegisterProfile({
      reg_info: [{ name: "x8", size: 64, offset: 64, type_str: bank }],
    });
    const floating = make();
    new PrologueEpilogueFilter(regs).foldTerminalMemoryUpdates(floating);
    assert(
      `RMW folding requires a proved integer register bank (${bank})`,
      floating.length === 4,
    );
  }
  const implicitReturn = make("x0");
  pass.foldTerminalMemoryUpdates(implicitReturn);
  assert(
    "RMW folding preserves implicit ABI returns",
    implicitReturn.length === 4,
  );
}

{
  const reg = (name: string) => new VarRefExpr([0, 0], name);
  const setup = new AssignmentNode(
    [30, 34],
    reg("x0"),
    new ConstExpr([30, 34], "late-case"),
  );
  const list: AstNode[] = [
    new GotoNode([1, 2], 30),
    new ExprStmtNode([10, 14], new CallExpr([10, 14], "puts", [reg("x0")])),
    new ReturnNode([14, 18]),
    setup,
    new GotoNode([34, 38], 10),
  ];
  const reduced = filter.reduceToMeaningful(list);
  assert(
    "late case argument assignments survive backward edges to a shared call",
    reduced.includes(setup),
  );
  const full = new PrologueEpilogueFilter(
    ArchModel.fromRegisterProfile({
      reg_info: [{ name: "x8", size: 64, offset: 0 }, {
        name: "w8",
        size: 32,
        offset: 0,
      }],
    }),
  );
  const base = new AssignmentNode(
    [30, 34],
    reg("x8"),
    new ConstExpr([30, 34], 0x10000),
  );
  const selfUpdate = new AssignmentNode(
    [34, 38],
    reg("x8"),
    new BinaryExpr(
      [34, 38],
      BinaryOperator.Add,
      reg("x8"),
      new ConstExpr([34, 38], 4),
    ),
  );
  const branchRead = new IfNode(
    [20, 40],
    reg("condition"),
    new BlockNode([20, 40], [
      base,
      selfUpdate,
      new ExprStmtNode(
        [38, 40],
        new CallExpr([38, 40], "consume", [reg("w8")]),
      ),
    ]),
  );
  full.reduceToMeaningful([branchRead]);
  assert(
    "address setup remains live through self updates and width-alias reads",
    branchRead.thenBlock.statements.includes(base),
  );
  const dead = new AssignmentNode(
    [30, 34],
    reg("x0"),
    new ConstExpr([30, 34], "dead"),
  );
  const overwritten = new AssignmentNode(
    [34, 38],
    reg("x0"),
    new ConstExpr([34, 38], "live"),
  );
  const output = filter.reduceToMeaningful([
    new GotoNode([1, 2], 30),
    dead,
    overwritten,
    new GotoNode([38, 42], 1000),
  ]);
  assert(
    "a full overwrite still kills an unused pre-goto value",
    !output.includes(dead) && output.includes(overwritten),
  );
}

{
  const reg = (name: string) => new VarRefExpr([0, 0], name);
  const setup = (addr: number, name = "x8") =>
    new AssignmentNode([addr, addr + 4], reg(name), new ConstExpr([0, 0], 7));
  const branchTo = (target: number) =>
    new IfNode(
      [40, 48],
      reg("condition"),
      new BlockNode([44, 48], [new GotoNode([44, 48], target)]),
    );
  const overwritten = setup(30);
  const killAtLanding = setup(10);
  const withoutRead = filter.reduceToMeaningful([
    killAtLanding,
    new ReturnNode([14, 18], reg("x8")),
    overwritten,
    branchTo(10),
    new ReturnNode([48, 52]),
  ]);
  assert(
    "backward branch destinations kill a stale register before reading it",
    !withoutRead.includes(overwritten),
  );

  const live = setup(30);
  const withRead = filter.reduceToMeaningful([
    new ReturnNode([10, 14], reg("x8")),
    live,
    branchTo(10),
    new ReturnNode([48, 52]),
  ]);
  assert(
    "a nested backward branch keeps a register read at its destination",
    withRead.includes(live),
  );

  const dead = setup(30);
  const cycle = filter.reduceToMeaningful([
    new GotoNode([10, 14], 10),
    dead,
    new GotoNode([34, 38], 10),
  ]);
  assert(
    "a closed backward cycle without reads does not keep dead registers",
    !cycle.includes(dead),
  );

  const external = setup(30);
  const unknown = filter.reduceToMeaningful([
    external,
    new GotoNode([34, 38], 1000),
  ]);
  assert(
    "unresolved goto destinations retain possible live-out register values",
    unknown.includes(external),
  );

  const throughElse = setup(30);
  const onlyThenKills = new IfNode(
    [40, 56],
    reg("condition"),
    new BlockNode([44, 48], [setup(44)]),
  );
  const continued = filter.reduceToMeaningful([
    new GotoNode([1, 2], 30),
    throughElse,
    onlyThenKills,
    new ReturnNode([56, 60], reg("x8")),
  ]);
  assert(
    "an overwrite in one branch does not kill the value on the other path",
    continued.includes(throughElse),
  );
}

{
  const ref = (name: string) => new VarRefExpr([0, 0], name);
  const source = new AssignmentNode(
    [30, 34],
    ref("x8"),
    new ConstExpr([0, 0], 7),
  );
  const spill = new AssignmentNode([34, 38], ref("x9"), ref("x8"));
  const reduced = filter.reduceToMeaningful([
    source,
    spill,
    new ReturnNode([38, 42]),
    new GotoNode([44, 48], 30),
  ]);
  assert(
    "discarded spill copies do not keep dead register producers alive",
    !reduced.includes(source) && !reduced.includes(spill),
  );

  const argument = new AssignmentNode(
    [30, 34],
    ref("x8"),
    new ConstExpr([0, 0], 7),
  );
  const gap = filter.reduceToMeaningful([
    argument,
    new GotoNode([34, 38], 50),
    new ExprStmtNode(
      [60, 64],
      new CallExpr([60, 64], "consume", [ref("x8")]),
    ),
    new ReturnNode([64, 68]),
  ]);
  assert(
    "destinations consumed into an address gap continue at the next statement",
    gap.includes(argument),
  );

  const interior = new AssignmentNode(
    [30, 34],
    ref("x8"),
    new ConstExpr([0, 0], 7),
  );
  const unknownInterior = filter.reduceToMeaningful([
    interior,
    new GotoNode([34, 38], 62),
    new AssignmentNode(
      [60, 68],
      new MemExpr([60, 68], ref("global")),
      new ConstExpr([0, 0], 1),
    ),
    new ReturnNode([68, 72]),
  ]);
  assert(
    "a jump into the middle of a retained expression has unknown live-out",
    unknownInterior.includes(interior),
  );
}

{
  for (const edge of [new BreakNode([10, 14]), new ContinueNode([10, 14])]) {
    const address = new AssignmentNode(
      [30, 34],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 0x100000),
    );
    const loop = new LoopNode(
      [1, 40],
      LoopType.While,
      undefined,
      undefined,
      undefined,
      new BlockNode([1, 40], [
        new GotoNode([1, 2], 30),
        edge,
        address,
        new GotoNode([34, 38], 10),
      ]),
    );
    filter.reduceToMeaningful([
      loop,
      new ExprStmtNode(
        [40, 44],
        new CallExpr([40, 44], "consume", [new VarRefExpr([0, 0], "x8")]),
      ),
    ]);
    assert(
      `nested ${edge.kind} edges retain possible enclosing live-out values`,
      loop.body.statements.includes(address),
    );
  }
}

{
  for (
    const edge of [
      new ReturnNode([34, 38]),
      new ThrowNode([34, 38], new VarRefExpr([34, 38], "error")),
    ]
  ) {
    const address = new AssignmentNode(
      [30, 34],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 0x100000),
    );
    const protectedRegion = new TryNode(
      [30, 48],
      new BlockNode([30, 38], [address, edge]),
      undefined,
      undefined,
      new BlockNode([40, 48], [
        new ExprStmtNode(
          [40, 44],
          new CallExpr([40, 44], "consume", [new VarRefExpr([0, 0], "x8")]),
        ),
      ]),
    );
    filter.reduceToMeaningful([protectedRegion]);
    assert(
      `a nested ${edge.kind} preserves address values read while unwinding finally`,
      protectedRegion.tryBlock.statements.includes(address),
    );
  }
  for (const callee of ["x8", "(*x8)"]) {
    const address = new AssignmentNode(
      [30, 34],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 0x100000),
    );
    const loop = new LoopNode(
      [1, 40],
      LoopType.While,
      undefined,
      undefined,
      undefined,
      new BlockNode([1, 40], [
        new GotoNode([1, 2], 30),
        new BreakNode([10, 14]),
        address,
        new GotoNode([34, 38], 10),
      ]),
    );
    filter.reduceToMeaningful([
      loop,
      new ExprStmtNode([40, 44], new CallExpr([40, 44], callee, [])),
    ]);
    assert(
      `raw indirect callee ${callee} keeps an enclosing address value live`,
      loop.body.statements.includes(address),
    );
  }
}

{
  for (const callee of ["x8", "(*x8)"]) {
    const address = new AssignmentNode(
      [30, 34],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 0x100000),
    );
    const reduced = filter.reduceToMeaningful([
      new ExprStmtNode([10, 14], new CallExpr([10, 14], callee, [])),
      new ReturnNode([14, 18]),
      address,
      new GotoNode([34, 38], 10),
    ]);
    assert(
      `backward calls through raw callee ${callee} keep their register definition`,
      reduced.includes(address),
    );
  }
}

// A shrink-wrapped arm64 call saves and restores FP/LR on one path only.
{
  const r: [number, number] = [8, 12];
  const ref = (name: string) => new VarRefExpr(r, name);
  const stack = (offset: number) =>
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      ref("sp"),
      new ConstExpr(r, offset),
    );
  const slot = (offset: number) =>
    new MemExpr(r, stack(offset), TypeInfo.integer(64));
  function branch(
    arg = "x0",
    pop = 16,
    restore = 8,
    preserve = false,
    syscall = false,
  ) {
    const call = new CallExpr(r, "release", [ref(arg)]);
    if (syscall) call.callKind = "syscall";
    const list = [
      new AssignmentNode(r, ref("sp"), stack(-16)),
      new AssignmentNode(r, slot(0), ref("fp")),
      new AssignmentNode(r, slot(8), ref("lr")),
      new AssignmentNode(r, ref("fp"), ref("sp")),
      new ExprStmtNode(r, call),
      new AssignmentNode([16, 20], ref("fp"), slot(0)),
      new AssignmentNode([16, 20], ref("lr"), slot(restore)),
      new AssignmentNode([16, 20], ref("sp"), stack(pop)),
      new ReturnNode(r, new ConstExpr(r, 4)),
    ];
    new PrologueEpilogueFilter(undefined, preserve).filter([
      new IfNode(r, ref("ready"), new BlockNode(r, list)),
    ]);
    return list;
  }
  const compact = branch();
  assert(
    "remove the balanced frame around a conditional call",
    compact.length === 2 && compact[0] instanceof ExprStmtNode &&
      compact[1] instanceof ReturnNode,
  );
  assert("keep an observable frame", branch("fp").length === 9);
  assert("keep unbalanced stack adjustments", branch("x0", 8).length === 9);
  assert("keep an unmatched restore", branch("x0", 16, 0).length === 9);
  assert("respect custom frames", branch("x0", 16, 8, true).length === 9);
  assert(
    "preserve implicit syscall inputs",
    branch("x0", 16, 8, false, true).length === 9,
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: ["fp", "lr", "sp"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
    alias_info: [{ role_str: "BP", reg: "fp" }, { role_str: "LR", reg: "lr" }, {
      role_str: "SP",
      reg: "sp",
    }],
  });
  const r: [number, number] = [4, 8];
  const v = (s: string) => new VarRefExpr(r, s);
  const fpSave = new AssignmentNode(r, v("saved_fp"), v("fp"));
  const lrSave = new AssignmentNode(r, v("saved_lr"), v("lr"));
  const setup = new AssignmentNode(
    [8, 12],
    v("fp"),
    new BinaryExpr(r, BinaryOperator.Add, v("sp"), new ConstExpr(r, 48)),
  );
  const loop = new LoopNode(
    [12, 20],
    LoopType.DoWhile,
    undefined,
    v("again"),
    undefined,
    new BlockNode(r, [new GotoNode([16, 20], 24)]),
  );
  const keep = (tail: AstNode) =>
    new PrologueEpilogueFilter(arch).filter([fpSave, lrSave, setup, loop, tail])
      .includes(setup);
  assert(
    "nested goto does not keep an unobserved saved frame",
    !keep(new ReturnNode([24, 28], v("n"))),
  );
  assert(
    "a frame read keeps its setup",
    keep(new ReturnNode([24, 28], v("fp"))),
  );
  assert(
    "a backward edge to the save keeps its setup",
    keep(new GotoNode([24, 28], 4)),
  );
}

// A comparison can leave both a flag assignment using the result
// register and a branch containing a reconstructed copy of the call.
for (const same of [true, false]) {
  const read = new CallExpr([0x700, 0x704], "read_next", []);
  const flag = new AssignmentNode(
    [0x704, 0x708],
    new VarRefExpr([0x704, 0x708], "flag"),
    new BinaryExpr(
      [0x704, 0x708],
      BinaryOperator.Lt,
      new VarRefExpr([0x704, 0x708], "x0"),
      new ConstExpr([0x704, 0x708], 1),
    ),
  );
  const test = new BinaryExpr(
    [0x708, 0x70c],
    BinaryOperator.Eq,
    new CallExpr(same ? read.addrRange : [0x708, 0x70c], "read_next", []),
    new ConstExpr([0x708, 0x70c], 1),
  );
  const guard = new IfNode(
    [0x708, 0x70c],
    test,
    new BlockNode([0x70c, 0x710], []),
  );
  const list: AstNode[] = [new ExprStmtNode(read.addrRange, read), flag, guard];
  resultFilter.foldCallResultsIntoAssignments(list);
  resultFilter.removeCallsConsumedByLaterExpressions(list);
  assert(
    "a flag and branch share only the same call site " + same,
    (list.join(" ").match(/read_next\(/g) ?? []).length === (same ? 1 : 2) &&
      (!same || list[0] instanceof AssignmentNode && list[0].value === read &&
          test.left instanceof VarRefExpr && test.left.name === "x0"),
  );
}

// A branch may carry a second AST node for the call at the same address.
// Materializing both nodes used to replay the call before the enclosing if.
{
  const r: [number, number] = [0x810, 0x814];
  const lookup = (addr = r[0]) =>
    new CallExpr([addr, addr + 4], "getenv", [new ConstExpr(r, "COLUMNS")]);
  const check = (call: CallExpr) =>
    new IfNode(
      [0x814, 0x818],
      new BinaryExpr(r, BinaryOperator.Ne, call, new ConstExpr(r, 0)),
      new BlockNode(r, []),
    );
  const body = new BlockNode(r, [
    new ExprStmtNode(r, lookup()),
    check(lookup()),
  ]);
  const other = new BlockNode(r, [check(lookup(0x900))]);
  for (const dst of ["x8", "x9"]) {
    const read = () => new CallExpr(r, "read_one", [new VarRefExpr(r, "x8")]);
    const update = new AssignmentNode(
      [0x814, 0x818],
      new VarRefExpr(r, dst),
      new ConstExpr(r, 0),
    );
    const tested = check(read());
    const arm = new BlockNode(r, [new ExprStmtNode(r, read()), update, tested]);
    resultFilter.removeCallsConsumedByLaterExpressions([
      new IfNode(r, new VarRefExpr(r, "enabled"), arm),
    ]);
    assert(
      "nested guard evaluates one call across a write to " + dst,
      (arm.toString().match(/read_one\(/g) ?? []).length === 1 &&
        (dst === "x8"
          ? arm.statements[0] instanceof AssignmentNode &&
            arm.statements[0].value instanceof CallExpr &&
            tested.condition.toString() === "(x0 != 0)"
          : arm.statements[0] === update &&
            tested.condition.toString().includes("read_one(")),
    );
  }
  const branch = new IfNode(r, new VarRefExpr(r, "flag"), body, other);
  const statements: AstNode[] = [branch];
  resultFilter.removeCallsConsumedByLaterExpressions(statements);
  resultFilter.materializeStandaloneCallResults(statements);
  assert(
    "each lookup stays inside its branch and runs once",
    statements.length === 1 &&
      [body, other].every((block) =>
        block.statements.length === 2 &&
        block.statements[0] instanceof VariableDeclNode &&
        block.statements[1] instanceof IfNode &&
        (block.toString().match(/getenv\(/g) ?? []).length === 1
      ),
  );
  for (const join of [false, true]) {
    const v = () => new VarRefExpr(r, "x0");
    const guard = new IfNode(
      [0x814, 0x818],
      new BinaryExpr(r, BinaryOperator.Eq, v(), new ConstExpr(r, 0)),
      new BlockNode(r, [new GotoNode(r, join ? 0x818 : 0x830)]),
    );
    const consumer = new CallExpr([0x818, 0x81c], "parse", [v()]);
    const list: AstNode[] = [
      new AssignmentNode(r, v(), lookup()),
      guard,
      new AssignmentNode(consumer.addrRange, v(), consumer),
    ];
    resultFilter.materializeStandaloneCallResults(list);
    if (join) {
      list.splice(
        -1,
        0,
        new AssignmentNode(r, v(), new ConstExpr(r, 1)),
        new LabelNode(consumer.addrRange, "label_818"),
      );
    }
    resultFilter.forwardPointerCopies(list);
    assert(
      "named results stop at incoming edges " + join,
      consumer.args[0] instanceof VarRefExpr &&
        consumer.args[0].name === (join ? "x0" : "env_columns") &&
        guard.condition.toString().includes("env_columns"),
    );
  }
  for (const extra of [true, false]) {
    const v = () => new VarRefExpr(r, "x0");
    const jump = new GotoNode(r, 0x818);
    const consumer = new CallExpr(r, "parse", [v()]);
    const list: AstNode[] = [
      new AssignmentNode(r, v(), lookup()),
      new IfNode(r, v(), new BlockNode(r, [jump])),
      new AssignmentNode(r, v(), new ConstExpr(r, 7)),
      new GotoNode(r, extra ? jump.target : 0x830),
      new LabelNode([0x818, 0x81c], jump.label),
      new ExprStmtNode(r, consumer),
    ];
    resultFilter.materializeStandaloneCallResults(list);
    resultFilter.forwardPointerCopies(list);
    assert(
      "only agreeing incoming jumps can carry a pointer " + extra,
      consumer.args[0].toString() === (extra ? "x0" : "env_columns"),
    );
  }
  const guarded = new IfNode(
    r,
    new BinaryExpr(
      r,
      BinaryOperator.LogAnd,
      new VarRefExpr(r, "enabled"),
      lookup(),
    ),
    new BlockNode(r, []),
  );
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    lookup(),
    undefined,
    new BlockNode(r, []),
  );
  const conditional: AstNode[] = [guarded, loop];
  resultFilter.materializeStandaloneCallResults(conditional);
  assert(
    "a lazy or repeated lookup never becomes an unconditional declaration",
    conditional.length === 2 && guarded.toString().includes("getenv(") &&
      loop.toString().includes("getenv("),
  );
  for (const overwritten of [false, true]) {
    const call = () => {
      const result = new CallExpr(r, "read_value", []);
      result.returnStorage = "x0";
      return result;
    };
    const cast = new CastExpr(r, TypeInfo.integer(32, false), call());
    const test = new BinaryExpr(
      r,
      BinaryOperator.Ne,
      cast,
      new ConstExpr(r, 7),
    );
    const list: AstNode[] = [
      new ExprStmtNode(r, call()),
      new IfNode([0x814, 0x818], test, new BlockNode(r, [])),
      new AssignmentNode(
        r,
        new MemExpr(r, new VarRefExpr(r, "p")),
        new ConstExpr(r, 1),
      ),
      ...overwritten
        ? [new AssignmentNode(r, new VarRefExpr(r, "x0"), new ConstExpr(r, 3))]
        : [],
      new ReturnNode(r, new VarRefExpr(r, "x0")),
    ];
    resultFilter.removeCallsConsumedByLaterExpressions(list);
    assert(
      "a casted guard preserves the call only while its result is live: " +
        overwritten,
      test.left === cast &&
        (overwritten
          ? list[0] instanceof IfNode && cast.expr instanceof CallExpr
          : list[0] instanceof AssignmentNode &&
            list[0].target.toString() === "x0" &&
            cast.expr instanceof VarRefExpr && cast.expr.name === "x0"),
    );
  }
  for (const mode of ["jump", "then", "else", "killed", "backward"]) {
    const first = check(lookup());
    const save = new AssignmentNode(
      [0x840, 0x844],
      new VarRefExpr(r, "saved"),
      new VarRefExpr(r, "x0"),
    );
    const arm = new BlockNode(r, [save]);
    const list: AstNode[] = [
      new ExprStmtNode(r, lookup()),
      first,
      new ReturnNode(r, new ConstExpr(r, 7)),
    ];
    if (mode === "then") first.thenBlock = arm;
    else if (mode === "else") first.elseBlock = arm;
    else {
      first.thenBlock.statements.push(
        new GotoNode(
          r,
          mode === "backward" ? r[0] : mode === "killed" ? 0x83c : 0x840,
        ),
      );
      if (mode === "killed") {
        list.push(
          new AssignmentNode(
            [0x83c, 0x840],
            new VarRefExpr(r, "x0"),
            new ConstExpr(r, 2),
          ),
        );
      }
      list.push(save);
    }
    resultFilter.removeCallsConsumedByLaterExpressions(list);
    assert(
      "a tested result can be live only in its own guard's arm " + mode,
      mode === "killed" || mode === "backward"
        ? list[0] === first
        : list[0] instanceof AssignmentNode &&
          list[0].target.toString() === "x0" &&
          first.condition.toString() === "(x0 != 0)",
    );
  }
  for (const clobber of [true, false]) {
    const branch = new IfNode(
      [0x818, 0x81c],
      new VarRefExpr(r, "enabled"),
      new BlockNode(r, [new GotoNode([0x818, 0x81c], 0x830)]),
    );
    const list: AstNode[] = [
      new ExprStmtNode(r, lookup()),
      check(lookup()),
      branch,
      new ReturnNode([0x81c, 0x820], new ConstExpr(r, 0)),
      new AssignmentNode(
        [0x830, 0x834],
        new VarRefExpr(r, clobber ? "x0" : "x8"),
        new ConstExpr(r, 3),
      ),
      new AssignmentNode(
        [0x834, 0x838],
        new VarRefExpr(r, "saved"),
        new VarRefExpr(r, "x0"),
      ),
    ];
    resultFilter.removeCallsConsumedByLaterExpressions(list);
    assert(
      "guarded call feeds a forward target until its result is overwritten " +
        clobber,
      clobber ? list[0] instanceof IfNode : list[0] instanceof AssignmentNode &&
        list[0].target.toString() === "x0" &&
        list[1] instanceof IfNode &&
        list[1].condition.toString() === "(x0 != 0)",
    );
  }
  for (const overwrite of [false, true]) {
    const copy = new AssignmentNode(
      [0x814, 0x818],
      new VarRefExpr(r, "x1"),
      new VarRefExpr(r, "x19"),
    );
    const second = new IfNode(
      [0x824, 0x828],
      new BinaryExpr(
        r,
        BinaryOperator.Eq,
        new VarRefExpr(r, "x0"),
        new ConstExpr(r, 1),
      ),
      new BlockNode(r, [new ExprStmtNode(r, lookup(0x828))]),
    );
    const first = check(lookup());
    const list: AstNode[] = [
      new ExprStmtNode(r, lookup()),
      copy,
      first,
      new AssignmentNode(
        [0x820, 0x824],
        new VarRefExpr(r, overwrite ? "x0" : "x1"),
        new VarRefExpr(r, "x20"),
      ),
      second,
    ];
    resultFilter.removeCallsConsumedByLaterExpressions(list);
    assert(
      "preserve a tested call across copies until a second guard or a kill " +
        overwrite,
      overwrite
        ? list[0] === copy && first.condition.toString().includes("getenv(")
        : list[0] instanceof AssignmentNode &&
          list[0].target.toString() === "x0" &&
          list[0].value instanceof CallExpr && list[1] === copy &&
          first.condition.toString() === "(x0 != 0)",
    );
  }
  const guardedLoad: AstNode[] = [
    new ExprStmtNode(r, lookup()),
    check(lookup()),
    new AssignmentNode(
      r,
      new VarRefExpr(r, "byte"),
      new MemExpr(r, new VarRefExpr(r, "x0")),
    ),
  ];
  resultFilter.removeCallsConsumedByLaterExpressions(guardedLoad);
  assert(
    "the load following a null check still has a pointer definition",
    guardedLoad[0] instanceof AssignmentNode &&
      guardedLoad[0].target.toString() === "x0" &&
      guardedLoad[1] instanceof IfNode &&
      guardedLoad[1].condition.toString() === "(x0 != 0)",
  );
}

{
  const read = new MemExpr([0, 1], new ConstExpr([0, 1], 16));
  read.hardwareRegister = { name: "STATUS", address: 16, bits: 32, fields: [] };
  const stmt = new ExprStmtNode(
    [0, 1],
    new CallExpr([0, 1], "swift_release", [read]),
  );
  const body: AstNode[] = [stmt];
  removeRuntimeNoiseCalls(body);
  assert("runtime cleanup preserves a hardware read", body[0] === stmt);
}

{
  const r: [number, number] = [4, 8];
  for (const overwrite of [true, false]) {
    const ptr = () => new VarRefExpr(r, "x8");
    const address = new UnaryExpr(
      r,
      UnaryOperator.AddressOf,
      new VarRefExpr(r, "buffer"),
    );
    const call = new CallExpr(r, "fill", [ptr()]);
    const list = [
      new AssignmentNode(r, ptr(), address),
      ...(overwrite ? [new AssignmentNode(r, ptr(), new ConstExpr(r, 1))] : []),
      new ExprStmtNode(r, call),
    ];
    resultFilter.forwardPointerCopies(list, new Set(["buffer"]));
    assert(
      "forward a live stack address into calls " + overwrite,
      call.args[0].toString() === (overwrite ? "x8" : "(&buffer)"),
    );
  }
}

{
  const r: [number, number] = [4, 8];
  const call = new CallExpr(r, "next", []);
  const inst = new IRInstruction(4, 8, IROpcode.Call);
  inst.callTarget = "next";
  inst.callStorage = { argumentRegisters: ["x0"], preservedRegisters: ["x20"] };
  const calls = new Map([[inst.addr, inst]]);
  for (const name of ["x9", "x20"]) {
    const use = new CallExpr(r, "next", [new ConstExpr(r, 3)]);
    use.argumentStorage = [name];
    const list = [
      new AssignmentNode([0, 4], new VarRefExpr(r, name), new ConstExpr(r, 3)),
      new ExprStmtNode(r, use),
    ];
    resultFilter.removeCallConsumedArgAssignments(list, calls);
    assert(
      "explicit argument storage respects preservation of " + name,
      list.length === (name === "x20" ? 2 : 1),
    );
  }
  const arm64 = new PrologueEpilogueFilter(ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "LR", reg: "x30" }],
    reg_info: ["x8", "x9", "x30"].map((name, i) => ({
      name,
      size: 64,
      offset: 64 * i,
    })),
  }));
  for (const name of ["x9", "x20", "x0", "x8"]) {
    const value = new ConstExpr(r, 1);
    const setup = new AssignmentNode(r, new VarRefExpr(r, name), value);
    const store = new AssignmentNode(
      r,
      new MemExpr(r, new VarRefExpr(r, "x8")),
      new VarRefExpr(r, name),
    );
    const base = new UnaryExpr(
      r,
      UnaryOperator.AddressOf,
      new VarRefExpr(r, "page"),
    );
    base.address = { bits: 64, unit: "bytes", absolute: 0x10000 };
    const page = new AssignmentNode(r, new VarRefExpr(r, "x21"), base);
    const list = [setup, page, store, new ExprStmtNode(r, call)];
    resultFilter.simplifyCallSetup(list, calls);
    assert(
      "only a dead scratch store can use the literal directly " + name,
      !list.includes(page) && list.includes(setup) === (name !== "x9") &&
        (store.value === value) === (name === "x9"),
    );
  }
  for (const edge of ["direct", "missing", "shared", "fallthrough"]) {
    for (const name of ["x9", "x20", "x0", "x8"]) {
      const addr = new UnaryExpr(
        r,
        UnaryOperator.AddressOf,
        new VarRefExpr(r, "page"),
      );
      addr.address = { bits: 64, unit: "bytes", absolute: 0x10000 };
      const setup = new AssignmentNode(r, new VarRefExpr(r, name), addr);
      const arm = new BlockNode(r, [
        setup,
        new AssignmentNode(
          r,
          new MemExpr(r, new VarRefExpr(r, "x8")),
          new ConstExpr(r, 1),
        ),
        new ContinueNode(r),
      ]);
      const loop = new LoopNode(
        r,
        LoopType.While,
        undefined,
        new ConstExpr(r, 1),
        undefined,
        new BlockNode(r, [
          new AssignmentNode(r, new VarRefExpr(r, "x0"), call),
          new SwitchNode(r, new VarRefExpr(r, "x0"), [
            new SwitchCase(r, 1, arm),
          ]),
        ]),
      );
      if (edge === "fallthrough") {
        const dispatch = loop.body.statements[1] as SwitchNode;
        dispatch.cases.push(
          new SwitchCase(r, 2, new BlockNode(r, arm.statements.splice(1))),
        );
      } else if (edge !== "direct") {
        const tail = arm.statements.splice(1);
        arm.statements.push(new GotoNode(r, 16));
        if (edge === "shared") {
          loop.body.statements.push(new LabelNode([16, 20], "tail"), ...tail);
        }
      }
      if (edge === "direct") {
        const kept = () => {
          const list = [setup, new ExprStmtNode(r, call)];
          arm64.simplifyCallSetup(list, calls);
          return list.includes(setup);
        };
        if (name === "x8") {
          assert("unknown results can use a hidden buffer", kept());
          call.typeInfo = TypeInfo.integer(32);
          assert("scalar results release the buffer register", !kept());
          call.typeInfo = undefined;
        }
        if (name === "x9") {
          call.argumentStorage = ["x9"];
          assert("AST call slots protect implicit arguments", kept());
          call.argumentStorage = undefined;
          inst.conditionalCall = new RegisterExpression(
            new IRRegister("x0", 64),
          );
          assert("skipped calls cannot kill scratch registers", kept());
          inst.conditionalCall = undefined;
        }
      }
      const branch = new BlockNode(r, [setup]);
      resultFilter.simplifyCallSetup([
        new IfNode(r, new VarRefExpr(r, "flag"), branch),
        new ExprStmtNode(r, call),
      ], calls);
      assert(
        "call after a branch protects preserved registers and arguments " +
          name,
        branch.statements.includes(setup) === (name === "x20" || name === "x0"),
      );
      resultFilter.simplifyCallSetup([loop], calls);
      assert(
        "scratch base at " + edge + " edge " + name,
        arm.statements.includes(setup) ===
          (name !== "x9" || edge === "missing"),
      );
    }
  }
}

for (
  const mode of ["cold", "result", "slot", "call", "observedSP", "barrier"]
) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "rsp" }, {
      role_str: "R0",
      reg: "rax",
    }],
    reg_info: ["rsp", "rax", "r12"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
  });
  arch.setTemporaryRegisters([["snapshot", 64]]);
  const r: [number, number] = [4, 6],
    v = (name: string) => new VarRefExpr(r, name);
  const take = new AssignmentNode(r, v("snapshot"), new MemExpr(r, v("rsp")));
  const release = new AssignmentNode(
    r,
    v("rsp"),
    new BinaryExpr(r, BinaryOperator.Add, v("rsp"), new ConstExpr(r, 8)),
  );
  const restore = new AssignmentNode(r, v("r12"), v("snapshot"));
  const ret = new ReturnNode(
    r,
    v(
      mode === "result"
        ? "r12"
        : mode === "slot"
        ? "snapshot"
        : mode === "observedSP"
        ? "rsp"
        : "rax",
    ),
  );
  const use = new ExprStmtNode(r, new CallExpr(r, "use", [v("r12")]));
  const body = [take, release, restore, ret, use];
  if (mode === "call") body.splice(3, 0, use);
  if (mode === "barrier") {
    body.splice(
      3,
      0,
      new AssignmentNode(r, v("rax"), new CallExpr(r, "opaque", [])),
    );
  }
  new PrologueEpilogueFilter(arch).removeUnpairedSlotRestores(
    body,
    () => false,
  );
  const keep = ["call", "barrier", "result"].includes(mode);
  assert(
    "stack restore liveness " + mode,
    body.includes(take) === (keep || mode === "slot") &&
      body.includes(restore) === keep &&
      body.includes(release) ===
        (mode === "call" || mode === "barrier" || mode === "observedSP"),
  );
}

for (const mask of [0xffffffff, 0xffff]) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }, { role_str: "PC", reg: "pc" }],
    reg_info: ["sp", "pc"].map((name, i) => ({
      name,
      size: 32,
      offset: i * 32,
      type_str: "gpr",
    })),
  });
  const r: [number, number] = [4, 8];
  const release = new AssignmentNode(
    r,
    new VarRefExpr(r, "sp"),
    new BinaryExpr(
      r,
      BinaryOperator.And,
      new ConstExpr(r, mask),
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "sp"),
        new ConstExpr(r, 8),
      ),
    ),
  );
  const body = [release, new ReturnNode(r)];
  new PrologueEpilogueFilter(arch).removeUnpairedSlotRestores(
    body,
    () => false,
  );
  assert(
    "only a native-width mask preserves a stack release " + mask,
    body.includes(release) === (mask !== 0xffffffff),
  );
}

for (const mode of ["skipped", "both", "unused", "dead"]) {
  const r: [number, number] = [4, 8];
  const result = () => new VarRefExpr(r, "x0");
  const first = new CallExpr(r, "first", []);
  first.returnStorage = "x0";
  const set = new AssignmentNode(
    [12, 16],
    result(),
    new CallExpr([12, 16], "replace", []),
  );
  const clear = new AssignmentNode([16, 20], result(), new ConstExpr(r, 0));
  const arm = new IfNode(
    [8, 12],
    new VarRefExpr(r, "test"),
    new BlockNode(r, [set]),
    mode === "both" ? new BlockNode(r, [clear]) : undefined,
  );
  const body: AstNode[] = [
    new ExprStmtNode(r, first),
    arm,
    ...mode === "dead" ? [clear] : [],
    new ReturnNode(
      [20, 24],
      mode === "unused" ? new ConstExpr(r, 0) : result(),
    ),
  ];
  resultFilter.foldCallResultsIntoAssignments(body);
  assert(
    "conditional replacement of the return register " + mode,
    (body[0] instanceof AssignmentNode && body[0].value === first) ===
      (mode === "skipped"),
  );
}
