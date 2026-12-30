import { extractMnemonic } from "../arch/Instructions.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { countAst, walkAst } from "../ast/AstTraversal.ts";
import {
  BinaryExpr,
  ConstExpr,
  type FunctionNode,
  MemExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import type {
  BasicBlockInfo,
  FunctionCFG,
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

type Client = Pick<
  Radare2Interface,
  | "getIncomingDirectCallsAt"
  | "getFunctionCFG"
  | "isGnuLibcImport"
  | "getStructLayouts"
  | "getNamedTypeSizes"
>;
const saved = new Set(["rbp", "rbx", "r12", "r13", "r14", "r15"]);

// Some x86 backends provide only explicit operand access flags.
function clobbers(op: InstructionInfo, reg: string, arch: ArchModel) {
  if (op.regs_write?.some((r) => arch.sameRegister(reg, r))) return true;
  const m = extractMnemonic(op);
  if (/^(?:j[a-z]+|test|cmp|nop)$/.test(m)) return false;
  const dst = op.opex?.operands?.[0];
  if (
    !dst || !/^(?:mov(?:zx|sx|sxd)?|lea|add|sub|xor|and|or|set[a-z]+)$/.test(m)
  ) return true;
  if (dst.type === "mem") return false;
  return dst.type !== "reg" || typeof dst.value !== "string" ||
    arch.sameRegister(reg, dst.value);
}

// Trace a full-width argument copy in the call's own block.
function source(
  ops: InstructionInfo[],
  index: number,
  reg: string,
  arch: ArchModel,
) {
  for (let i = index - 1; i >= 0; i--) {
    const op = ops[i];
    if (!clobbers(op, reg, arch)) continue;
    const [dst, src] = op.opex?.operands ?? [];
    if (
      extractMnemonic(op) === "mov" && dst?.type === "reg" &&
      dst.value === reg &&
      src?.type === "reg" && typeof src.value === "string" && src.size === 8 &&
      saved.has(src.value)
    ) return { reg: src.value, index: i };
    return;
  }
}

// On each predecessor path the same pointer must be supplied to a
// known output parameter before being forwarded to this function.
export function statArgument(
  cfg: FunctionCFG,
  site: number,
  arg: string,
  arch: ArchModel,
  isStat: (addr: number) => boolean,
) {
  const block = cfg.blocks.find((b) => b.ops.some((op) => op.addr === site));
  if (!block) return false;
  const index = block.ops.findIndex((o) => o.addr === site);
  const copy = source(block.ops, index, arg, arch);
  if (!copy) return false;
  const done = new Map<number, boolean>();
  const writes = (op: InstructionInfo) => clobbers(op, copy.reg, arch);
  const visit = (b: BasicBlockInfo, end: number): boolean => {
    if (done.has(b.addr)) return done.get(b.addr)!;
    if (done.size >= 128 || b.rawSwitchOp) return false;
    done.set(b.addr, false);
    for (let i = end - 1; i >= 0; i--) {
      const o = b.ops[i];
      if (o.type === "call" && o.jump !== undefined) {
        const out = source(b.ops, i, "rsi", arch);
        if (out?.reg !== copy.reg || !isStat(o.jump)) continue;
        if (b.ops.slice(out.index + 1, i).some(writes)) return false;
        // Require an actual stack object and a stable saved register.
        for (let j = out.index - 1; j >= 0; j--) {
          const init = b.ops[j];
          if (init.type?.includes("call")) return false;
          if (!writes(init)) continue;
          const [dst, src] = init.opex?.operands ?? [];
          if (
            extractMnemonic(init) !== "lea" || dst?.value !== copy.reg ||
            src?.type !== "mem" || src.base !== "rsp" || src.index
          ) return false;
          done.set(b.addr, true);
          return true;
        }
        return false;
      }
      if (!o.type || /call|ill|null|trap|swi/.test(o.type) || writes(o)) {
        return false;
      }
    }
    const preds = cfg.blocks.filter((p) =>
      p.jump === b.addr || p.fail === b.addr || p.succs.includes(b.addr)
    );
    if (!preds.length || !preds.every((p) => visit(p, p.ops.length))) {
      return false;
    }
    done.set(b.addr, true);
    return true;
  };
  return visit(block, copy.index);
}

// Combine the libc output argument with independent load widths and
// offsets from the callee. Leave incompatible or mixed uses alone.
export function recoverCallerObjects(
  fn: FunctionNode,
  entry: number,
  arch: ArchModel,
  host: Client,
) {
  if (!host.getIncomingDirectCallsAt || !host.isGnuLibcImport) return;
  const fields = host.getStructLayouts?.().get("stat");
  if (!fields?.some((f) => f.name === "st_mode")) return;
  for (const p of fn.signature.parameters) {
    if (
      !p.weakType || !/^u?int64_t$/.test(p.type.name) ||
      typeof p.storage !== "string"
    ) continue;
    const uses: VarRefExpr[] = [];
    walkAst(fn.body, (n) => {
      if (
        !(n instanceof MemExpr) || !n.typeInfo?.size ||
        !(n.expr instanceof BinaryExpr) || n.expr.op !== "+" ||
        !(n.expr.left instanceof VarRefExpr) || n.expr.left.name !== p.name ||
        !(n.expr.right instanceof ConstExpr) ||
        n.hardwareRegister
      ) return;
      const offset = Number(n.expr.right.value);
      if (
        fields.some((f) =>
          !f.union && f.offset === offset && f.size * 8 === n.typeInfo?.size &&
          f.name.startsWith("st_")
        )
      ) uses.push(n.expr.left);
    });
    if (
      !uses.length ||
      uses.length !==
        countAst(fn.body, (n) => n instanceof VarRefExpr && n.name === p.name)
    ) continue;
    const callers = host.getIncomingDirectCallsAt(entry, true);
    if (!callers.length || callers.length > 4) continue;
    const imports = new Map<number, boolean>();
    const isStat = (addr: number) => {
      if (!imports.has(addr)) {
        imports.set(
          addr,
          ["fstat", "stat", "lstat"].some((name) =>
            host.isGnuLibcImport!(addr, name)
          ),
        );
      }
      return imports.get(addr)!;
    };
    const storage = p.storage;
    if (
      !callers.every((site) => {
        try {
          return statArgument(
            host.getFunctionCFG(site),
            site,
            storage,
            arch,
            isStat,
          );
        } catch {
          return false;
        }
      })
    ) continue;
    p.type = TypeInfo.pointer(
      new TypeInfo(
        "struct stat",
        host.getNamedTypeSizes?.().get("struct stat") ?? 0,
      ),
      64,
      "struct stat *",
    );
    for (const use of uses) use.typeInfo = p.type;
    (fn.factNotes ??= []).push(p.name + " points to a libc stat output object");
  }
}

// Preserve C truth semantics for a weak integer input. Every caller
// supplies a zero-extended byte, and only its truth value is observed.
// Reject wider inputs: converting 0x100 to bool would change a DL test.
export function recoverBytePredicates(
  fn: FunctionNode,
  entry: number,
  arch: ArchModel,
  host: Pick<Radare2Interface, "getIncomingDirectCallsAt" | "getCallSetupAt">,
) {
  if (!host.getIncomingDirectCallsAt || !host.getCallSetupAt) return;
  for (const p of fn.signature.parameters) {
    if (
      !p.weakType || !/^u?int(32|64)_t$/.test(p.type.name) ||
      typeof p.storage !== "string"
    ) continue;
    const uses: VarRefExpr[] = [];
    walkAst(fn.body, (n) => {
      if (
        n instanceof BinaryExpr && (n.op === "==" || n.op === "!=") &&
        !n.floating &&
        n.integer?.bits === 8 && n.left instanceof VarRefExpr &&
        n.left.name === p.name &&
        n.left.integer?.bits === 8 && n.right instanceof ConstExpr &&
        n.right.value === 0
      ) uses.push(n.left);
    });
    if (
      !uses.length ||
      uses.length !==
        countAst(fn.body, (n) => n instanceof VarRefExpr && n.name === p.name)
    ) continue;
    const sites = host.getIncomingDirectCallsAt(entry, true);
    const reg = p.storage;
    if (
      !sites.length || !sites.every((site) => {
        const setup = host.getCallSetupAt!(site, 12);
        for (let i = setup.length - 1; i >= 0; i--) {
          const op = setup[i];
          if (!clobbers(op, reg, arch)) continue;
          const [dst, src] = op.opex?.operands ?? [];
          if (
            dst?.type !== "reg" || typeof dst.value !== "string" ||
            !arch.registerWriteDefines(dst.value, reg)
          ) return false;
          if (
            extractMnemonic(op) === "movzx" && src?.size === 1 &&
            (src.type === "reg" || src.type === "mem")
          ) return true;
          return extractMnemonic(op) === "mov" && src?.type === "imm" &&
            (src.value === 1 || src.value === 0);
        }
        return false;
      })
    ) continue;
    p.type = new TypeInfo("bool", 8);
    for (const use of uses) use.typeInfo = p.type;
    (fn.factNotes ??= []).push(
      p.name + " is inferred as bool from byte inputs used only in zero tests",
    );
  }
}
