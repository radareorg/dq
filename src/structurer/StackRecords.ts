import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  rewriteExpressions,
  variableNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprStmtNode,
  MemberAccessExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  memoryBitWidth,
  operandLiteral,
  operandName,
  RegisterExpression,
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { type StructField, structSize } from "../types/StructLayout.ts";
import { glibcAmd64Action } from "../semantics/SignalHandler.ts";
import { isAutoNamedSlot } from "./AstFixup.ts";

function stackBase(n: AstNode, arch: ArchModel) {
  while (
    n instanceof BinaryExpr && n.op === "-" &&
    n.right instanceof ConstExpr && typeof n.right.value === "number" &&
    Number.isSafeInteger(n.right.value) && n.right.value > 0
  ) n = n.left;
  return n instanceof VarRefExpr && arch.isStackPointer(n.name) ? n : undefined;
}

// A propagated SP expression may include pushes made by earlier calls.
// Prove the actual argument at the call site from its reaching copy.
function frameArgument(
  fn: IRFunction,
  arch: ArchModel,
  call: CallExpr,
  index: number,
  sp: string,
) {
  const block = fn.basicBlocks.get(fn.addr);
  if (!block || block.predecessors.size) return;
  const reg = call.argumentStorage?.[index];
  if (!reg || arch.isStackBase(reg)) return;
  const bits = arch.stackSlotSize() * 8;
  const setup = new Set<number>();
  let space = 0, copied = false;
  for (const inst of block.instructions) {
    if (inst.addr === call.addrRange[0]) {
      return inst.isCall() && copied ? { setup, space } : undefined;
    }
    if (inst.isCall()) {
      copied = false;
      continue;
    }
    if (
      inst.isJump() || inst.isReturn() || inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) return;
    if (someRegisterWrite(inst, (n) => arch.isStackPointer(n))) {
      const writes = instructionExprs(inst).filter((e) =>
        e instanceof AssignExpression &&
        e.dst instanceof RegisterExpression && e.dst.register.name === sp
      );
      const change =
        writes.length === 1 && writes[0] instanceof AssignExpression
          ? constantAdjustment(writes[0].src)
          : undefined;
      if (
        !(change?.base instanceof RegisterExpression) ||
        change.base.register.name !== sp ||
        change.offset === undefined || change.offset >= 0
      ) return;
      setup.add(inst.addr);
      // Only count the last reservation. Earlier pushes can be saved registers.
      space = inst.opcode === IROpcode.Sub || inst.opcode === IROpcode.Assign
        ? -change.offset
        : 0;
      copied = false;
    }
    if (someRegisterWrite(inst, (n) => arch.sameRegister(n, reg))) {
      const e = inst.expr;
      copied = instructionExprs(inst).length === 1 &&
        e instanceof AssignExpression &&
        e.dst instanceof RegisterExpression && e.dst.register.name === reg &&
        e.dst.register.size === bits && e.src instanceof RegisterExpression &&
        e.src.register.name === sp && e.src.register.size === bits;
    }
  }
}

/** Join a typed, address-taken frame object and its separately named fields.
 * Leave ambiguous frames, overlapping views and user declarations intact. */
