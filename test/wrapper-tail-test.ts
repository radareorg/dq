import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { markWrapperTail } from "../src/passes/WrapperTail.ts";
for (const bits of [32, 64]) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [
      { role_str: "SP", reg: "top" },
      { role_str: "BP", reg: "base" },
      { role_str: "LR", reg: "link" },
      { role_str: "A0", reg: "a" },
      { role_str: "A1", reg: "b" },
    ],
    reg_info: ["top", "base", "link", "a", "b", "saved"].map((name, i) => ({
      name,
      size: bits,
      offset: i * bits,
      type_str: "gpr",
    })),
  }).copy(["saved", "top", "base", "link"]);
  const r = (name: string) =>
    new RegisterExpression(new IRRegister(name, bits));
  const n = (v: number) => new ConstantExpression(new IRConstant(v, bits));
  const slot = (offset: number) =>
    new MemoryExpression(
      new IRMemoryRef(r("top").register, offset, undefined, 1, bits),
    );
  for (
    const mode of [
      "valid",
      "wrong slot",
      "wrong restore",
      "clobber",
      "imbalance",
      "unknown",
      "convention",
      "local",
      "interior",
      "indirect",
      "live edge",
      "link",
    ]
  ) {
    const block = new IRBasicBlock(0);
    const put = (...effects: AssignExpression[]) => {
      const at = block.endAddr;
      const inst = new IRInstruction(at, at + 4, IROpcode.Assign);
      inst.exprs = effects;
      block.addInstruction(inst);
    };
    put(
      new AssignExpression(
        r("top"),
        new BinaryOpExpression("-", r("top"), n(32)),
      ),
      new AssignExpression(slot(0), r("base")),
      new AssignExpression(slot(8), r("link")),
    );
    put(new AssignExpression(r("base"), r("top")));
    put(
      new AssignExpression(
        r(mode === "clobber" ? "saved" : mode === "link" ? "link" : "a"),
        r("b"),
      ),
    );
    put(
      new AssignExpression(r("link"), slot(mode === "wrong slot" ? 16 : 8)),
      new AssignExpression(r(mode === "wrong restore" ? "a" : "base"), slot(0)),
      new AssignExpression(
        r("top"),
        new BinaryOpExpression(
          "+",
          r("top"),
          n(mode === "imbalance" ? 16 : 32),
        ),
      ),
    );
    const jump = new IRInstruction(16, 20, IROpcode.Jmp);
    jump.jump = mode === "local" ? 4 : 64;
    if (mode === "indirect") jump.operands.push(r("a").register);
    if (mode === "live edge") block.addSuccessor(new IRBasicBlock(64));
    block.addInstruction(jump);
    markWrapperTail(
      block,
      arch,
      (addr) =>
        mode === "unknown" ? undefined : {
          addr: mode === "interior" ? addr - 4 : addr,
          name: "sink",
          callconv: mode === "convention" ? "other" : "abi",
        },
      "abi",
    );
    if (
      !!jump.tailCall !== (mode === "valid") ||
      jump.tailCall && jump.callTarget !== "sink"
    ) throw Error(bits + " " + mode);
  }
}
