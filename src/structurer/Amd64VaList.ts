import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  type FunctionNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableNames, walkAst } from "../ast/AstTraversal.ts";
import {
  hasFixedBaseOffset,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  type IROperand,
  IRRegister,
  type IRStackVariableStorage,
  memoryBitWidth,
  operandLiteral,
  operandName,
  TypeInfo,
} from "../ir/IR.ts";
import { entryFrame } from "./StackSlot.ts";

const gp = ["rdi", "rsi", "rdx", "rcx", "r8", "r9"];
const fp = Array.from({ length: 8 }, (_, i) => "xmm" + i);

function displacement(op: IROperand, base: string, bits?: number) {
  if (
    op instanceof IRMemoryRef && hasFixedBaseOffset(op) &&
    op.base.name === base && (!bits || memoryBitWidth(op) === bits)
  ) return op.offset;
}

// A conditional save of the vector argument bank, preceded by the
// remaining integer argument saves, identifies the SysV register save area.
function saveArea(insts: IRInstruction[], base: string, named: number) {
  const branch = insts.findIndex((i) =>
    i.isJump() || i.isCall() || i.isReturn()
  );
  const test = insts[branch - 1], skip = insts[branch];
  if (
    test?.mnemonic !== "test" || operandName(test.operands[0]) !== "al" ||
    operandName(test.operands[1]) !== "al" || skip.mnemonic !== "je" ||
    skip.jump === undefined || skip.jump !== insts[branch + fp.length]?.endAddr
  ) return;
  const first = displacement(insts[branch + 1].operands[0], base, 128);
  if (first === undefined) return;
  const area = first - 48;
  const saves = (i: number, reg: string, offset: number, bits: number) => {
    const inst = insts[i];
    return inst?.mnemonic === (bits === 128 ? "movaps" : "mov") &&
      operandName(inst.operands[1]) === reg &&
      displacement(inst.operands[0], base, bits) === offset;
  };
  if (
    fp.every((r, i) => saves(branch + 1 + i, r, first + 16 * i, 128)) &&
    gp.every((r, i) =>
      i < named || saves(branch - 1 - gp.length + i, r, area + 8 * i, 64)
    )
  ) return area;
}

// Prove all four va_list fields and the address reaching the consumer.
// Only track a straight-line suffix of mov/lea instructions in its block.
function setup(
  ir: IRFunction,
  arch: ArchModel,
  insts: IRInstruction[],
  slot: IRStackVariableStorage,
  named: number,
  call: CallExpr,
) {
  const { base, offset } = slot;
  const frame = entryFrame(ir.entryBlock.instructions, arch);
  const delta = base === "rbp"
    ? frame?.fp
    : base === "rsp"
    ? frame?.sp
    : undefined;
  if (delta === undefined) return;
  const area = saveArea(insts, base, named);
  if (area === undefined || area + 176 > -delta || offset + 24 > area) return;
  const addr = call.addrRange[0];
  const block = [...ir.basicBlocks.values()].find((b) =>
    b.instructions.some((i) => i.addr === addr)
  );
  if (!block) return;
  const list = block.instructions;
  const end = list.findIndex((i) => i.addr === addr);
  const use = list[end];
  if (
    !use.isCall() || use.conditionalCall || use.tailCall || use.sampledCallee
  ) return;
  const reg = use.callTarget === "__vsnprintf_chk"
    ? "r9"
    : use.callTarget === "vsnprintf"
    ? "rcx"
    : undefined;
  if (!reg) return;
  let start = end;
  while (start && ["mov", "lea"].includes(list[start - 1].mnemonic ?? "")) {
    start--;
  }
  const addresses = new Map<string, number>();
  const fields = new Map<number, number>([[0, 8 * named], [4, 48], [
    8,
    8 - delta,
  ], [16, area]]);
  for (const i of list.slice(start, end)) {
    const [dst, src] = i.operands;
    if (dst instanceof IRRegister) {
      if (arch.sameRegister(dst.name, base)) return;
      for (const key of addresses.keys()) {
        if (arch.sameRegister(dst.name, key)) addresses.delete(key);
      }
      const disp = displacement(src, base);
      if (i.mnemonic === "lea" && disp !== undefined && dst.size === 64) {
        addresses.set(dst.name, disp);
      }
      continue;
    }
    const disp = displacement(dst, base);
    if (disp === undefined || i.mnemonic !== "mov") return;
    const field = disp - offset;
    if (field >= 24 || field <= -8) continue;
    const value = field < 8
      ? operandLiteral(src)
      : addresses.get(operandName(src) ?? "");
    if (
      value === undefined || fields.get(field) !== value ||
      displacement(dst, base, field < 8 ? 32 : 64) === undefined
    ) return;
    fields.delete(field);
  }
  if (!fields.size && addresses.get(reg) === offset) return reg;
}

