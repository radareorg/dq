// src/r2/esil.ts
// -----------------------------------------------------------------------------
// ESIL Parser (lifter) - Transforms radare2 ESIL strings into IRExpression trees
// Semantics verified against radare2 libr/esil/esil_ops.c: for every binary op
// the FIRST pop is `dst` and the SECOND pop is `src`, and the result is
// `dst OP src` (e.g. "src,dst,-" computes dst - src). Flag ops ($z/$s/$c/$b/
// $o/$p) reference the internal cur/old state of the last flag-setting
// operation; $s/$c/$b/$o additionally pop a bit-index constant.
// -----------------------------------------------------------------------------

import {
  BinaryOperator,
  ESIL_TO_BINARY,
  ESIL_TO_UNARY,
  UnaryOperator,
} from "../ir/IRTypes.ts";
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
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";

// Helper predicates
function isHex(token: string): boolean {
  return /^0x[0-9a-f]+$/i.test(token);
}
function isDec(token: string): boolean {
  return /^-?[0-9]+$/.test(token);
}
// Floating-point conversion tokens that look like identifiers but are ops.
const FP_CONV_TOKENS = new Set([
  "I2D",
  "D2I",
  "I2F",
  "F2I",
  "D2F",
  "F2D",
  "D2D",
]);

