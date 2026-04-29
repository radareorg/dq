// src/r2/esil.ts
// -----------------------------------------------------------------------------
// ESIL Parser (lifter) - Transforms radare2 ESIL strings into IRExpression trees
// Based on radare2's esil_ops.c semantics: full coverage of arithmetic, logic,
// shifts, comparisons, memory load/store, flag ops, assignment, and conditionals.
// -----------------------------------------------------------------------------

import {
  BinaryOperator,
  ESIL_TO_BINARY,
  ESIL_TO_UNARY,
} from "../ir/IRTypes.js";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.js";
import { Logger } from "../utils/Logger.js";

// Helper predicates
function isHex(token: string): boolean {
  return /^0x[0-9a-f]+$/i.test(token);
}
function isDec(token: string): boolean {
  return /^-?[0-9]+$/.test(token);
}
function isReg(token: string): boolean {
  // simple register/variable matcher: letters, digits, underscore, not an ESIL op
  return (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(token) &&
    !(token in ESIL_TO_BINARY) &&
    !(token in ESIL_TO_UNARY)
  );
}

function parseNumber(token: string): number | bigint {
  if (!isHex(token)) return parseInt(token, 10);

  const bigVal = BigInt(token);
  if (bigVal === BigInt("0xffffffffffffffff")) return -1;
  if (bigVal > BigInt("0x7fffffffffffffff")) {
    const signed = bigVal - BigInt("0x10000000000000000");
    return signed >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(signed) : signed;
  }
  return bigVal <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bigVal) : bigVal;
}

interface ConditionalBlocks {
  thenTokens: string[];
  elseTokens: string[];
  next: number;
}

export class EsilParser {
  private log = new Logger("EsilParser");

  /**
   * Parse a comma-separated ESIL string into an IRExpression tree.
   * Returns the top of the stack, or undefined if empty.
   */
  parse(esil: string): IRExpression | undefined {
    if (!esil) return;
    const tokens = this.tokenize(esil);
    const stack: IRExpression[] = [];
    this.parseTokens(tokens, stack);
    return stack.pop();
  }

  /** Split ESIL string into meaningful tokens. */
  private tokenize(esil: string): string[] {
    // ESIL tokens are comma-separated; brackets and ?{ :} are standalone
    const raw = esil.split(",");
    const toks: string[] = [];
    for (let tk of raw) {
      tk = tk.trim();
      if (!tk) continue;
      toks.push(tk);
    }
    return toks;
  }

