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
function parseNum(s: string) {
  return s.startsWith("0x") ? parseInt(s, 16) : parseInt(s, 10);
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
        // Condition on stack, parse block until '}'
        const cond = stack.pop()!;
        const [body, newI] = this.parseBlock(ops, i + 1);
        i = newI;
        // Convert to ternary/if-else form
        // This is a limitation: ESIL can express more, but for decompiler
        // we prefer 'if' as an AST node, here as: if (cond) { body }
        // You may wrap as IfNode or a ternary in your AST.
        stack.push(this.wrapIf(cond, body));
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
      if (ops[i] === "}") break;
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