function reference(n: AstNode, name: string): boolean {
  return n instanceof VarRefExpr && n.name === name;
}

function address(n: AstNode, name: string) {
  return n instanceof UnaryExpr && n.op === "&" && reference(n.operand, name);
}

// A single, unconditional consumer permits an adjacent va_end. Do not
// change the signature if any of the apparent parameters survive as uses.
export function recoverAmd64VaList(
  fn: FunctionNode,
  ir: IRFunction,
  insts: IRInstruction[],
  arch: ArchModel,
) {
  const cc = ir.callingConvention;
  if (
    cc?.name !== "amd64" || cc.args.join() !== gp.join() ||
    !cc.registerVarargs || cc.registerVarargs.sharedPositions ||
    cc.registerVarargs.floating.join() !== fp.join() ||
    fn.signature.returnTypeSource !== "default" || !ir.entryBlock
  ) return;
  const params = fn.signature.parameters;
  const bank = [...gp, ...fp];
  if (
    params.length !== bank.length + 1 || params[bank.length].storage !== "^" ||
    bank.some((r, i) => params[i].storage !== r)
  ) return;
  const lists = ir.localVarFacts.filter((v) =>
    v.type?.name === "va_list" && v.kind === "local"
  );
  if (lists.length !== 1 || lists[0].storage.kind !== "stack") return;
  const { name, storage } = lists[0];
  const body = fn.body.statements;
  const decl = body.find((s) =>
    s instanceof VariableDeclNode && s.name === name
  );
  if (!(decl instanceof VariableDeclNode) || decl.typeInfo.name !== "va_list") {
    return;
  }
  const pos = decl.initializer
    ? body.indexOf(decl)
    : body.findIndex((n) =>
      n instanceof AssignmentNode && !n.indirectStore &&
      reference(n.target, name)
    );
  const init = body[pos], next = body[pos + 1];
  const value = init instanceof AssignmentNode ? init.value : decl.initializer;
  if (!(value instanceof ConstExpr) || typeof value.value !== "number") return;
  const named = value.value / 8;
  if (!Number.isInteger(named) || named < 1 || named >= gp.length) return;
  const expr = next instanceof ExprStmtNode
    ? next.expr
    : next instanceof AssignmentNode && next.target instanceof VarRefExpr
    ? next.value
    : undefined;
  const call = expr instanceof BinaryExpr && expr.op === "+" &&
      expr.left instanceof VarRefExpr
    ? expr.right
    : expr;
  if (
    !(call instanceof CallExpr) || call.func !== "vsnprintf" || call.callee ||
    call.receiver || call.args.length !== 4
  ) return;
  const arg = call.args[3];
  if (!(address(arg, name) || reference(arg, name))) return;
  const reg = setup(ir, arch, insts, storage, named, call);
  if (!reg) return;
  const used = variableNames(fn.body, true);
  if (
    params.slice(named).some((p, i) =>
      used.has(p.name) ||
      (i + named < gp.length
        ? !p.weakType
        : i + named < bank.length
        ? p.type.name !== "double"
        : p.type.name !== "int64_t")
    )
  ) return;
  // A retained address temporary is harmless if it is precisely the
  // register carrying this list to the call.
  let otherUse = false;
  body.forEach((n) => {
    if (n === init) return;
    if (
      n instanceof VariableDeclNode && n.name === reg && n.initializer &&
      address(n.initializer, name) && n.addrRange[0] < init.addrRange[0]
    ) return;
    walkAst(n, (s, parent, key) => {
      if (
        reference(s, name) && !(n === next &&
          (s === arg && parent === call.args && key === 3 ||
            arg instanceof UnaryExpr && s === arg.operand && parent === arg))
      ) otherUse = true;
    });
  });
  if (otherUse) return;
  const last = params[named - 1];
  params.splice(named, params.length - named, {
    name: "...",
    type: new TypeInfo("...", 0),
  });
  fn.attributes = { ...fn.attributes, variadic: true };
  const list = () => new VarRefExpr(arg.addrRange, name, decl.typeInfo);
  const start = new ExprStmtNode(
    init.addrRange,
    new CallExpr(init.addrRange, "va_start", [
      list(),
      new VarRefExpr(init.addrRange, last.name, last.type),
    ]),
  );
  const end = new ExprStmtNode(
    next.addrRange,
    new CallExpr(next.addrRange, "va_end", [list()]),
  );
  call.args[3] = list();
  decl.initializer = undefined;
  body.splice(pos + 2, 0, end);
  if (init === decl) body.splice(pos + 1, 0, start);
  else body[pos] = start;
}