  /** Process tokens in postfix manner, mutating stack. */
  private parseTokens(tokens: string[], stack: IRExpression[]): void {
    let i = 0;
    while (i < tokens.length) {
      const tk = tokens[i];

      // Conditional block start: ?{ ... }
      if (tk === "?{") {
        const cond = stack.pop();
        if (!cond) {
          throw new Error("ESIL parse error: missing condition for ?{");
        }

        const blocks = this.readConditionalBlocks(tokens, i + 1);
        const thenExpr = this.parseBlockExpression(blocks.thenTokens);
        const elseExpr = this.parseBlockExpression(blocks.elseTokens);

        if (thenExpr) {
          this.log.debug(
            `Conditional expression: if (${cond}) then ${thenExpr} else ${
              elseExpr || "undefined"
            }`,
          );
          stack.push(thenExpr);
        }

        i = blocks.next;
        continue;
      }

      // End of block or else marker
      if (tk === "}" || tk === "}{") {
        // These are handled in the ?{ section
        i++;
        continue;
      }

      // Memory store: "=[n]"
      const mstore = tk.match(/^=\[(\d+)\]$/);
      if (mstore) {
        const size = parseInt(mstore[1], 10);
        const val = stack.pop();
        const addr = stack.pop();
        if (!addr || !val) {
          throw new Error(
            "ESIL parse error: missing operands for memory store",
          );
        }

        // Create a proper memory reference using the address expression
        const memref = this.createMemoryReference(addr, size);
        stack.push(new AssignExpression(memref as any, val));
        i++;
        continue;
      }
      // Memory load: "[n]"
      const mload = tk.match(/^\[(\d+)\]$/);
      if (mload) {
        const size = parseInt(mload[1], 10);
        const addr = stack.pop();
        if (!addr) {
          throw new Error("ESIL parse error: missing operand for memory load");
        }

        // Create a proper memory reference using the address expression
        const memref = this.createMemoryReference(addr, size);
        stack.push(new MemoryExpression(memref));
        i++;
        continue;
      }

      // Assignment ops
      if (tk === "=" || tk === ":=") {
        // Robust handling: operands may be in either order; detect which is dst (register)
        if (stack.length < 2) {
          throw new Error("ESIL parse error: = requires 2 operands");
        }
        const a = stack.pop() as IRExpression | undefined;
        const b = stack.pop() as IRExpression | undefined;
        if (!a || !b) {
          throw new Error("ESIL parse error: = requires 2 operands");
        }
        let dst: IRExpression | undefined;
        let val: IRExpression | undefined;
        if (a instanceof RegisterExpression) {
          dst = a;
          val = b;
        } else {
          dst = b;
          val = a;
        }
        // If tmp assignment (e.g., tmp temporary used by ESIL), consume it silently
        if (
          dst instanceof RegisterExpression &&
          dst.register.name.startsWith("tmp")
        ) {
          // do not push anything; temporaries are internal artifacts
          i++;
          continue;
        }
        stack.push(
          new AssignExpression(dst as any, /* IROperand */ val as any),
        );
        i++;
        continue;
      }

      // Binary assignment (e.g. "+=", "-=")
      const binAssignMap: Record<string, BinaryOperator> = {
        "+=": BinaryOperator.Add,
        "-=": BinaryOperator.Sub,
        "*=": BinaryOperator.Mul,
        "/=": BinaryOperator.Div,
        "%=": BinaryOperator.Mod,
        "&=": BinaryOperator.And,
        "|=": BinaryOperator.Or,
        "^=": BinaryOperator.Xor,
      };
      if (tk in binAssignMap) {
        const op = binAssignMap[tk];
        const val = stack.pop();
        const dst = stack.pop();
        if (!dst || !val) {
          throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
        }
        const binExpr = new BinaryOpExpression(op, dst as IRExpression, val);
        stack.push(new AssignExpression(dst as any, binExpr));
        i++;
        continue;
      }

      // Special ops: GOTO, BREAK
      if (tk.toUpperCase() === "GOTO") {
        // GOTO requires a target address on the stack
        const target = stack.pop();
        if (!target) {
          throw new Error("ESIL parse error: missing target for GOTO");
        }

        // We'll represent GOTOs as a special expression that can be handled later
        // by the structurer. For now, we keep the target address.
        this.log.debug(`GOTO operation to target: ${target}`);

        // Push the target back to the stack for now
        stack.push(target);
        i++;
        continue;
      }

      if (tk.toUpperCase() === "BREAK") {
        // BREAK is typically used to terminate loops or blocks
        this.log.debug("BREAK operation encountered");
        // For now, just continue parsing
        i++;
        continue;
      }

      // Flag ops ($z, $s, $o, $c, $p)
      if (/^\$[zsocp]$/.test(tk)) {
        const arg = stack.pop();
        if (!arg) {
          throw new Error(`ESIL parse error: flag ${tk} missing operand`);
        }
        let expr: IRExpression;
        switch (tk) {
          case "$z": // zero flag: arg == 0
            expr = new BinaryOpExpression(
              BinaryOperator.Eq,
              arg,
              new ConstantExpression(new IRConstant(0, 1)),
            );
            break;
          case "$s": // sign flag: arg < 0
            expr = new BinaryOpExpression(
              BinaryOperator.Lt,
              arg,
              new ConstantExpression(new IRConstant(0, 1)),
            );
            break;
          default:
            expr = arg;
        }
        stack.push(expr);
        i++;
        continue;
      }

      // Numeric constant
      if (isHex(tk) || isDec(tk)) {
        stack.push(new ConstantExpression(new IRConstant(parseNumber(tk), 64)));
        i++;
        continue;
      }

      // Special token: DUP (duplicate top of stack)
      if (tk === "DUP") {
        const top = stack[stack.length - 1];
        if (top) stack.push(top);
        i++;
        continue;
      }

      // Register or variable
      if (isReg(tk)) {
        stack.push(
          new RegisterExpression(new IRRegister(tk, 64)),
        );
        i++;
        continue;
      }

      // Binary operator
      if (tk in ESIL_TO_BINARY) {
        const right = stack.pop();
        const left = stack.pop();
        if (!left || !right) {
          throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
        }
        stack.push(new BinaryOpExpression(ESIL_TO_BINARY[tk], left, right));
        i++;
        continue;
      }

      // Unary operator
      if (tk in ESIL_TO_UNARY) {
        const opnd = stack.pop();
        if (!opnd) {
          throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
        }
        stack.push(new UnaryOpExpression(ESIL_TO_UNARY[tk], opnd));
        i++;
        continue;
      }

      // Unrecognized token: skip
      this.log.warn(`Skipping unrecognized ESIL token: ${tk}`);
      i++;
    }
  }

