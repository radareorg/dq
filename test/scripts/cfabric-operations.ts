import { DisassemblyParser } from "../../src/analysis/DisassemblyParser.ts";
import { zeroBranchOperator } from "../../src/arch/Instructions.ts";
import { EsilParser } from "../../src/r2/esil.ts";
const parser = new DisassemblyParser();
const esil = new EsilParser();
for (
  const op of [
    {
      addr: 8,
      size: 4,
      disasm: "add w0, w1, 1",
      type: "add",
      esil: "1,w1,+,w0,=",
      opex: {
        operands: [{ type: "reg", value: "w0" }, { type: "reg", value: "w1" }, {
          type: "imm",
          value: 1,
        }],
      },
    },
    { addr: 12, size: 4, disasm: "mov rax, rdi", esil: "rdi,rax,=" },
    {
      addr: 16,
      size: 4,
      disasm: "cbz w0, 0x20",
      type: "cjmp",
      jump: 32,
      fail: 20,
    },
    { addr: 20, size: 4, disasm: "ret", type: "ret" },
    { addr: 24, size: 4, disasm: "beqz a0, 0x28", jump: 40, fail: 28 },
    { addr: 28, size: 4, disasm: "bnez a1, 0x30", jump: 48, fail: 32 },
  ]
) {
  const inst = parser.parseOp(op);
  if (inst.esil) inst.expr = esil.parse(inst.esil, inst.addr);
  console.log(
    inst.addr,
    inst.mnemonic,
    inst.operandSource,
    inst.toString(),
    inst.jump,
    inst.fail,
    zeroBranchOperator(inst.condCode),
  );
}
