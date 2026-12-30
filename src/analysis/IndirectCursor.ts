import { localFacts, walkAst } from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConstExpr,
  type FunctionNode,
  MemExpr,
  TupleAssignmentNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// A machine-word load by itself cannot distinguish an integer slot from
// a pointer slot. Require the same byte cursor to be loaded, dereferenced,
// advanced and written back, with no competing uses of the slot.
export function recoverIndirectCursors(fn: FunctionNode, bits: number): void {
  const word = (t?: TypeInfo) =>
    t?.size === bits && !t.isPointer && /^u?int(32|64)_t$/.test(t.name);
  const slot = (t: TypeInfo) =>
    t.isPointer && t.size === bits && word(t.underlyingType);
  const inputs = fn.signature.parameters.filter((p) =>
    p.weakType && slot(p.type)
  );
  if (!inputs.length) return;
  const facts = localFacts(fn.body);
  for (const cursor of fn.body.statements) {
    if (
      !(cursor instanceof VariableDeclNode) || !cursor.weakType ||
      !cursor.typeInfo.isPointer || cursor.typeInfo.size !== bits ||
      !/^u?int8_t$/.test(cursor.typeInfo.underlyingType?.name ?? "") ||
      !(cursor.initializer instanceof MemExpr) ||
      !(cursor.initializer.expr instanceof VarRefExpr)
    ) continue;
    const load = cursor.initializer;
    const name = cursor.initializer.expr.name;
    const copy = facts.declarations.get(name);
    if (
      copy && (!copy.weakType || !slot(copy.typeInfo) ||
        !(copy.initializer instanceof VarRefExpr) ||
        fn.body.statements.indexOf(copy) < 0 ||
        fn.body.statements.indexOf(copy) >= fn.body.statements.indexOf(cursor))
    ) continue;
    const source = copy?.initializer;
    const input = inputs.find((p) =>
      p.name === (source instanceof VarRefExpr ? source.name : name)
    );
    if (
      !input || facts.declarations.has(input.name) ||
      facts.assigned.has(name) || facts.assigned.has(input.name) ||
      facts.addressTaken.has(cursor.name)
    ) continue;
    let advanced = false, accessed = false, invalid = false;
    const stores = new Set<MemExpr>();
    const refs: VarRefExpr[] = [];
    walkAst(fn.body, (node, parent, key) => {
      if (invalid) return;
      if (
        node instanceof VariableDeclNode && (
          node.name === cursor.name && node !== cursor ||
          node.name === name && node !== copy
        )
      ) invalid = true;
      if (
        node instanceof AssignmentNode && node.target instanceof MemExpr &&
        !node.indirectStore && node.target.expr instanceof VarRefExpr &&
        node.target.expr.name === name &&
        node.value instanceof VarRefExpr && node.value.name === cursor.name
      ) stores.add(node.target);
      if (!(node instanceof VarRefExpr)) return;
      if (node.name === cursor.name) {
        if (parent instanceof MemExpr) {
          if (parent.typeInfo?.size === 8) accessed = true;
          else invalid = true;
        }
        if (
          parent instanceof TupleAssignmentNode || key === "iterationVariable"
        ) invalid = true;
        if (parent instanceof AssignmentNode && parent.target === node) {
          const step = parent.value;
          if (
            !parent.indirectStore && step instanceof BinaryExpr &&
            (step.op === BinaryOperator.Add ||
              step.op === BinaryOperator.Sub) &&
            step.left instanceof VarRefExpr && step.left.name === cursor.name &&
            step.right instanceof ConstExpr && step.right.value === 1 &&
            (!step.integer || step.integer.bits === bits)
          ) advanced = true;
          else invalid = true;
        }
      }
      if (node.name !== name && node.name !== input.name) return;
      refs.push(node);
      if (copy && parent === copy && node === source) return;
      if (
        node.name !== name || !(parent instanceof MemExpr) ||
        !word(parent.typeInfo) || parent.symbol || parent.hardwareRegister ||
        (parent !== load && !stores.has(parent))
      ) invalid = true;
    });

    if (invalid || !stores.size || !advanced || !accessed) continue;
    const type = TypeInfo.pointer(cursor.typeInfo, bits);
    input.type = type;
    if (copy) copy.typeInfo = type;
    for (const ref of refs) ref.typeInfo = type;
    for (const mem of [load, ...stores]) mem.typeInfo = cursor.typeInfo;
  }
}