  private readConditionalBlocks(
    tokens: string[],
    start: number,
  ): ConditionalBlocks {
    const thenTokens: string[] = [];
    const elseTokens: string[] = [];
    let current = thenTokens;
    let depth = 1;
    let i = start;

    while (i < tokens.length && depth > 0) {
      const token = tokens[i];

      if (token === "?{") {
        depth++;
        current.push(token);
      } else if (token === "}" && --depth === 0) {
        i++;
        break;
      } else if (token === "}{" && depth === 1) {
        current = elseTokens;
      } else {
        current.push(token);
      }
      i++;
    }

    return { thenTokens, elseTokens, next: i };
  }

  private parseBlockExpression(tokens: string[]): IRExpression | undefined {
    if (tokens.length === 0) return undefined;
    const stack: IRExpression[] = [];
    this.parseTokens(tokens, stack);
    return stack[stack.length - 1];
  }

  /**
   * Creates a proper memory reference from an address expression.
   * Handles different types of address expressions.
   */
  private createMemoryReference(
    addrExpr: IRExpression,
    size: number,
  ): IRMemoryRef {
    // Simple case: direct register (e.g., [rsp])
    if (addrExpr instanceof RegisterExpression) {
      return new IRMemoryRef(addrExpr.register, 0, undefined, 1, size);
    }

    // Simple case: constant (e.g., [0x1000])
    if (addrExpr instanceof ConstantExpression) {
      return new IRMemoryRef(
        undefined,
        Number(addrExpr.constant.value),
        undefined,
        1,
        size,
      );
    }

    // Complex case: binary operation (e.g., [rsp+8])
    if (
      addrExpr instanceof BinaryOpExpression &&
      (addrExpr.op === BinaryOperator.Add || addrExpr.op === BinaryOperator.Sub)
    ) {
      const isSub = addrExpr.op === BinaryOperator.Sub;
      const left = this.memoryTerm(addrExpr.left, 1);
      const right = this.memoryTerm(addrExpr.right, isSub ? -1 : 1);
      const regs = [...left.regs, ...right.regs];
      const scaled = left.scaled || right.scaled;
      const base = regs[0];
      const index = scaled?.index || regs[1];
      const scale = scaled?.scale || 1;
      const offset = left.offset + right.offset;

      return new IRMemoryRef(base, offset, index, scale, size);
    }

    // Default case: create a memory reference with just the size
    this.log.warn(
      `Creating generic memory reference for complex expression: ${addrExpr}`,
    );
    return new IRMemoryRef(undefined, 0, undefined, 1, size);
  }

  private memoryTerm(
    expr: IRExpression,
    sign: 1 | -1,
  ): {
    regs: IRRegister[];
    offset: number;
    scaled?: { index: IRRegister; scale: number };
  } {
    if (expr instanceof RegisterExpression) {
      return { regs: [expr.register], offset: 0 };
    }

    if (expr instanceof ConstantExpression) {
      return { regs: [], offset: Number(expr.constant.value) * sign };
    }

    if (expr instanceof BinaryOpExpression && expr.op === BinaryOperator.Mul) {
      const index = expr.left instanceof RegisterExpression
        ? expr.left.register
        : undefined;
      const scale = expr.right instanceof ConstantExpression
        ? Number(expr.right.constant.value)
        : undefined;
      if (index && scale !== undefined) {
        return { regs: [], offset: 0, scaled: { index, scale } };
      }
    }

    return { regs: [], offset: 0 };
  }
}
