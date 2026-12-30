import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionHasStateBarrier,
  IRConstant,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
} from "../src/ir/IR.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CallExpr, ExprStmtNode } from "../src/ast/HighLevelAST.ts";
const arch = new ArchModel();
const parser = new DisassemblyParser(arch);
for (
  const [type, op, modrm] of [
    ["add", "+", "07"],
    ["sub", "-", "2f"],
    ["and", "&", "27"],
    ["xor", "^", "37"],
    ["or", "|", "0f"],
  ]
) {
  for (const mode of ["locked", "plain", "mismatch", "no bytes", "read"]) {
    const inst = parser.parseOp({
      addr: 8,
      size: 5,
      bytes: mode === "no bytes"
        ? undefined
        : (mode === "plain" ? "" : "f0") + "4883" + modrm + "01",
      type,
      opcode: "lock " + (mode === "mismatch" ? "mov" : type) +
        " qword [rdi], 1",
      opex: {
        operands: [{
          type: "mem",
          base: "rdi",
          size: 8,
          rw: mode === "read" ? 1 : 3,
        }, { type: "imm", value: 1, size: 8 }],
      },
    });
    const dst = new MemoryExpression(
      new IRMemoryRef(new IRRegister("rdi", 64), 0, undefined, 1, 64),
    );
    inst.expr = new AssignExpression(
      dst,
      new BinaryOpExpression(
        op,
        dst,
        new ConstantExpression(new IRConstant(1, 64)),
      ),
    );
    if (instructionHasStateBarrier(inst) !== (mode === "locked")) {
      throw Error(mode);
    }
    const currentInsts = [inst];
    const exprMapper = new ExprMapper({
      arch,
      currentInsts,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => [],
    });
    const mapper = new InstructionMapper({
      currentInsts,
      exprMapper,
      callArgRecovery: new CallArgRecovery(undefined, arch),
    });
    const result = mapper.mapInstruction(inst);
    const call =
      result instanceof ExprStmtNode && result.expr instanceof CallExpr
        ? result.expr
        : undefined;
    if (mode === "locked") {
      if (
        !call || call.func !== "__atomic_fetch_" + type ||
        !call.machineClobbers?.includes("zf")
      ) throw Error(String(result));
      const text = new CCodeGenerator().generateExpression(call, 0);
      if (
        !text.includes("__ATOMIC_SEQ_CST") || text.split("rdi").length !== 2
      ) throw Error(text);
    } else if (call) throw Error(mode);
  }
}
console.log(
  "PASS LOCK memory updates retain width, ordering and one address evaluation",
);
