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
  UnaryOperator,
} from "../ir/IRTypes.js";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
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
        // Pop condition
        const cond = stack.pop();
        if (!cond) {
          throw new Error("ESIL parse error: missing condition for ?{");
        }

        // Find matching '}'
        let depth = 1;
        const blockTokens: string[] = [];
        i++;
        while (i < tokens.length && depth > 0) {
          if (tokens[i] === "?{") depth++;
          else if (tokens[i] === "}") depth--;
          if (depth > 0) blockTokens.push(tokens[i]);
          i++;
        }

        // Check for 'else' block (represented as '}{')
        let elseBlockTokens: string[] = [];
        if (i < tokens.length && tokens[i] === "}{") {
          // Skip the '}{' token
          i++;

          // Parse until closing '}'
          depth = 1;
          while (i < tokens.length && depth > 0) {
            if (tokens[i] === "?{") depth++;
            else if (tokens[i] === "}") depth--;
            if (depth > 0) elseBlockTokens.push(tokens[i]);
            i++;
          }
        }

        // Recursively parse block tokens to AST
        const thenStack: IRExpression[] = [];
        this.parseTokens(blockTokens, thenStack);
        const thenExpr = thenStack.length > 0
          ? thenStack[thenStack.length - 1]
          : undefined;

        // Parse else block if present
        let elseExpr: IRExpression | undefined;
        if (elseBlockTokens.length > 0) {
          const elseStack: IRExpression[] = [];
          this.parseTokens(elseBlockTokens, elseStack);
          elseExpr = elseStack.length > 0
            ? elseStack[elseStack.length - 1]
            : undefined;
        }

        // Create a conditional expression and push it to the stack
        if (thenExpr) {
          this.log.debug(
            `Conditional expression: if (${cond}) then ${thenExpr} else ${
              elseExpr || "undefined"
            }`,
          );
          if (elseExpr) {
            stack.push(new ConditionalExpression(cond, thenExpr, elseExpr));
          } else {
            // For now, if no else, just push thenExpr
            stack.push(thenExpr);
          }
        }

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
        stack.push(new AssignExpression(memref, val));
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
        let val: number | bigint;
        if (tk.startsWith("0x")) {
          const bigVal = BigInt(tk);
          // For 64-bit -1 (0xffffffffffffffff), return -1 as number
          if (bigVal === BigInt("0xffffffffffffffff")) {
            val = -1;
          } else if (bigVal > BigInt("0x7fffffffffffffff")) {
            // Interpret as signed 64-bit
            const signed = bigVal - BigInt("0x10000000000000000");
            val = signed >= BigInt(Number.MIN_SAFE_INTEGER)
              ? Number(signed)
              : signed;
          } else if (bigVal <= BigInt(Number.MAX_SAFE_INTEGER)) {
            val = Number(bigVal);
          } else {
            val = bigVal;
          }
        } else {
          val = parseInt(tk, 10);
        }
        stack.push(new ConstantExpression(new IRConstant(val, 64)));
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
      let base: IRRegister | undefined;
      let offset = 0;
      let index: IRRegister | undefined;
      let scale = 1;

      // Process left side
      if (addrExpr.left instanceof RegisterExpression) {
        base = addrExpr.left.register;
      } else if (addrExpr.left instanceof ConstantExpression) {
        offset = Number(addrExpr.left.constant.value) * (isSub ? -1 : 1);
      } else if (
        addrExpr.left instanceof BinaryOpExpression &&
        addrExpr.left.op === BinaryOperator.Mul
      ) {
        // Handle scaled index: [base + index*scale]
        if (addrExpr.left.left instanceof RegisterExpression) {
          index = addrExpr.left.left.register;
        }
        if (addrExpr.left.right instanceof ConstantExpression) {
          scale = Number(addrExpr.left.right.constant.value);
        }
      }

      // Process right side
      if (addrExpr.right instanceof RegisterExpression) {
        if (!base) base = addrExpr.right.register;
        else index = addrExpr.right.register;
      } else if (addrExpr.right instanceof ConstantExpression) {
        offset = Number(addrExpr.right.constant.value) * (isSub ? -1 : 1);
      } else if (
        addrExpr.right instanceof BinaryOpExpression &&
        addrExpr.right.op === BinaryOperator.Mul
      ) {
        // Handle scaled index: [base + index*scale]
        if (addrExpr.right.left instanceof RegisterExpression) {
          index = addrExpr.right.left.register;
        }
        if (addrExpr.right.right instanceof ConstantExpression) {
          scale = Number(addrExpr.right.right.constant.value);
        }
      }

      return new IRMemoryRef(base, offset, index, scale, size);
    }

    // Default case: create a memory reference with just the size
    this.log.warn(
      `Creating generic memory reference for complex expression: ${addrExpr}`,
    );
    return new IRMemoryRef(undefined, 0, undefined, 1, size);
  }
}
