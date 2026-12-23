import {
  ArrayAccessExpr,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  MemExpr,
  type VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst, walkAst } from "../ast/AstTraversal.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
import { typeShape } from "../types/CTypeParser.ts";
import { bitProjection } from "./BitPermutation.ts";

export function ordinaryMemory(node: ExprNode) {
  return !someAst(
    node,
    (n) =>
      n instanceof MemExpr && !!(n.hardwareRegister || n.symbol) ||
      /\b(?:volatile|_Atomic)\b/.test(n.typeInfo?.name ?? "") ||
      n instanceof CastExpr && /\b(?:volatile|_Atomic)\b/.test(n.toType.name),
  );
}

interface Assembly {
  base: VarRefExpr;
  offset: number;
  bits: number;
  order: "le" | "be";
}

// Assign each read its own source bits. A full permutation must use
// exactly one byte at each address, with no gaps or masked-away reads.
function assembly(
  node: BinaryExpr,
  pointers: Set<string>,
): Assembly | undefined {
  const width = node.integer?.bits ?? node.typeInfo?.size;
  if (![16, 32, 64].includes(width ?? 0) || !ordinaryMemory(node)) return;
  let base: VarRefExpr | undefined;
  const offsets: number[] = [];
  const projection = bitProjection(node, (e) => {
    const type = typeShape(e.typeInfo);
    if (
      e.typeInfo?.size !== 8 || type?.pointerDepth || !type?.scalar?.unsigned ||
      type.scalar.bits !== 8
    ) return;
    let address;
    if (e instanceof MemExpr) address = constantByteAddress(e.expr);
    else if (e instanceof ArrayAccessExpr && e.index instanceof ConstExpr) {
      const n = Number(e.index.value);
      const start = constantByteAddress(e.array);
      if (
        start && typeof e.index.value !== "string" && Number.isSafeInteger(n)
      ) address = { base: start.base, offset: start.offset + n };
    }
    if (
      !address || !pointers.has(address.base.name) ||
      !Number.isSafeInteger(address.offset) || address.offset < 0 ||
      base && address.base.name !== base.name
    ) return;
    base = address.base;
    const lane = offsets.push(address.offset) - 1;
    return new Map(
      Array.from({ length: 8 }, (_, bit) => [bit, lane * 8 + bit]),
    );
  }, width);
  if (
    !projection || !base || ![2, 4, 8].includes(offsets.length) ||
    projection.size !== offsets.length * 8
  ) return;
  const offset = Math.min(...offsets);
  if (new Set(offsets).size !== offsets.length) return;
  for (const order of ["le", "be"] as const) {
    let valid = true;
    for (const [bit, source] of projection) {
      const lane = bit >> 3;
      if (
        bit >= projection.size || (bit & 7) !== (source & 7) ||
        offsets[source >> 3] !==
          offset + (order === "le" ? lane : offsets.length - 1 - lane)
      ) {
        valid = false;
        break;
      }
    }
    if (valid) return { base, offset, bits: projection.size, order };
  }
}

export function recoverByteAssemblies(
  fn: FunctionNode,
  emit: (node: BinaryExpr, load: Assembly) => ExprNode | undefined,
) {
  const pointers = new Set(
    fn.signature.parameters.filter((p) =>
      p.type.name.includes("*") && !/\b(?:volatile|_Atomic)\b/.test(p.type.name)
    ).map((p) => p.name),
  );
  if (!pointers.size) return;
  walkAst(fn.body, (node, parent, key) => {
    if (
      !(node instanceof BinaryExpr) || node.op !== "|" || !parent ||
      key === undefined ||
      parent instanceof BinaryExpr && parent.op === "|"
    ) return;
    const load = assembly(node, pointers);
    const result = load && emit(node, load);
    if (result) Reflect.set(parent, key, result);
  });
}
