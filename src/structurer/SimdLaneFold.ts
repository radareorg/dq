// src/structurer/SimdLaneFold.ts
// Collapse the per-byte lane reconstruction that r2's ESIL emits for full-width
// NEON bitwise ops (`orr/and/eor v1.16b, v1.16b, v0.16b`). Each 64-bit half is
// lifted into eight statements of the shape
//
//   T = (T & ~(0xff << 8k)) | (((T >> 8k) & 0xff) OP ((S >> 8k) & 0xff)) << 8k
//
// for k = 0..7. Because OR/AND/XOR are bit-independent, reconstructing a value
// byte-by-byte is identical to operating on the whole register, so a complete
// run of eight lanes folds to a single `T = T OP S`. The match is strict: any
// deviation (a partial run, a non-bitwise op, a wrong mask) leaves the
// statements untouched, so the rewrite can only ever be value-preserving.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  IfNode,
  LoopNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

const U64 = (1n << 64n) - 1n;
const BITWISE = new Set<BinaryOperator>([
  BinaryOperator.Or,
  BinaryOperator.And,
  BinaryOperator.Xor,
]);

interface LaneUpdate {
  target: string;
  source: string;
  op: BinaryOperator;
  lane: number;
}

export class SimdLaneFold {
  fold(stmts: AstNode[]): void {
    for (const stmt of stmts) {
      for (const child of this.childLists(stmt)) this.fold(child);
    }

    let i = 0;
    while (i < stmts.length) {
      const first = this.parseLaneUpdate(stmts[i]);
      if (!first) {
        i++;
        continue;
      }
      const lanes = new Set<number>();
      let j = i;
      while (j < stmts.length) {
        const p = this.parseLaneUpdate(stmts[j]);
        if (
          !p || p.target !== first.target || p.source !== first.source ||
          p.op !== first.op || lanes.has(p.lane)
        ) {
          break;
        }
        lanes.add(p.lane);
        j++;
        if (lanes.size === 8) break;
      }
      if (lanes.size === 8) {
        const range: [number, number] = [
          stmts[i].addrRange[0],
          stmts[j - 1].addrRange[1],
        ];
        const folded = new AssignmentNode(
          range,
          new VarRefExpr(range, first.target),
          new BinaryExpr(
            range,
            first.op,
            new VarRefExpr(range, first.target),
            new VarRefExpr(range, first.source),
          ),
        );
        stmts.splice(i, j - i, folded);
        i++;
      } else {
        i = j > i ? j : i + 1;
      }
    }
  }

  private parseLaneUpdate(node: AstNode): LaneUpdate | null {
    if (node.kind !== AstKind.Assignment) return null;
    const assign = node as AssignmentNode;
    const target = this.varName(assign.target);
    if (!target) return null;
    const orParts = this.binaryOperands(assign.value, BinaryOperator.Or);
    if (!orParts) return null;

    for (
      const [maskPart, contribPart] of [
        [orParts[0], orParts[1]],
        [orParts[1], orParts[0]],
      ] as const
    ) {
      const masked = this.andWithAnyConst(maskPart);
      if (!masked || this.varName(masked.other) !== target) continue;
      const contrib = this.parseContribution(contribPart, target);
      if (!contrib) continue;
      const expectedMask = U64 ^ (0xffn << BigInt(8 * contrib.lane));
      if ((masked.constValue & U64) !== expectedMask) continue;
      return {
        target,
        source: contrib.source,
        op: contrib.op,
        lane: contrib.lane,
      };
    }
    return null;
  }

  private parseContribution(
    node: AstNode,
    target: string,
  ): { source: string; op: BinaryOperator; lane: number } | null {
    let lane = 0;
    let inner = node;
    const shl = this.binaryOperands(node, BinaryOperator.Shl);
    if (shl) {
      const amount = this.constU64(shl[1]);
      if (
        amount === null || amount % 8n !== 0n || amount < 8n || amount > 56n
      ) {
        return null;
      }
      lane = Number(amount / 8n);
      inner = shl[0];
    }

    const comb = this.andWithConst(inner, 0xffn);
    if (!comb || comb.kind !== AstKind.Binary) return null;
    const op = (comb as BinaryExpr).op;
    if (!BITWISE.has(op)) return null;

    const left = this.laneByte((comb as BinaryExpr).left, lane);
    const right = this.laneByte((comb as BinaryExpr).right, lane);
    if (left === null || right === null) return null;

    let source: string | null = null;
    if (left === target) source = right;
    else if (right === target) source = left;
    else return null;
    return { source, op, lane };
  }

  /** `(X >> 8*lane) & 0xff` (or `X & 0xff` for lane 0) → the name of X. */
  private laneByte(node: AstNode, lane: number): string | null {
    const masked = this.andWithConst(node, 0xffn);
    if (!masked) return null;
    if (lane === 0) return this.varName(masked);
    const shr = this.binaryOperands(masked, BinaryOperator.Shr);
    if (!shr) return null;
    const amount = this.constU64(shr[1]);
    if (amount === null || amount !== BigInt(8 * lane)) return null;
    return this.varName(shr[0]);
  }

  private binaryOperands(
    node: AstNode | undefined,
    op: BinaryOperator,
  ): [AstNode, AstNode] | null {
    if (
      node && node.kind === AstKind.Binary && (node as BinaryExpr).op === op
    ) {
      const b = node as BinaryExpr;
      return [b.left, b.right];
    }
    return null;
  }

  /** An `X & C` node with C === want → the other operand, else null. */
  private andWithConst(node: AstNode, want: bigint): AstNode | null {
    const p = this.binaryOperands(node, BinaryOperator.And);
    if (!p) return null;
    if (this.constU64(p[0]) === want) return p[1];
    if (this.constU64(p[1]) === want) return p[0];
    return null;
  }

  private andWithAnyConst(
    node: AstNode,
  ): { other: AstNode; constValue: bigint } | null {
    const p = this.binaryOperands(node, BinaryOperator.And);
    if (!p) return null;
    const c0 = this.constU64(p[0]);
    if (c0 !== null) return { other: p[1], constValue: c0 };
    const c1 = this.constU64(p[1]);
    if (c1 !== null) return { other: p[0], constValue: c1 };
    return null;
  }

  private constU64(node: AstNode | undefined): bigint | null {
    if (!node || node.kind !== AstKind.Const) return null;
    const v = (node as ConstExpr).value as unknown;
    try {
      if (typeof v === "bigint") return v & U64;
      if (typeof v === "number") {
        return Number.isSafeInteger(v) ? BigInt(v) & U64 : null;
      }
      if (typeof v === "string" && /^-?(0x)?[0-9a-fA-F]+$/.test(v)) {
        return BigInt(v) & U64;
      }
    } catch {
      return null;
    }
    return null;
  }

  private varName(node: AstNode | undefined): string | null {
    return node && node.kind === AstKind.VarRef
      ? (node as VarRefExpr).name
      : null;
  }

  private childLists(node: AstNode): AstNode[][] {
    switch (node.kind) {
      case AstKind.Block:
        return [(node as BlockNode).statements];
      case AstKind.If: {
        const n = node as IfNode;
        return n.elseBlock
          ? [n.thenBlock.statements, n.elseBlock.statements]
          : [n.thenBlock.statements];
      }
      case AstKind.Loop:
        return [(node as LoopNode).body.statements];
      case AstKind.Switch:
        return (node as SwitchNode).cases.map((c) => c.body.statements);
      case AstKind.SwitchCase:
        return [(node as SwitchCase).body.statements];
      default:
        return [];
    }
  }
}
