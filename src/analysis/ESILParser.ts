import {
  BinaryOperator,
  ESIL_TO_BINARY,
  ESIL_TO_UNARY,
  UnaryOperator,
} from "../ir/IRTypes.js";
import {
  AddrRange,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAst.js";

// Helper to check if a string is a number or register
function isHex(t: string) {
  return /^0x[0-9a-f]+$/i.test(t);
}
function isDec(t: string) {
  return /^-?[0-9]+$/.test(t);
}
function isReg(t: string) {
  return /^[a-z_][a-z0-9_]*$/i.test(t) && !ESIL_TO_BINARY[t] &&
    !ESIL_TO_UNARY[t];
}
function parseNum(s: string): number | bigint {
  if (s.startsWith("0x")) {
    // For hex values that might exceed safe integer range, use BigInt
    const val = BigInt(s);
    // If it fits in safe integer range, return as number
    if (
      val <= BigInt(Number.MAX_SAFE_INTEGER) &&
      val >= BigInt(Number.MIN_SAFE_INTEGER)
    ) {
      return Number(val);
    }
    // For 64-bit -1 (0xffffffffffffffff), return -1 as number
    if (val === BigInt("0xffffffffffffffff")) {
      return -1;
    }
    // For values that look like sign-extended negatives (high bit set), convert to signed
    if (val > BigInt("0x7fffffffffffffff")) {
      // Interpret as signed 64-bit
      const signed = val - BigInt("0x10000000000000000");
      if (signed >= BigInt(Number.MIN_SAFE_INTEGER)) {
        return Number(signed);
      }
    }
    return val;
  }
  return parseInt(s, 10);
}

type ESILContext = {
  flags?: Record<string, ExprNode>;
  address?: number;
};

export class ESILParser {
  context: ESILContext;

  constructor(context: ESILContext = {}) {
    this.context = context;
  }

  /**
   * Main entrypoint.
   * @param esil - ESIL string from radare2 (e.g. "eax,1,+,ebx,=")
   * @returns AST root node(s) or undefined if empty.
   */
  parse(
    esil: string,
    addrRange: AddrRange = [0, 0],
  ): ExprNode | AssignmentNode | undefined {
    if (!esil) return undefined;
    const stack: ExprNode[] = [];
    const ops = esil.split(",").map((s) => s.trim()).filter(Boolean);

    let i = 0;
    while (i < ops.length) {
      const t = ops[i];

      // Block/conditional: ?{ ... }
      if (t === "?{") {
        const cond = stack.pop()!;
        const [trueExpr, i1] = this.parseBlock(ops, i + 1);
        if (i1 < ops.length && ops[i1] === "}{") {
          const [falseExpr, i2] = this.parseBlock(ops, i1 + 1);
          stack.push(new ConditionalExpr([0, 0], cond, trueExpr, falseExpr));
          i = i2;
        } else {
          stack.push(this.wrapIf(cond, trueExpr));
          i = i1;
        }
        continue;
      }
      if (t === "}") break;

      // Numeric constant
      if (isHex(t) || isDec(t)) {
        stack.push(
          new ConstExpr(addrRange, {
            value: parseNum(t),
            size: 64,
            toString() {
              return t;
            },
          } as any),
        );
        i++;
        continue;
      }
      // Register
      if (isReg(t)) {
        stack.push(
          new VarRefExpr(addrRange, {
            name: t,
            size: 64, // improved if reg profile passed
            toString() {
              return t;
            },
          } as any),
        );
        i++;
        continue;
      }
      // Binary op
      if (t in ESIL_TO_BINARY) {
        const right = stack.pop()!;
        const left = stack.pop()!;
        stack.push(new BinaryExpr(addrRange, ESIL_TO_BINARY[t], left, right));
        i++;
        continue;
      }
      // Unary op
      if (t in ESIL_TO_UNARY) {
        const opnd = stack.pop()!;
        stack.push(new UnaryExpr(addrRange, ESIL_TO_UNARY[t], opnd));
        i++;
        continue;
      }
      // Assignment "="
      if (t === "=") {
        const val = stack.pop()!;
        const dst = stack.pop()!;
        stack.push(new AssignmentNode(addrRange, dst, val));
        i++;
        continue;
      }
      // Memory load: [N]
      if (/^\[\d+\]$/.test(t)) {
        // e.g. "[4]": pop address, read N bytes
        const addrExpr = stack.pop()!;
        const sz = parseInt(t.slice(1, -1), 10);
        stack.push(new MemExpr(addrRange, addrExpr));
        i++;
        continue;
      }
      // Memory store: "=[N]"
      if (/^=\[\d+\]$/.test(t)) {
        // pop value, pop address; store value at [address]
        const valExpr = stack.pop()!;
        const addrExpr = stack.pop()!;
        // Model as assignment to memory reference
        stack.push(
          new AssignmentNode(
            addrRange,
            new MemExpr(addrRange, addrExpr),
            valExpr,
          ),
        );
        i++;
        continue;
      }
      // Special: flag computation ($z, $s, $o, etc)
      if (/^\$[a-z]$/.test(t)) {
        // $z, $s, $o, $c, $p, etc. Model as a function or unary op.
        const arg = stack.pop()!;
        stack.push(this.handleFlag(t, arg, addrRange));
        i++;
        continue;
      }
      // Conditional block end (not always needed here)
      if (t === ":}") {
        /* else marker; not handled yet */ i++;
        continue;
      }
      // Unhandled: GOTO, BREAK, or arch-specific
      if (t === "GOTO" || t === "BREAK") {
        // You may return a special node, or ignore for decompilation.
        i++;
        continue;
      }

      // Fallback: treat as unknown identifier (could be arch-specific)
      stack.push(new RegisterExpr(addrRange, { name: t, size: 64 } as any));
      i++;
    }

    // If only one element, return; if multiple, wrap as block
    if (stack.length === 1) return stack[0];
    // Wrap as block (not implemented in basic AST, can be a custom node)
    // Or return all assignments in a list
    return undefined;
  }

  /**
   * Parse an ESIL code block (used for ?{ ... }), starting at ops[start]
   * Returns the block node and the new index after end.
   */
  private parseBlock(ops: string[], start: number): [ExprNode, number] {
    const block: ExprNode[] = [];
    let i = start;
    while (i < ops.length) {
      if (ops[i] === "}" || ops[i] === "}{") break;
      const stmt = this.parse(ops.slice(i).join(","), [0, 0]);
      if (stmt) block.push(stmt);
      i++; // naive: move one by one (could be smarter if nested)
    }
    // Return a BlockNode or custom if defined
    return [block.length === 1 ? block[0] : block[0], i];
  }

  /**
   * Wrap an ESIL ?{ block as an 'if' AST node.
   */
  private wrapIf(cond: ExprNode, body: ExprNode): ExprNode {
    // You might define a custom IfNode in your AST and use it here.
    // For this skeleton, we use a ternary or annotate.
    return new UnaryExpr([0, 0], UnaryOperator.LogicalNot, cond); // placeholder
  }

  /**
   * Handle ESIL flag operations ($z, $s, etc.)
   */
  private handleFlag(
    flag: string,
    arg: ExprNode,
    addrRange: AddrRange,
  ): ExprNode {
    // $z: zero flag (arg == 0), $s: sign flag, $o: overflow, $c: carry, $p: parity
    switch (flag) {
      case "$z":
        return new BinaryExpr(
          addrRange,
          BinaryOperator.Eq,
          arg,
          new ConstExpr(addrRange, { value: 0, size: 64 } as any),
        );
      case "$s": // sign: MSB set
        return new BinaryExpr(
          addrRange,
          BinaryOperator.Lt,
          arg,
          new ConstExpr(addrRange, { value: 0, size: 64 } as any),
        );
      // You can extend for $o, $c, $p with custom logic as needed.
      default:
        return new UnaryExpr(addrRange, UnaryOperator.LogicalNot, arg);
    }
  }
}
