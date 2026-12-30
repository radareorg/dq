import { extractMnemonic } from "../arch/Instructions.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

type Host = Pick<
  Radare2Interface,
  "getFunctionAt" | "getFunctionType" | "getOpsAt"
>;
const result = (s: unknown) =>
  typeof s === "string" && /^(?:rax|eax|ax|al|ah)$/.test(s);

// SysV AMD64: a subsequent call can read AL for a variadic argument
// count. Follow local code until a full overwrite or a fixed libc call
// with an integer/pointer return. A tail jump has the same obligation.
export function discardedThroughAmd64Calls(
  host: Host,
  from: number,
  entry: number,
): boolean {
  if (!host.getOpsAt || !host.getFunctionType || !host.getFunctionAt) {
    return false;
  }
  const read = host.getOpsAt;
  const first = read.call(host, from, 1)[0];
  if (
    first?.addr !== from || !first.size || first.type !== "call" ||
    first.jump !== entry
  ) return false;
  const ops = new Map<number, InstructionInfo>();
  const memo = new Map<string, boolean>();
  let budget = 144;
  const visit = (addr: number, repeated = false): boolean => {
    const key = addr + "/" + repeated;
    if (memo.has(key)) return memo.get(key)!;
    if (--budget < 0) return false;
    memo.set(key, false);
    if (!ops.has(addr)) {
      for (const op of read.call(host, addr, 12)) ops.set(op.addr, op);
    }
    const op = ops.get(addr);
    if (!op?.size || op.opex?.packet || op.delay) return false;
    const step = () => visit(addr + op.size!, repeated);
    const m = extractMnemonic(op);
    const args = op.opex?.operands;
    const next = () => {
      if (m === "ret" && repeated && op.type === "ret") return true;
      if (m === "nop" || m === "endbr64") return step();
      if (m === "call" && op.type === "call" && op.jump !== undefined) {
        // A repeated invocation can preserve the original register on its
        // empty path. Check its continuation too.
        if (op.jump === entry) return !repeated && visit(entry, true) && step();
        const f = host.getFunctionAt!(op.jump);
        if (f?.name.startsWith("sym.imp.")) {
          const sig = host.getFunctionType!(f.name);
          const ret = sig?.ret ?? sig?.return;
          return !!ret &&
            /(?:\*|^(?:u?int(?:32_t|64_t)?|(?:s?size|off)_t|long))$/.test(
              ret.trim(),
            ) &&
            !!sig?.args?.length && !sig.args.some(isVariadicParameter);
        }
        return visit(op.jump);
      }
      if (m === "jmp" && op.type === "jmp" && op.jump !== undefined) {
        return visit(op.jump, repeated);
      }
      if (
        /^j(?:e|ne|a|ae|b|be|g|ge|l|le|s|ns)$/.test(m) && op.type === "cjmp" &&
        op.jump !== undefined
      ) return visit(op.jump, repeated) && step();
      if (
        !args?.length ||
        !/^(?:test|cmp|push|pop|mov|movzx|movsx|lea|add|sub|xor|and|or)$/.test(
          m,
        )
      ) return false;
      const dst = args[0];
      if (
        m === "xor" && dst.type === "reg" &&
        (dst.value === "rax" || dst.value === "eax") &&
        args[1]?.value === dst.value
      ) return true;
      if (
        op.regs_read?.some(result) ||
        args.some((a) =>
          result(a.base) || result(a.index) ||
          a.type === "reg" && result(a.value) && a.rw !== 2
        )
      ) return false;
      if (dst.type === "reg" && result(dst.value)) {
        return dst.rw === 2 && (dst.value === "rax" || dst.value === "eax");
      }
      return step();
    };
    const killed = next();
    memo.set(key, killed);
    return killed;
  };
  return visit(from + first.size);
}