export function recoverStackRecord(
  stmts: AstNode[],
  fn: IRFunction,
  arch: ArchModel,
  parameters: ReadonlySet<string>,
  r2?: Pick<Radare2Interface, "getFunctionType" | "getStructLayouts">,
) {
  if (!r2?.getFunctionType || !r2.getStructLayouts) return;
  const names = new Set(parameters);
  const uses: VarRefExpr[] = [];
  const args: { call: CallExpr; index: number; sp: VarRefExpr }[] = [];
  walkAst(stmts, (n) => {
    if (n instanceof VarRefExpr || n instanceof VariableDeclNode) {
      names.add(n.name);
    }
    if (n instanceof VarRefExpr && arch.isStackPointer(n.name)) uses.push(n);
    if (!(n instanceof CallExpr) || n.callee || n.receiver) return;
    n.args.forEach((arg, index) => {
      const sp = stackBase(arg, arch);
      if (sp) args.push({ call: n, index, sp });
    });
  });
  if (args.length !== 1) return;
  const { call, index, sp } = args[0];
  const param = r2.getFunctionType(call.func)?.args?.[index];
  const tag = typeof param?.type === "string" &&
    /^struct\s+([a-zA-Z_]\w*)\s*\*$/.exec(param.type.trim())?.[1];
  if (!tag) return;
  const frame = frameArgument(fn, arch, call, index, sp.name);
  if (!frame) return;
  const layouts = r2.getStructLayouts();
  const bytes = structSize(tag, layouts);
  const fields = layouts.get(tag);
  if (!bytes || bytes > frame.space || !fields || fields.some((f) => f.union)) {
    return;
  }
  const members = new Map<string, StructField>();
  const remove = new Set<AstNode>();
  for (const { storage, name } of fn.localVarFacts) {
    if (storage.kind !== "stack") continue;
    if (storage.baseRole !== "stack" || storage.base !== sp.name) return;
    const { offset, width } = storage;
    if (offset >= bytes) continue;
    if (offset < 0 || !isAutoNamedSlot(name) || !width || members.has(name)) {
      return;
    }
    const matches = fields.filter((f) =>
      f.offset < offset + width / 8 && f.offset + f.size > offset
    );
    const field = matches[0];
    if (
      matches.length !== 1 || field.offset !== offset ||
      field.size * 8 !== width ||
      !/^[a-zA-Z_]\w*$/.test(field.name) ||
      !/^(?:u?int(?:8|16|32|64)_t|(?:unsigned |signed )?(?:int|short|long|char))$/
        .test(field.type)
    ) return;
    const decl = stmts.find((n) =>
      n instanceof VariableDeclNode && n.name === name
    );
    if (
      !(decl instanceof VariableDeclNode) || !decl.weakType ||
      decl.initializer ||
      decl.typeInfo.size !== width || parameters.has(name)
    ) return;
    members.set(name, field);
    remove.add(decl);
  }
  if (!members.size || new Set(members.values()).size !== members.size) return;
  let valid = true, referenced = false;
  walkAst(stmts, (n, parent) => {
    if (
      n instanceof VariableDeclNode && members.has(n.name) && !remove.has(n)
    ) valid = false;
    if (!(n instanceof VarRefExpr)) return;
    const field = members.get(n.name);
    if (!field) return;
    referenced = true;
    if (
      n.typeInfo && n.typeInfo.size !== field.size * 8 ||
      parent instanceof UnaryExpr && parent.op === "&"
    ) valid = false;
  });
  if (!valid || !referenced) return;
  let allowed = 1;
  for (const stmt of stmts) {
    if (
      stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr &&
      stmt.target.name === sp.name && frame.setup.has(stmt.addrRange[0]) &&
      stackBase(stmt.value, arch)?.name === sp.name
    ) {
      remove.add(stmt);
      allowed += 2;
    }
  }
  if (uses.length !== allowed) return;
  let name = "record";
  for (let i = 2; names.has(name); i++) name = "record" + i;
  const type = new TypeInfo("struct " + tag, bytes * 8);
  const range = call.addrRange;
  call.args[index] = new UnaryExpr(
    range,
    UnaryOperator.AddressOf,
    new VarRefExpr(range, name, type),
    TypeInfo.pointer(type, arch.stackSlotSize() * 8),
  );
  for (const stmt of stmts) {
    rewriteExpressions(stmt, (n) => {
      const field = n instanceof VarRefExpr && members.get(n.name);
      return field
        ? new MemberAccessExpr(
          n.addrRange,
          new VarRefExpr(n.addrRange, name, type),
          field.name,
          new TypeInfo(field.type, field.size * 8),
        )
        : n;
    });
  }
  stmts.splice(
    0,
    stmts.length,
    new VariableDeclNode(range, name, type),
    ...stmts.filter((n) => !remove.has(n)),
  );
}

