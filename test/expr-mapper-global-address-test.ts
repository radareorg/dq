// test/expr-mapper-global-address-test.ts
// Fold global-address base registers into absolute memory references.

import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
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

function mappedStore(r2?: any): string {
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
  const stmt = mapper.mapInstruction(store)!;
  return new CCodeGenerator().generateStatement(stmt, 0);
}

const hexStore = mappedStore();
assert(
  "constant base plus memory offset folds to hex absolute address",
  hexStore === "*(0x10000c0d4) = w8;",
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
  namedStore === "*(obj.ls_options_H) = w8;",
);
