import {
  type AstNode,
  BlockNode,
  CallExpr,
  IfNode,
} from "../ast/HighLevelAST.ts";
import { containsStateBarrier, machineReads } from "../ast/AstTraversal.ts";
import { type ArchModel, indirectResultRegister } from "../arch/ArchUtils.ts";
import type { IRInstruction } from "../ir/IR.ts";
import { cScalarBits } from "../types/CTypeParser.ts";

export type Boundary = { inst: IRInstruction; live: Set<string> };
export function callBoundary(
  call: AstNode | undefined,
  calls: ReadonlyMap<number, IRInstruction>,
  arch: ArchModel,
): Boundary | undefined {
  if (
    !(call instanceof CallExpr) || call.callee || call.syscall ||
    call.branchTargets || call.machineClobbers ||
    containsStateBarrier(call)
  ) return;
  const inst = calls.get(call.addrRange[0]);
  if (
    !inst || inst.conditionalCall || !inst.callTarget ||
    inst.sampledCallee ||
    arch.isRegister(inst.callTarget)
  ) return;
  const abi = inst.callStorage;
  const live = new Set([
    ...machineReads(call, arch),
    ...abi?.argumentRegisters ?? arch.getArgumentRegisters(),
    ...call.argumentStorage ?? [],
    ...arch.registerVarargs(inst)?.floating ?? [],
  ]);
  const result = call.typeInfo;
  for (
    const role of [
      abi ? abi.receiverRegister : arch.selfRegisterName(),
      abi ? abi.errorRegister : arch.errorRegisterName(),
      call.swiftError?.storage,
      !result ||
        (!result.isPointer && result.name !== "void" &&
          !cScalarBits(result.name))
        ? indirectResultRegister(arch)
        : undefined,
    ]
  ) if (role) live.add(role);
  return { inst, live };
}

/** Count each machine input once per occurrence, including implicit
 * callee reads. A discarded statement can release its own inputs. */
export function countMachineReads(
  stmts: AstNode[],
  arch: ArchModel,
  observe?: (node: AstNode) => void,
) {
  const counts = new Map<string, number>();
  const adjust = (names: string[], delta: number) => {
    for (const name of names) {
      const n = (counts.get(name) ?? 0) + delta;
      if (n) counts.set(name, n);
      else counts.delete(name);
    }
  };
  adjust(machineReads(stmts, arch, "all", observe), 1);
  return { counts, adjust };
}

/** A write kills only views completely covered by its bits. */
export function forEachWrittenView(
  arch: ArchModel,
  name: string,
  visit: (view: string) => void,
) {
  visit(name);
  if (!arch.isRegister(name)) return;
  for (const view of arch.registerViews(name)) {
    if (view !== name && arch.registerWriteCovers(name, view)) visit(view);
  }
}

/** Resolve supported branch edges only on demand. Record targets in
 * reverse tree order so the first statement at an address wins. */
export function statementPaths(stmts: AstNode[]) {
  const edges = new Map<AstNode, (AstNode | undefined)[]>(),
    targets = new Map<number, AstNode>();
  function connect(list: AstNode[], next?: AstNode): AstNode | undefined {
    for (let i = list.length - 1; i >= 0; i--) {
      const stmt = list[i];
      if (stmt instanceof IfNode) {
        const no = stmt.elseBlock
          ? connect(stmt.elseBlock.statements, next)
          : next;
        edges.set(stmt, [connect(stmt.thenBlock.statements, next), no]);
      } else {
        edges.set(stmt, [
          stmt instanceof BlockNode ? connect(stmt.statements, next) : next,
        ]);
      }
      targets.set(stmt.addrRange[0], stmt);
      next = stmt;
    }
    return next;
  }
  connect(stmts);
  function resolveTarget(target: number) {
    const exact = targets.get(target);
    if (exact) return exact;
    // Removed setup may leave a gap. Never enter a retained expression
    // midway or round an out-of-function target up to the first node.
    let before = false, next: AstNode | undefined;
    for (const [addr, node] of targets) {
      if (addr <= 0) continue;
      if (addr < target) {
        if (
          !(node instanceof IfNode || node instanceof BlockNode) &&
          target < node.addrRange[1]
        ) return;
        before = true;
      } else if (!next || addr < next.addrRange[0]) next = node;
    }
    return before ? next : undefined;
  }
  return { edges, resolveTarget };
}