function isReg(token: string): boolean {
  // simple register/variable matcher: letters, digits, underscore, not an ESIL op
  return (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(token) &&
    !(token in ESIL_TO_BINARY) &&
    !(token in ESIL_TO_UNARY) &&
    !FP_CONV_TOKENS.has(token)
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

// Common condition-flag register names (used when no register profile is
// available to tell 1-bit flag registers apart from data registers).
const FLAG_REG_NAMES = new Set([
  "zf",
  "cf",
  "sf",
  "of",
  "pf",
  "af",
  "nf",
  "vf",
  "df",
  "tf",
]);

interface ConditionalBlocks {
  thenTokens: string[];
  elseTokens: string[];
  next: number;
}

export class EsilParser {
  private log = new Logger("EsilParser");
  /** Tokens of the last parse() that could not be lifted to IR. */
  unliftedTokens: string[] = [];
  /** True when the last parse() wrote condition-flag registers. */
  wroteFlags = false;
  /** Expression whose result set r2's cur/old flag state (==, =, op-assigns). */
  private lastResult?: IRExpression;
  /** Set by BREAK to stop evaluating the rest of the ESIL string. */
  private stopped = false;
  /** ESIL-internal temporaries (tmp) captured during the current parse. */
  private esilTemps = new Map<string, IRExpression>();
  /** Address of the instruction being lifted; used for the $$ token. */
  private insnAddr?: number;

  constructor(
    private registerSizes?: Map<string, number>,
    private pcName = "pc",
  ) {}

  /**
   * Parse a comma-separated ESIL string into an IRExpression tree.
   * Returns the primary effect: the last assignment to a non-flag location,
   * falling back to the top of the stack. Undefined if empty.
   */
  parse(esil: string, addr?: number): IRExpression | undefined {
    const all = this.parseAll(esil, addr);
    return all.length > 0 ? all[all.length - 1] : undefined;
  }

  /**
   * Parse a comma-separated ESIL string and return ALL top-level effect
   * expressions in program order: every assignment/store to a non-flag
   * location. Multi-assignment instructions (e.g. arm64 ldp/stp) produce
   * more than one entry. Falls back to the top of the stack when the
   * string produced no non-flag assignment. Empty array if empty.
   */
  parseAll(esil: string, addr?: number): IRExpression[] {
    this.wroteFlags = false;
    if (!esil) return [];
    this.unliftedTokens = [];
    this.lastResult = undefined;
    this.stopped = false;
    this.esilTemps.clear();
    this.insnAddr = addr;
    const tokens = this.tokenize(esil);
    const stack: IRExpression[] = [];
    this.parseTokens(tokens, stack);
    this.wroteFlags = stack.some(
      (e) => e instanceof AssignExpression && this.isFlagDst(e.dst),
    );
    const effects = stack.filter(
      (e) => e instanceof AssignExpression && !this.isFlagDst(e.dst),
    );
    if (effects.length > 0) return effects;
    const top = this.pickResult(stack);
    return top ? [top] : [];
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

  private regWidth(name: string): number {
    return this.registerSizes?.get(name) ?? 64;
  }

  private makeReg(name: string): RegisterExpression {
    return new RegisterExpression(new IRRegister(name, this.regWidth(name)));
  }

  private isFlagDst(dst: IRExpression | undefined): boolean {
    if (!(dst instanceof RegisterExpression)) return false;
    const name = dst.register.name;
    if (this.registerSizes) return this.registerSizes.get(name) === 1;
    return FLAG_REG_NAMES.has(name);
  }

  /** Prefer the last assignment to a non-flag destination over flag updates. */
  private pickResult(stack: IRExpression[]): IRExpression | undefined {
    for (let i = stack.length - 1; i >= 0; i--) {
      const e = stack[i];
      if (e instanceof AssignExpression && !this.isFlagDst(e.dst)) {
        return e;
      }
    }
    return stack.pop();
  }

  /** Process tokens in postfix manner, mutating stack. */
  private parseTokens(tokens: string[], stack: IRExpression[]): void {
    let i = 0;
    while (i < tokens.length && !this.stopped) {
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

      // Memory store: "=[n]" -- pops address first, then value
      const mstore = tk.match(/^=\[(\d+)\]$/);
      if (mstore) {
        const size = parseInt(mstore[1], 10);
        const addr = stack.pop();
        const val = stack.pop();
        if (!addr || !val) {
          throw new Error(
            "ESIL parse error: missing operands for memory store",
          );
        }

        // Create a proper memory reference using the address expression
        const memref = this.createMemoryReference(addr, size);
        stack.push(new AssignExpression(new MemoryExpression(memref), val));
        i++;
        continue;
      }

      // Memory read/modify/write: `value,address,+=[n]` and friends.
      const memoryBinAssign = tk.match(
        /^(\+|-|\*|\/|%|&|\||\^|<<|>>)=\[(\d+)\]$/,
      );
      if (memoryBinAssign) {
        const op = ESIL_TO_BINARY[memoryBinAssign[1]];
        const size = parseInt(memoryBinAssign[2], 10);
        const addr = stack.pop();
        const val = stack.pop();
        if (!op || !addr || !val) {
          throw new Error(
            `ESIL parse error: ${tk} requires value and address`,
          );
        }
        const dst = new MemoryExpression(
          this.createMemoryReference(addr, size),
        );
        const result = new BinaryOpExpression(op, dst, val);
        this.lastResult = result;
        stack.push(new AssignExpression(dst, result));
        i++;
        continue;
      }

      // In-place memory increment/decrement: `address,++=[n]`.
      const memoryIncAssign = tk.match(/^(\+\+|--)=\[(\d+)\]$/);
      if (memoryIncAssign) {
        const size = parseInt(memoryIncAssign[2], 10);
        const addr = stack.pop();
        if (!addr) {
          throw new Error(`ESIL parse error: ${tk} requires an address`);
        }
        const dst = new MemoryExpression(
          this.createMemoryReference(addr, size),
        );
        const result = new BinaryOpExpression(
          memoryIncAssign[1] === "++" ? BinaryOperator.Add : BinaryOperator.Sub,
          dst,
          new ConstantExpression(new IRConstant(1, 64)),
        );
        this.lastResult = result;
        stack.push(new AssignExpression(dst, result));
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

      // "==" (esil_cmp): pops dst then src, pushes NOTHING; only records
      // old = dst, cur = dst - src for the flag ops that follow.
      if (tk === "==") {
        const dst = stack.pop();
        const src = stack.pop();
        if (!dst || !src) {
          throw new Error("ESIL parse error: == requires 2 operands");
        }
        this.lastResult = new BinaryOpExpression(BinaryOperator.Sub, dst, src);
        i++;
        continue;
      }

      // Assignment ops: "=" sets cur/old (flags), ":=" is the weak variant
      // that does not touch flag state. First pop is dst, second is src.
      if (tk === "=" || tk === ":=") {
        if (stack.length < 2) {
          throw new Error("ESIL parse error: = requires 2 operands");
        }
        const a = stack.pop() as IRExpression | undefined;
        const b = stack.pop() as IRExpression | undefined;
        if (!a || !b) {
          throw new Error("ESIL parse error: = requires 2 operands");
        }
        // r2 pops dst first; keep a register-preference fallback for
        // robustness when the first pop is not a register expression.
        let dst = a;
        let val = b;
        if (
          !(a instanceof RegisterExpression) && b instanceof RegisterExpression
        ) {
          dst = b;
          val = a;
        }
        if (tk === "=") {
          this.lastResult = val;
        }
        // ESIL-internal temporaries (arm64 loads: "…,DUP,tmp,=,[8],x9,="
        // and the post-index writeback "tmp,8,+,x8,="): record the value
        // so later reads substitute the real expression instead of
        // leaking a fake `tmp` register into output.
        if (
          dst instanceof RegisterExpression &&
          dst.register.name.startsWith("tmp")
        ) {
          this.esilTemps.set(dst.register.name, val);
          i++;
          continue;
        }
        stack.push(
          new AssignExpression(dst as any, /* IROperand */ val as any),
        );
        i++;
        continue;
      }

      // "!=" (esil_negeq): logical-negate a register in place; pops one.
      if (tk === "!=") {
        const dst = stack.pop();
        if (!dst) {
          throw new Error("ESIL parse error: != requires 1 operand");
        }
        stack.push(
          new AssignExpression(
            dst as any,
            new UnaryOpExpression(UnaryOperator.LogicalNot, dst) as any,
          ),
        );
        i++;
        continue;
      }

      // Binary assignment (e.g. "+=", "-="): first pop is dst, second is src
      const binAssignMap: Record<string, BinaryOperator> = {
        "+=": BinaryOperator.Add,
        "-=": BinaryOperator.Sub,
        "*=": BinaryOperator.Mul,
        "/=": BinaryOperator.Div,
        "%=": BinaryOperator.Mod,
        "&=": BinaryOperator.And,
        "|=": BinaryOperator.Or,
        "^=": BinaryOperator.Xor,
        "<<=": BinaryOperator.Shl,
        ">>=": BinaryOperator.Shr,
      };
      if (tk in binAssignMap) {
        const op = binAssignMap[tk];
        const dst = stack.pop();
        const val = stack.pop();
        if (!dst || !val) {
          throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
        }
        const binExpr = new BinaryOpExpression(op, dst as IRExpression, val);
        this.lastResult = binExpr;
        stack.push(new AssignExpression(dst as any, binExpr));
        i++;
        continue;
      }

      // "~" SIGNEXT (esil_signext): "width,value,~" pops value first, then
      // the bit width, and pushes value sign-extended from that width.
      if (tk === "~") {
        const val = stack.pop();
        const width = stack.pop();
        if (!val || !width) {
          throw new Error("ESIL parse error: ~ requires 2 operands");
        }
        stack.push(
          new BinaryOpExpression(BinaryOperator.SignExt, val, width),
        );
        i++;
        continue;
      }

      // "~=" SIGNEXT-assign (esil_signexteq): "width,reg,~=" sign-extends
      // reg in place from the given bit width.
      if (tk === "~=") {
        const dst = stack.pop();
        const width = stack.pop();
        if (!dst || !width) {
          throw new Error("ESIL parse error: ~= requires 2 operands");
        }
        stack.push(
          new AssignExpression(
            dst as any,
            new BinaryOpExpression(BinaryOperator.SignExt, dst, width) as any,
          ),
        );
        i++;
        continue;
      }

      // GOTO: jumps to the Nth word of the ESIL string; we cannot model
      // intra-ESIL control flow, so consume the target and mark unlifted.
      if (tk === "GOTO") {
        const target = stack.pop();
        if (!target) {
          throw new Error("ESIL parse error: missing target for GOTO");
        }
        this.log.warn(`Unlifted ESIL GOTO to word ${target}`);
        this.unliftedTokens.push(tk);
        i++;
        continue;
      }

      // BREAK: stop evaluating the rest of the ESIL string (esil_break)
      if (tk === "BREAK") {
        this.stopped = true;
        i++;
        continue;
      }

      // Flag ops referencing cur/old of the last flag-setting operation.
      // $z and $p pop nothing; $s, $c, $b, $o pop a bit-index constant.
      // Suffixed forms ($c7, $b63) carry the bit index in the token itself.
      if (/^\$([zpscbo]|[cb]\d+)$/.test(tk)) {
        stack.push(this.liftFlagOp(tk, stack));
        i++;
        continue;
      }

      // Numeric constant
      if (isHex(tk) || isDec(tk)) {
        stack.push(new ConstantExpression(new IRConstant(parseNumber(tk), 64)));
        i++;
        continue;
      }

      // $$: address of the current instruction
      if (tk === "$$") {
        if (this.insnAddr !== undefined) {
          stack.push(new ConstantExpression(new IRConstant(this.insnAddr, 64)));
        } else {
          stack.push(this.makeReg(this.pcName));
        }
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

      // SWAP: exchange the two topmost stack elements
      if (tk === "SWAP") {
        if (stack.length < 2) {
          throw new Error("ESIL parse error: SWAP requires 2 operands");
        }
        const a = stack[stack.length - 1];
        stack[stack.length - 1] = stack[stack.length - 2];
        stack[stack.length - 2] = a;
        i++;
        continue;
      }

      // NUM: evaluate top of stack to a number; identity at IR level
      if (tk === "NUM") {
        if (stack.length < 1) {
          throw new Error("ESIL parse error: NUM requires 1 operand");
        }
        i++;
        continue;
      }

      // CLEAR: empty the stack
      if (tk === "CLEAR") {
        stack.length = 0;
        i++;
        continue;
      }

      // POP: drop the top of the stack
      if (tk === "POP") {
        stack.pop();
        i++;
        continue;
      }

      // Register or variable
      if (isReg(tk)) {
        const temp = this.esilTemps.get(tk);
        stack.push(temp ?? this.makeReg(tk));
        i++;
        continue;
      }

      // Binary operator: first pop is dst (left), second is src (right);
      // the result is dst OP src, e.g. "src,dst,-" -> dst - src.
      if (tk in ESIL_TO_BINARY) {
        const left = stack.pop();
        const right = stack.pop();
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

      // Floating-point ops (arm64 scvtf/fcvt/fadd/fmul, x86 sse). r2
      // spells conversions with a size operand for the wide ones.
      if (this.liftFloatOp(tk, stack)) {
        i++;
        continue;
      }

      // Unrecognized token: record it so callers can mark the instruction
      // as (partially) unlifted, then skip.
      this.log.warn(`Skipping unrecognized ESIL token: ${tk}`);
      this.unliftedTokens.push(tk);
      i++;
    }
  }

  /**
   * Lift a floating-point ESIL op. Binary FP arithmetic (F+, F-, F*, F/)
   * maps to the arithmetic operators; comparisons (F==, F<, F<=) to
   * comparison operators. Conversions (I2D/D2I/I2F/F2I and the
   * size-carrying D2F/F2D) pass the numeric value through — reflow does
   * not model FP width, so the cast is implicit in the C output. Returns
   * false for tokens that are not FP ops.
   */
  private liftFloatOp(tk: string, stack: IRExpression[]): boolean {
    const fpBinary: Record<string, BinaryOperator> = {
      "F+": BinaryOperator.Add,
      "F-": BinaryOperator.Sub,
      "F*": BinaryOperator.Mul,
      "F/": BinaryOperator.Div,
      "F==": BinaryOperator.Eq,
      "F!=": BinaryOperator.Ne,
      "F<": BinaryOperator.Lt,
      "F<=": BinaryOperator.Le,
      "F>": BinaryOperator.Gt,
      "F>=": BinaryOperator.Ge,
    };
    if (tk in fpBinary) {
      // Same order as integer binary ops: first pop is the left operand
      // (dst), second is the right (src). r2 float ops compute dst OP src.
      const left = stack.pop();
      const right = stack.pop();
      if (!left || !right) return false;
      stack.push(new BinaryOpExpression(fpBinary[tk], left, right));
      return true;
    }
    // Size-carrying conversions pop (value, size); pass the value.
    if (tk === "D2F" || tk === "F2D") {
      const value = stack.pop();
      stack.pop(); // size operand
      if (!value) return false;
      stack.push(value);
      return true;
    }
    // Single-operand conversions pass the value through.
    if (["I2D", "D2I", "I2F", "F2I", "F2I", "D2D"].includes(tk)) {
      const value = stack.pop();
      if (!value) return false;
      stack.push(value);
      return true;
    }
    return false;
  }

  /**
   * Synthesize an expression for a flag op from the last flag-setting
   * operation. $s/$c/$b/$o pop their bit-index constant from the stack;
   * suffixed forms ($c7/$b0) carry it in the token.
   */
  private liftFlagOp(tk: string, stack: IRExpression[]): IRExpression {
    const kind = tk[1];
    const zero = () => new ConstantExpression(new IRConstant(0, 1));
    // pop the bit-index operand for the bare $s/$c/$b/$o forms
    if (tk.length === 2 && kind !== "z" && kind !== "p") {
      if (stack.length > 0) {
        stack.pop();
      } else {
        this.log.warn(`ESIL flag ${tk}: missing bit-index operand`);
      }
    }
    const last = this.lastResult;
    switch (kind) {
      case "z": // zero flag: last result == 0
        if (
          last instanceof BinaryOpExpression && last.op === BinaryOperator.Sub
        ) {
          return new BinaryOpExpression(
            BinaryOperator.Eq,
            last.left,
            last.right,
          );
        }
        if (last) {
          return new BinaryOpExpression(BinaryOperator.Eq, last, zero());
        }
        return this.makeReg("zf");
      case "s": // sign flag: sign bit of last result
        if (last) {
          return new BinaryOpExpression(BinaryOperator.Lt, last, zero());
        }
        return this.makeReg("sf");
      case "b": // borrow: for a subtraction a - b this is (unsigned) a < b
        if (
          last instanceof BinaryOpExpression && last.op === BinaryOperator.Sub
        ) {
          return new BinaryOpExpression(
            BinaryOperator.Lt,
            last.left,
            last.right,
          );
        }
        return this.makeReg("borrow");
      case "c": // carry out of the last operation; keep symbolic
        return this.makeReg("carry");
      case "o": // signed overflow of the last operation; keep symbolic
        return this.makeReg("overflow");
      case "p": // parity of the low byte of the last result; keep symbolic
      default:
        return this.makeReg("parity");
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
      return new IRMemoryRef(
        addrExpr.register,
        0,
        undefined,
        1,
        size,
        undefined,
        "bytes",
      );
    }

    // Simple case: constant (e.g., [0x1000])
    if (addrExpr instanceof ConstantExpression) {
      return new IRMemoryRef(
        undefined,
        Number(addrExpr.constant.value),
        undefined,
        1,
        size,
        undefined,
        "bytes",
      );
    }

    // Complex case: binary operation (e.g., [rsp+8])
    if (
      addrExpr instanceof BinaryOpExpression &&
      (addrExpr.op === BinaryOperator.Add || addrExpr.op === BinaryOperator.Sub)
    ) {
      const t = this.memoryTerm(addrExpr, 1);
      const base = t.regs[0];
      const index = t.scaled?.index || t.regs[1];
      const scale = t.scaled?.scale || 1;

      return new IRMemoryRef(
        base,
        t.offset,
        index,
        scale,
        size,
        undefined,
        "bytes",
      );
    }

    // Default case: create a memory reference with just the size
    this.log.warn(
      `Creating generic memory reference for complex expression: ${addrExpr}`,
    );
    return new IRMemoryRef(
      undefined,
      0,
      undefined,
      1,
      size,
      undefined,
      "bytes",
    );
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

    // Recurse into nested additive trees so addresses like
    // ((0 + x0) + 4) keep both the base register and the offset.
    if (
      expr instanceof BinaryOpExpression &&
      (expr.op === BinaryOperator.Add || expr.op === BinaryOperator.Sub)
    ) {
      const rightSign: 1 | -1 = expr.op === BinaryOperator.Sub
        ? (sign === 1 ? -1 : 1)
        : sign;
      const left = this.memoryTerm(expr.left, sign);
      const right = this.memoryTerm(expr.right, rightSign);
      return {
        regs: [...left.regs, ...right.regs],
        offset: left.offset + right.offset,
        scaled: left.scaled || right.scaled,
      };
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

    // Shifted index registers (e.g. arm64 "ldr w8, [x9, w8, uxtw 2]"
    // lifts to x9 + (w8 << 2)): treat as a scaled index.
    if (expr instanceof BinaryOpExpression && expr.op === BinaryOperator.Shl) {
      const index = expr.left instanceof RegisterExpression
        ? expr.left.register
        : undefined;
      const shift = expr.right instanceof ConstantExpression
        ? Number(expr.right.constant.value)
        : undefined;
      if (index && shift !== undefined && shift >= 0 && shift < 32) {
        return { regs: [], offset: 0, scaled: { index, scale: 1 << shift } };
      }
    }

    return { regs: [], offset: 0 };
  }
}
