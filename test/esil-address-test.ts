import { EsilParser } from "../src/r2/esil.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRExpression,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
const parser = new EsilParser(new Map([["pc", 64]]));
const regs = new Map([["reg1", 32n], ["msr1", 16n], [
  "reg13",
  0xffffffffffffffffn,
], ["vs", 2n]]);
function value(expr: IRExpression): bigint {
  if (expr instanceof ConstantExpression) return BigInt(expr.constant.value);
  if (expr instanceof RegisterExpression) return regs.get(expr.register.name)!;
  if (expr instanceof BinaryOpExpression && expr.op === "+") {
    return BigInt.asUintN(64, value(expr.left) + value(expr.right));
  }
  throw Error(String(expr));
}
for (
  const [address, expected, parts] of [
    ["0x281,reg1,+,reg1,+,msr1,+", 0x2d1n, 1],
    ["reg1,msr1,+,reg1,+,0x281,+", 0x2d1n, 1],
    ["0,reg13,+,reg1,+,vs,+", 33n, 2],
    ["0x8000000000000001", 0x8000000000000001n, 2],
  ] as const
) {
  for (const width of [1, 2, 4, 8]) {
    for (const store of [true, false]) {
      const esil = store
        ? `reg1,${address},=[${width}]`
        : `${address},[${width}],reg8,=`;
      const lift = parser.liftAll(esil, 0xc00);
      if (!lift.complete || lift.effects.length !== parts) {
        throw Error(esil + " " + lift.effects);
      }
      if (parts === 2) {
        const tmp = lift.effects[0];
        if (
          !(tmp instanceof AssignExpression &&
            tmp.dst instanceof RegisterExpression && tmp.dst.register.temporary)
        ) throw Error(String(tmp));
        regs.set(tmp.dst.register.name, value(tmp.src));
      }
      const access = lift.effects.at(-1);
      if (!(access instanceof AssignExpression)) throw Error(esil);
      const mem = store ? access.dst : access.src;
      if (!(mem instanceof MemoryExpression)) throw Error(esil);
      const ref = mem.memref;
      const addr = regs.get(ref.base!.name)! + BigInt(ref.offset) +
        (ref.index ? regs.get(ref.index.name)! * BigInt(ref.scale) : 0n);
      if (
        BigInt.asUintN(ref.address.bits, addr) !== expected ||
        ref.size !== width || ref.sizeUnit !== "bytes" ||
        (store && value(access.src) !== 32n)
      ) throw Error(esil + " " + addr);
    }
  }
}
console.log("PASS segmented and wide load/store addresses");