// A store to the first word of struct sigaction assigns the handler,
// not the whole object. The verified libc import and handler registration
// establish the ABI. SA_SIGINFO selects a different function pointer type.
export function recoverSignalAction(
  body: AstNode[],
  ir: IRFunction,
  insts: IRInstruction[],
  host: Pick<Radare2Interface, "isGnuLibcImport" | "isSignalHandler">,
) {
  if (
    ir.callingConvention?.name !== "amd64" || !host.isGnuLibcImport ||
    !host.isSignalHandler
  ) return;
  for (let i = 1; i + 2 < body.length; i++) {
    const load = body[i - 1],
      act = body[i],
      flags = body[i + 1],
      stmt = body[i + 2];
    if (
      !(act instanceof VariableDeclNode) ||
      act.typeInfo.name !== "struct sigaction" ||
      !(act.initializer instanceof VarRefExpr) ||
      !(load instanceof AssignmentNode && load.target instanceof VarRefExpr &&
        load.target.name === act.initializer.name &&
        load.value instanceof ConstExpr &&
        typeof load.value.value === "number") ||
      !(flags instanceof VariableDeclNode && flags.weakType &&
        flags.typeInfo.size === 32 &&
        flags.initializer instanceof ConstExpr &&
        typeof flags.initializer.value === "number") ||
      flags.initializer.value & glibcAmd64Action.sigInfo ||
      !(stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr)
    ) continue;
    const call = stmt.expr, arg = call.args[1];
    if (
      call.func !== "sigaction" || call.args.length !== 3 || call.callee ||
      call.receiver ||
      !(arg instanceof UnaryExpr && arg.op === "&" &&
        arg.operand instanceof VarRefExpr && arg.operand.name === act.name) ||
      variableNames(body).has(flags.name)
    ) continue;
    const pos = insts.findIndex((ins) => ins.addr === act.addrRange[0]);
    const handler = insts[pos], mask = insts[pos + 1], use = insts[pos + 2];
    if (
      !handler || handler.mnemonic !== "mov" || mask?.mnemonic !== "mov" ||
      handler.endAddr !== mask.addr || mask.endAddr !== use?.addr ||
      use.addr !== call.addrRange[0] || !use.isCall() ||
      use.jump === undefined ||
      use.conditionalCall || use.callTargetAddr !== use.jump ||
      operandName(handler.operands[1]) !== act.initializer.name ||
      operandLiteral(mask.operands[1]) !== flags.initializer.value
    ) continue;
    const object = ir.localVarFacts.find((v) => v.name === act.name)?.storage;
    const at = (op: IRInstruction, offset: number, width: number) => {
      const dst = op.operands[0];
      return dst instanceof IRMemoryRef && hasFixedBaseOffset(dst) &&
        object?.kind === "stack" && object.base === dst.base.name &&
        dst.offset === object.offset + offset && memoryBitWidth(dst) === width;
    };
    if (
      !at(handler, 0, 64) || !at(mask, glibcAmd64Action.flagsOffset, 32) ||
      !host.isGnuLibcImport(use.jump, "sigaction") ||
      !host.isSignalHandler(load.value.value)
    ) continue;
    const member = (node: AstNode, name: string, type: TypeInfo) =>
      new MemberAccessExpr(
        node.addrRange,
        new VarRefExpr(node.addrRange, act.name, act.typeInfo),
        name,
        type,
      );
    const pointer = new TypeInfo("void (*)(int)", 64, true);
    const cast = new CastExpr(act.addrRange, pointer, act.initializer);
    cast.requiredInC = true;
    act.initializer = undefined;
    body.splice(
      i + 1,
      1,
      new AssignmentNode(
        act.addrRange,
        member(act, "sa_handler", pointer),
        cast,
      ),
      new AssignmentNode(
        flags.addrRange,
        member(flags, "sa_flags", flags.typeInfo),
        flags.initializer,
      ),
    );
  }
}
