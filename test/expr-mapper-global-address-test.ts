// test/expr-mapper-global-address-test.ts
import { testClient } from "./harness/client.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
// Fold global-address base registers into absolute memory references.
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { mapperFor } from "./fixtures/instruction-mapper.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";

import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConstExpr,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

{
  const base = new IRRegister("x9", 64);
  const assign = (addr: number, value?: number) =>
    new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(base),
        value === undefined
          ? new RegisterExpression(new IRRegister("x1", 64))
          : new ConstantExpression(new IRConstant(value, 64)),
      ),
    );
  const use = new IRInstruction(12, 16, IROpcode.Assign, []);
  const table = new ExprMapper({
    r2: testClient({
      readPointerTable: () => [{ value: 0x50000 }, { value: 0x60000 }],
      getStringAt: (addr) =>
        addr >= 0x50000
          ? { offset: addr, string: addr === 0x50000 ? "foo" : "bar" }
          : null,
    }),
    currentInsts: [assign(4, 0x40000), use],
    currentInstruction: use,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const indexed = new MemoryExpression(
    new IRMemoryRef(base, 0, new IRRegister("x1", 64), 8, 64),
  );
  assert(
    "two strings cannot bound an arbitrary index",
    table.mapExpr(indexed) instanceof MemExpr,
  );
  assert(
    "indexed stores retain their destination",
    table.mapExpr(indexed, true) instanceof MemExpr,
  );
  indexed.memref.symbol = "table";
  const dynamic = table.mapExpr(indexed);
  assert(
    "a symbol cannot erase a dynamic address",
    dynamic instanceof MemExpr && dynamic.expr instanceof BinaryExpr,
  );
  indexed.memref.hardwareRegister = {
    name: "STATUS",
    address: 0x40000,
    bits: 64,
    fields: [],
  };
  const device = table.mapExpr(indexed);
  assert(
    "a dynamic device read keeps its effect",
    device instanceof MemExpr &&
      device.hardwareRegister === indexed.memref.hardwareRegister,
  );
  const copy = assign(4);
  const fields = new ExprMapper({
    currentInsts: [copy, use],
    currentInstruction: use,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => ["x1"],
    receiverLayout: { register: "x1", fields: new Map([[8, "enabled"]]) },
    receiverInputs: new Map([[4, new Set(["x1"])]]),
  });
  const field = () => fields.selfFieldMemberFor(new IRMemoryRef(base, 8));
  assert("the live receiver copy identifies a field", field() === "enabled");
  fields.updateContext({ currentInsts: [copy, assign(8, 24), use] });
  assert("a clobbered receiver copy cannot identify a field", !field());
  fields.updateContext({ currentInsts: [use, copy] });
  assert("a future copy cannot identify a field", !field());
  fields.updateContext({
    currentInsts: [copy, use],
    receiverInputs: new Map(),
  });
  assert(
    "a copy after the receiver was lost cannot identify a field",
    !field(),
  );
  let prefixReads = 0;
  const instructions = new Proxy([assign(4, 16), assign(8, 24), use], {
    get(list, key) {
      if (key === "0") prefixReads++;
      return Reflect.get(list, key);
    },
  });
  const mapper = new ExprMapper({
    r2: testClient({ getObjCSelectorAt: (addr) => "selector" + addr }),
    currentInsts: instructions,
    currentInstruction: use,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const read = (write = false, bits = 64) =>
    mapper.mapExpr(
      new MemoryExpression(new IRMemoryRef(base, 8, undefined, 1, bits)),
      write,
    );
  const regs = new Map<string, ConstantExpression | null>([[
    "x9",
    new ConstantExpression(new IRConstant(48, 64)),
  ]]);
  const joined = new ExprMapper({
    r2: testClient({ getObjCSelectorAt: (addr) => "selector" + addr }),
    currentInsts: [use],
    currentInstruction: use,
    addressSnapshots: new Map([[use.addr, { regs }]]),
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const load = () =>
    joined.mapExpr(
      new MemoryExpression(new IRMemoryRef(base, 8, undefined, 1, 64)),
    );
  const resolved = load();
  assert(
    "a reaching constant resolves a page across blocks",
    resolved instanceof ConstExpr && resolved.value === "selector56",
  );
  regs.set("x9", new ConstantExpression(new IRConstant(48, 32)));
  assert(
    "a narrower base cannot resolve the page",
    !(load() instanceof ConstExpr),
  );
  regs.set("x9", null);
  assert(
    "conflicting base values keep the register",
    !(load() instanceof ConstExpr),
  );
  const frozen = new IRRegister("x9", 64);
  frozen.readAt = 8;
  const frozenLoad = () =>
    mapper.mapExpr(
      new MemoryExpression(new IRMemoryRef(frozen, 8, undefined, 1, 64)),
    );
  const early = frozenLoad();
  assert(
    "a frozen base resolves at its own read",
    early instanceof ConstExpr && early.value === "selector24",
  );
  frozen.readAt = undefined;
  frozen.entry = true;
  assert(
    "entry values ignore later constants",
    !(frozenLoad() instanceof ConstExpr),
  );
  prefixReads = 0;
  mapper.updateContext({ currentInstruction: undefined });
  mapper.updateContext({ currentInstruction: use });
  const selector = read();
  assert("cursor changes reuse the instruction index", prefixReads === 0);
  assert(
    "selector uses the reaching base",
    selector instanceof ConstExpr && selector.value === "selector32",
  );
  assert(
    "selector stores keep a destination",
    !(read(true) instanceof ConstExpr),
  );
  assert(
    "partial selector reads stay memory",
    !(read(false, 8) instanceof ConstExpr),
  );
  mapper.updateContext({ currentInstruction: undefined });
  assert(
    "missing program point cannot prove a base",
    !(read() instanceof ConstExpr),
  );
  mapper.updateContext({
    currentInstruction: use,
    currentInsts: [use, assign(16, 24)],
  });
  assert("future definitions are invisible", !(read() instanceof ConstExpr));
  mapper.updateContext({
    currentInsts: [assign(8, 24), use],
    instructionBlocks: new Map([[8, 4], [12, 12]]),
  });
  assert(
    "a predecessor alone cannot prove a base at a join",
    !(read() instanceof ConstExpr),
  );
  mapper.updateContext({
    instructionBlocks: undefined,
    currentInsts: [assign(4, 24), assign(8), use],
  });
  assert(
    "an ambiguous base in the next function stays unresolved",
    !(read() instanceof ConstExpr),
  );
}

function mappedStoreNode(r2?: any) {
  const x9 = new IRRegister("x9", 64);
  const w8 = new IRRegister("w8", 32);
  const base = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(x9),
      new ConstantExpression(new IRConstant(4295016448, 64)),
    ),
  );
  const store = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(x9, 212, undefined, 1, 32)),
      new RegisterExpression(w8),
    ),
  );
  const currentInsts = [base, store];
  const callArgRecovery = new CallArgRecovery();
  const exprMapper = new ExprMapper({
    r2,
    currentInsts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  const mapper = new InstructionMapper({
    r2,
    currentInsts,
    exprMapper,
    callArgRecovery,
  });
  return mapper.mapInstruction(store)!;
}

function mappedStore(r2?: any): string {
  return new CCodeGenerator().generateStatement(mappedStoreNode(r2), 0);
}

const hexStore = mappedStore();
assert(
  "constant base plus memory offset folds to hex absolute address",
  hexStore === "*((uint32_t *)(0x10000c0d4)) = w8;",
);

let queriedAddr = 0;
const namedStore = mappedStore({
  getNameAt(addr: number) {
    queriedAddr = addr;
    return "obj.ls_options_H";
  },
});

assert(
  "folded address is queried for symbol naming",
  queriedAddr === 0x10000c0d4,
);
assert(
  "named folded address renders as symbol",
  namedStore === "*((uint32_t *)(obj_ls_options_H)) = w8;",
);

// A generic section flag (r2 could not name the global) becomes a stable
// per-offset global name instead of the noisy `flag + delta` form.
const sectionStore = mappedStore({
  getFlagAt: () => ({
    name: "section.9.__DATA.__common",
    addr: 0x10000c000,
  }),
});
assert(
  "section-flag global renders as global.<name><offset>",
  sectionStore === "*((uint32_t *)(global_common212)) = w8;",
);

// A real symbol flag is left untouched (only section/segment flags rewrite).
const symbolStore = mappedStore({
  getFlagAt: () => ({ name: "obj.optind", addr: 0x10000c0d4 }),
});
assert(
  "named symbol flag is not rewritten",
  symbolStore === "*((uint32_t *)(obj_optind)) = w8;",
);

const objectFlag = () => ({ name: "obj.table", addr: 0x10000c0cc, size: 16 });
assert(
  "an exact symbol identifies a slot inside a larger object",
  mappedStore({ getFlagAt: objectFlag, getNameAt: () => "obj.slot" }) ===
    "*((uint32_t *)(obj_slot)) = w8;",
);
assert(
  "a covering name alone cannot erase a displacement",
  mappedStore({ getFlagAt: objectFlag, getNameAt: () => "obj.table" }).includes(
    "obj_table + 8",
  ),
);
const covering = mappedStoreNode({
  getFlagAt: () => ({ name: "obj.___profc_main", addr: 0x10000c0cc, size: 16 }),
}) as AssignmentNode;
const address = (covering.target as MemExpr).expr;
assert(
  "covering flag offsets remain AST arithmetic rather than identifier text",
  address instanceof BinaryExpr && address.op === "+" &&
    address.left instanceof VarRefExpr &&
    address.left.name === "obj.___profc_main" &&
    address.right instanceof ConstExpr && address.right.value === 8,
);

assert(
  "a distant nearest flag does not name unrelated memory",
  mappedStore({
    getFlagAt: () => ({ name: "ram.buffer", addr: 0x80, size: 8 }),
  }) ===
    "*((uint32_t *)(0x10000c0d4)) = w8;",
);

// A plain register <- address constant (an adrp/add materializing a pointer)
// renders as the address OF the named entity, not a raw number.
function mappedConst(value: number, r2?: any): string {
  const x9 = new IRRegister("x9", 64);
  const base = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(x9),
      new ConstantExpression(new IRConstant(value, 64)),
    ),
  );
  const currentInsts = [base];
  const callArgRecovery = new CallArgRecovery();
  const exprMapper = new ExprMapper({
    r2,
    currentInsts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  const mapper = new InstructionMapper({
    r2,
    currentInsts,
    exprMapper,
    callArgRecovery,
  });
  const stmt = mapper.mapInstruction(base)!;
  return new CCodeGenerator().generateStatement(stmt, 0);
}

const sectionConst = mappedConst(0x10000c000, {
  getFlagAt: () => ({
    name: "section.9.__DATA.__common",
    addr: 0x10000c000,
  }),
});
assert(
  "address constant of a section global renders as &global.<name><offset>",
  sectionConst.includes("&global_common0") && !sectionConst.includes("0x10000"),
);

const elfConst = mappedConst(0x10000c000, {
  getFlagAt: () => ({ name: "section..data.rel.ro", addr: 0x10000c000 }),
});
assert(
  "ELF section names are valid C identifiers",
  elfConst.includes("&global_data_rel_ro_0"),
);

const analysisFlag = mappedConst(0x10000c0d4, {
  getFlagAt: () => ({ name: "aav.0x10000c0d4", addr: 0x10000c0d4 }),
});
assert(
  "analysis address flags use C identifiers",
  analysisFlag.includes("&aav_0x10000c0d4"),
);

const symbolConst = mappedConst(0x10000c0d4, {
  getFlagAt: () => ({ name: "reloc.fixup.bs", addr: 0x10000c0d4 }),
});
assert(
  "address constant of a named symbol renders as &symbol",
  symbolConst.includes("&reloc_fixup_bs"),
);

// A string address stays a direct char* reference (no address-of).
const strConst = mappedConst(0x10000c200, {
  getNameAt() {
    return "str.hello";
  },
});
assert(
  "string address renders as a direct reference, not address-of",
  strConst.includes("str_hello") && !strConst.includes("&str"),
);

// r2 sometimes represents a string address as an IRRegister named `str.*`.
// Call analysis wraps that operand in RegisterExpression, while direct
// instruction mapping passes the bare register; both forms must become the
// same literal.
const stringSymbol = "str.Password_Incorrect__n";
const stringValue = "Password Incorrect!\\n";
const stringR2 = {
  getStrings() {
    return [{ vaddr: 0x8048679, string: stringValue }];
  },
  getNameAt(addr: number) {
    return addr === 0x8048679 ? stringSymbol : undefined;
  },
};
const stringMapper = new ExprMapper({
  r2: stringR2 as any,
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
const stringRegister = new IRRegister(stringSymbol, 32);
const rawString = stringMapper.mapOperand(stringRegister);
const wrappedString = stringMapper.mapExpr(
  new RegisterExpression(stringRegister),
);
const constantString = stringMapper.mapExpr(
  new ConstantExpression(new IRConstant(0x8048679, 32)),
);
assert(
  "bare string-symbol register resolves to a literal",
  rawString instanceof ConstExpr && rawString.value === stringValue,
);
assert(
  "wrapped string-symbol register resolves to the same literal",
  wrappedString instanceof ConstExpr && wrappedString.value === stringValue,
);
assert(
  "constant string address resolves through its symbol to a literal",
  constantString instanceof ConstExpr && constantString.value === stringValue,
);

// A value with no flag at its address (e.g. a bitmask like ~1) stays numeric.
const rawConst = mappedConst(0xfffffffe, {
  getFlagAt() {
    return null;
  },
  getNameAt() {
    return undefined;
  },
});
assert(
  "an unflagged large constant is left as a raw number",
  !rawConst.includes("&") && /4294967294|0xfffffffe/i.test(rawConst),
);

// A negative constant is a sign-extended bitmask (`x & ~0xff0000`), never an
// address: it must NOT build an `fdj @ 0x-ff0001` query and must stay raw.
let sawInvalidQuery = false;
const negConst = mappedConst(-0xff0001, {
  getFlagAt(addr: number) {
    if (addr < 0) sawInvalidQuery = true;
    return null;
  },
  getNameAt() {
    return undefined;
  },
});
assert(
  "a negative bitmask constant never issues a malformed address query",
  !sawInvalidQuery,
);
assert(
  "a negative bitmask constant is left as a raw number, not address-of",
  !negConst.includes("&"),
);

assert(
  "an exact global symbol wins over its covering section flag",
  mappedStore({
    getFlagAt: () => ({ name: "section.9.__DATA.__data", addr: 0x10000c0d4 }),
    getNameAt: () => "obj.counter",
  }) === "*((uint32_t *)(obj_counter)) = w8;",
);

// Symbol presentation must keep the machine address for later static-data recovery.
{
  const mapper = new ExprMapper({
    r2: { getNameAt: () => "obj.table" } as any,
    currentInsts: [],
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const mapped = mapper.mapExpr(
    new ConstantExpression(new IRConstant(0x100000, 64)),
  );
  assert(
    "symbolic address expressions retain their absolute address",
    mapped.address?.absolute === 0x100000,
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "PC", reg: "ip" }],
    reg_info: [{ name: "ip", size: 32, offset: 0 }, {
      name: "dst",
      size: 32,
      offset: 32,
    }],
  });
  const parser = new DisassemblyParser(arch);
  const page = parser.parseOp({
    type: "lea",
    addr: 0x1000,
    size: 4,
    ptr: 0xc000,
    opcode: "adrp dst, 0xc000",
    opex: {
      operands: [{ type: "reg", value: "dst" }, { type: "imm", value: 0xc000 }],
    },
  });
  const mapper = mapperFor(arch, [page]);
  let probes = 0;
  mapper.updateContext({
    r2: Object.assign(
      new Radare2Client(
        new MetadataContext({
          cmd: () => "",
          fload: () => "",
        }),
      ),
      {
        getStringAt: () => {
          probes++;
          return { string: "P" };
        },
      },
    ),
  });
  assert(
    "a page address does not turn the first byte of a writable global into a string",
    !mapper.mapLeaSource(page) && probes === 0,
  );
  for (const type of ["lea", "load"]) {
    const op = parser.parseOp({
      type,
      addr: 0x1000,
      size: 4,
      opcode: "opaque dst, [ip+12]",
      opex: {
        operands: [{ type: "reg", value: "dst" }, {
          type: "mem",
          base: "ip",
          disp: 12,
        }],
      },
    });
    const address = mapperFor(arch, [op]).mapLeaSource(op);
    assert(
      type + " uses the operation class even with unknown display text",
      type === "lea"
        ? op.opcode === IROpcode.Assign && address instanceof ConstExpr &&
          address.value === 0x1010
        : address === undefined,
    );
  }
}

{
  const addr = 0x10000c0d4;
  let queries = 0;
  let declaration = { addr, name: "counter", size: 4, type: "int" };
  const context = new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      if (command === "avgj") {
        queries++;
        return JSON.stringify([
          null,
          { ...declaration, size: -1 },
          declaration,
          { ...declaration, addr: addr + 1, type: null },
        ]);
      }
      if (command === "tj") {
        return JSON.stringify({
          types: [{ type: "int", size: 32 }, { type: "uint64_t", size: 64 }],
        });
      }
      if (command.startsWith("fdj")) {
        return JSON.stringify({ name: "old_flag", addr });
      }
      return "";
    },
  });
  const client = new Radare2Client(context);
  const mapper = new ExprMapper({
    r2: client,
    currentInsts: [],
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const pointer = mapper.mapExpr(
    new ConstantExpression(new IRConstant(addr, 64)),
  );
  assert(
    "taking a global address keeps the declared pointee and address",
    pointer instanceof UnaryExpr && pointer.op === "&" &&
      pointer.address?.absolute === addr &&
      pointer.operand instanceof VarRefExpr &&
      pointer.operand.name === "counter" &&
      pointer.operand.typeInfo?.name === "int",
  );
  const ref = new IRMemoryRef(
    undefined,
    addr,
    undefined,
    1,
    4,
    undefined,
    "bytes",
  );
  ref.symbol = "old_flag";
  const load = mapper.mapExpr(new MemoryExpression(ref));
  assert(
    "a byte-sized IR width and an earlier flag respect the global declaration",
    load instanceof MemExpr && load.symbol === "counter" &&
      load.typeInfo?.name === "int",
  );
  const store = mappedStoreNode(client) as AssignmentNode;
  assert(
    "avgj supplies the exact lvalue and target C type",
    store.target instanceof MemExpr && store.target.symbol === "counter" &&
      store.target.typeInfo?.name === "int" &&
      mappedStore(client) === "counter = w8;",
  );
  assert(
    "avgj indexes valid declarations once, including misses",
    !client.getGlobalAt(addr + 1) && !client.getGlobalAt(addr + 2) &&
      queries === 1,
  );
  declaration = { addr, name: "total", size: 8, type: "uint64_t" };
  context.invalidateAnalysis();
  const partial = mappedStoreNode(client);
  new AstFixup().propagateRegisterTemporaries(
    [partial],
    ArchModel.fromRegisterProfile({
      alias_info: [],
      reg_info: [{ name: "w8", size: 32, offset: 0 }],
    }),
  );
  assert(
    "a retyped global preserves a narrow store through cleanup",
    queries === 2 &&
      new CCodeGenerator().generateStatement(partial, 0) ===
        "*((uint32_t *)(&total)) = w8;",
  );
}

{
  // The last segment is the nearest flag below any large mask.
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd: (command: string) =>
        command.startsWith("fdj")
          ? '{"addr":8192,"name":"segment.__LINKEDIT"}'
          : command === "iSSj"
          ? '[{"name":"__LINKEDIT","vaddr":8192,"size":1832,"vsize":4096}]'
          : "[]",
    }),
  );
  assert(
    "a mask beyond the last segment has no covering extent",
    client.getFlagAt(0xffffffff)?.size === 4096,
  );
  const mapper: any = new ExprMapper({
    r2: client,
    currentInsts: [],
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
    arch: ArchModel.fromRegisterProfile(),
  } as any);
  assert(
    "a mask beyond the last segment is not a global",
    mapper.formattedFlagAt(0xffffffff) === undefined,
  );
  assert(
    "an address inside the segment keeps its synthetic name",
    mapper.formattedFlagAt(0x2010)?.name.startsWith("global.") === true,
  );
}

{
  // `ldrb w8, [x24], 1` advances x24 by `1 + (x24 + 0)`.
  const reg = new RegisterExpression(
    new IRRegister("x24", 64),
  );
  const literal = (value: number) =>
    new ConstantExpression(new IRConstant(value, 64));
  const add = (left: IRExpression, right: IRExpression) =>
    new BinaryOpExpression(
      BinaryOperator.Add,
      left,
      right,
      integerSemantics(64),
    );
  const mapper = new ExprMapper({
    currentInsts: [],
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  assert(
    "a post-index update reads as one addition",
    mapper.mapExpr(add(literal(1), add(reg, literal(0)))).toString() ===
      "(x24 + 1)",
  );
}
