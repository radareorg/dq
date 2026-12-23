// src/r2/esil.ts
// -----------------------------------------------------------------------------
// ESIL Parser (lifter) - Transforms radare2 ESIL strings into IRExpression trees
// Semantics verified against radare2 libr/esil/esil_ops.c: for every binary op
// the FIRST pop is `dst` and the SECOND pop is `src`, and the result is
// `dst OP src` (e.g. "src,dst,-" computes dst - src). Flag ops ($z/$s/$c/$b/
// $o/$p) reference the internal cur/old state of the last flag-setting
// operation; $s/$c/$b/$o additionally pop a bit-index constant.
// -----------------------------------------------------------------------------

import { exactInteger } from "../ir/ConstantFolding.ts";
import {
  BinaryOperator,
  ESIL_TO_BINARY,
  ESIL_TO_UNARY,
  UnaryOperator,
} from "../ir/IRTypes.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRExpression,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  someIRExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";
import {
  type IntegerSemantics,
  integerSemantics,
} from "../ir/IntegerSemantics.ts";
import { foldIntegerBinary } from "../ir/ConstantFolding.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";

const BINARY_ASSIGNMENTS: Readonly<Record<string, BinaryOperator>> = {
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
  "D2U",
  "D2IS",
  "D2US",
  "I2F",
  "F2I",
  "D2F",
  "F2D",
  "D2D",
  "U2D",
  "NAN",
  "CEIL",
  "FLOOR",
  "ROUND",
  "SQRT",
  "LOG2",
  "LOG2P1",
  "EXP2",
  "EXP2M1",
  "FSCALE",
]);

// ESIL VM control state is not architectural register storage. These ops
// require control-flow context; generic expression lifting must stay opaque.
const VM_CONTROL_TOKENS = new Set([
  "$ds",
  "$jt",
  "$js",
  "SETJT",
  "SETJTS",
  "SETD",
  "TRAP",
  "BITS",
  "STACK",
  "TODO",
  "r=",
  "$",
  "()",
  "#!",
]);

function isReg(token: string): boolean {
  // simple register/variable matcher: letters, digits, underscore, not an ESIL op
  return (
    /^[A-Za-z_]\w*$/.test(token) &&
    !(token in ESIL_TO_BINARY) &&
    !(token in ESIL_TO_UNARY) &&
    !FP_CONV_TOKENS.has(token)
  );
}

/**
 * Storage identity for the register views whose overlap is unambiguous
 * across radare2 profiles: AArch64 `wN`/`xN` (plus fp/lr/sp) and the
 * `bN`/`hN`/`sN`/`dN`/`qN`/`vN` FP/SIMD views. Other names are unknown.
 */
function registerStorage(name: string): string | undefined {
  const gpr = /^[wx](\d+)$/.exec(name);
  if (gpr) return `r${gpr[1]}`;
  if (name === "fp") return "r29";
  if (name === "lr") return "r30";
  if (name === "sp" || name === "wsp") return "sp";
  const simd = /^[bhsdqv](\d+)[lh]?$/.exec(name);
  return simd ? `v${simd[1]}` : undefined;
}

/** Whether a write to `b` may change `a`; unknown names always may. */
function registersMayOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const left = registerStorage(a), right = registerStorage(b);
  return left === undefined || right === undefined || left === right;
}

function parseNumber(token: string): number | bigint {
  if (!isHex(token)) {
    // radare2 spells 64-bit immediates in decimal ("7378697629483820647"
    // for movabs); past 2^53 only a bigint keeps the exact value.
    if (/^-?\d{16,}$/.test(token)) {
      const big = BigInt(token);
      return big >= BigInt(Number.MIN_SAFE_INTEGER) &&
          big <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(big)
        : big;
    }
    return parseInt(token, 10);
  }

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

export interface EsilLiftResult {
  /** Value whose comparison/arithmetic produced the architectural flags. */
  flagResult?: IRExpression;
  /** False when any token or control-flow behavior was not understood. */
  complete: boolean;
  /** Authoritative effects. Incomplete lifts contain only UnknownEffect. */
  effects: IRExpression[];
  /** Understood fragments retained for diagnostics, never for execution. */
  partialEffects: IRExpression[];
  /** Tokens or synthetic markers that made the lift incomplete. */
  unliftedTokens: string[];
  diagnostic?: string;
}

interface ParserState {
  lastResult?: IRExpression;
  lastResultUnknown: boolean;
  stopped: boolean;
  esilTemps: Map<string, IRExpression>;
  unknownTemps: Set<string>;
}

interface ParsedConditionalBranch extends ParserState {
  effects: IRExpression[];
  value?: IRExpression;
  statements: IRExpression[];
  retainedValues: number;
  wroteFlags: boolean;
}

export class EsilParser {
  private log = new Logger("EsilParser");
  /** Tokens of the last parse() that could not be lifted to IR. */
  unliftedTokens: string[] = [];
  /** True when the last parse() wrote condition-flag registers. */
  wroteFlags = false;
  /** Expression whose result set r2's cur/old flag state (==, =, op-assigns). */
  private lastResult?: IRExpression;
  /** The last flag-producing result differs between conditional paths. */
  private lastResultUnknown = false;
  /** Set by BREAK to stop evaluating the rest of the ESIL string. */
  private stopped = false;
  private remainingSteps = 0;
  /** ESIL-internal temporaries (tmp) captured during the current parse. */
  private esilTemps = new Map<string, IRExpression>();
  /** Temporaries whose values disagree between conditional paths. */
  private unknownTemps = new Set<string>();
  /** Address of the instruction being lifted; used for the $$ token. */
  private insnAddr?: number;
  private temporaryIndex = 0;

  private readonly flagBits?: 32;
  private readonly keepFlagWrites: boolean;

  static forArch(arch: ArchModel, options?: { keepFlagWrites: boolean }) {
    return new EsilParser(arch.getRegisterSizes(), arch.programCounterName(), {
      flagBits: arch.arm.flagBits,
      ...options,
    });
  }

  constructor(
    private registerSizes?: Map<string, number>,
    private pcName = "pc",
    flags: boolean | { flagBits?: 32; keepFlagWrites?: boolean } = false,
    // Profiles with independently addressable status banks must preserve
    // their writes without enabling ARM's 32-bit cur/old arithmetic.
    private status?: {
      flags: ReadonlySet<string>;
      mayOverlap: (a: string, b: string) => boolean;
    },
    private byteOrder?: () => "little" | "big" | undefined,
  ) {
    // Standalone scripts can still pass true for ARM32 flag arithmetic.
    const policy = typeof flags === "boolean"
      ? { flagBits: flags ? 32 as const : undefined }
      : flags;
    this.flagBits = policy.flagBits;
    this.keepFlagWrites = !!(this.flagBits || status || policy.keepFlagWrites);
  }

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
    return this.liftAll(esil, addr).effects;
  }

  /**
   * Lift ESIL with an explicit completeness contract. Once any syntax or
   * semantic operation is unsupported, partial fragments cease to be
   * authoritative and a single UnknownEffect is returned instead.
   */
  liftAll(esil: string, addr?: number): EsilLiftResult {
    this.wroteFlags = false;
    this.unliftedTokens = [];
    this.lastResult = undefined;
    this.lastResultUnknown = false;
    this.stopped = false;
    this.esilTemps.clear();
    this.unknownTemps.clear();
    this.insnAddr = addr;
    this.temporaryIndex = 0;
    if (!esil) {
      return {
        complete: true,
        effects: [],
        partialEffects: [],
        unliftedTokens: [],
      };
    }
    const tokens = this.tokenize(esil);
    // Splitting the suffix of a guarded BREAK can grow the number of
    // paths. Bound work independently of the nesting depth.
    this.remainingSteps = Math.max(4096, tokens.length * 8);
    const stack: IRExpression[] = [];
    let diagnostic: string | undefined;
    try {
      this.parseTokens(tokens, stack);
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : String(error);
      this.unliftedTokens.push("<parse-error>");
    }

    this.wroteFlags = this.wroteFlags ||
      stack.some((expr) => this.expressionWritesFlags(expr));
    const parsedEffects = this.collapseXorSwaps(
      this.collapseSignExtensions(this.collectEffects(stack)),
    );
    if (parsedEffects.length === 0) {
      const top = this.pickResult(stack);
      if (top) parsedEffects.push(top);
    }

    const unliftedTokens = [...new Set(this.unliftedTokens)];
    this.unliftedTokens = unliftedTokens;
    if (unliftedTokens.length > 0) {
      const reason = diagnostic ??
        (unliftedTokens.some((token) => VM_CONTROL_TOKENS.has(token))
          ? "ESIL VM control requires instruction/CFG context"
          : "unimplemented ESIL semantics");
      return {
        complete: false,
        effects: [new UnknownEffectExpression(reason, unliftedTokens, esil)],
        partialEffects: parsedEffects,
        unliftedTokens,
        diagnostic,
      };
    }
    return {
      complete: true,
      flagResult: this.lastResultUnknown ? undefined : this.lastResult,
      effects: parsedEffects,
      partialEffects: [],
      unliftedTokens,
    };
  }

  /**
   * x86 sign extension (cdqe, movsxd, movsx, cwde) is spelled as
   * `R = X; if (R >> N) R |= ones-above-N`. Fold the pair into a single
   * `R = signext(X, N + 1)` so it renders as a cast, not a branch.
   */
  private collapseSignExtensions(effects: IRExpression[]): IRExpression[] {
    const out: IRExpression[] = [];
    for (let i = 0; i < effects.length; i++) {
      const copy = effects[i];
      const guard = effects[i + 1];
      const width = copy instanceof AssignExpression &&
          copy.dst instanceof RegisterExpression &&
          guard instanceof ConditionalEffectExpression
        ? this.signExtensionWidth(copy.dst.register, guard)
        : undefined;
      if (width === undefined) {
        out.push(copy);
        continue;
      }
      out.push(
        new AssignExpression(
          (copy as AssignExpression).dst,
          new BinaryOpExpression(
            BinaryOperator.SignExt,
            (copy as AssignExpression).src,
            new ConstantExpression(new IRConstant(width, 64)),
          ),
        ),
      );
      i++;
    }
    return out;
  }

  /**
   * x86 `xchg a, b` is spelled as the xor-swap triple `a ^= b; b ^= a;
   * a ^= b`. Rewrite it as a swap through a temporary so the values, not
   * the xor arithmetic, flow to the consumers.
   */
  private collapseXorSwaps(effects: IRExpression[]): IRExpression[] {
    const out: IRExpression[] = [];
    for (let i = 0; i < effects.length; i++) {
      const pair = this.xorSwapRegisters(effects.slice(i, i + 3));
      if (!pair) {
        out.push(effects[i]);
        continue;
      }
      const [a, b] = pair;
      const temp = new RegisterExpression(new IRRegister("swap", a.size));
      out.push(
        new AssignExpression(temp, new RegisterExpression(a)),
        new AssignExpression(
          new RegisterExpression(a),
          new RegisterExpression(b),
        ),
        new AssignExpression(new RegisterExpression(b), temp),
      );
      i += 2;
    }
    return out;
  }

  /** The two registers a three-effect xor-swap exchanges, if it is one. */
  private xorSwapRegisters(
    effects: IRExpression[],
  ): [IRRegister, IRRegister] | undefined {
    if (effects.length !== 3) return undefined;
    const steps = effects.map((effect) => {
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression) ||
        !(effect.src instanceof BinaryOpExpression) ||
        effect.src.op !== BinaryOperator.Xor ||
        !(effect.src.left instanceof RegisterExpression) ||
        !(effect.src.right instanceof RegisterExpression)
      ) {
        return undefined;
      }
      return {
        dst: effect.dst.register,
        operands: new Set([
          effect.src.left.register.name,
          effect.src.right.register.name,
        ]),
      };
    });
    if (steps.some((step) => step === undefined)) return undefined;
    const [first, second, third] = steps as NonNullable<typeof steps[0]>[];
    const a = first.dst;
    const b = second.dst;
    if (a.name === b.name || third.dst.name !== a.name) return undefined;
    const names = new Set([a.name, b.name]);
    const usesBoth = (operands: Set<string>) =>
      operands.size === 2 && [...operands].every((name) => names.has(name));
    return usesBoth(first.operands) && usesBoth(second.operands) &&
        usesBoth(third.operands)
      ? [a, b]
      : undefined;
  }

  /** Bit width of the value `guard` sign-extends in `reg`, if it does. */
  private signExtensionWidth(
    reg: IRRegister,
    guard: ConditionalEffectExpression,
  ): number | undefined {
    const cond = guard.condition;
    const fill = guard.whenTrue[0];
    if (
      guard.whenTrue.length !== 1 || guard.whenFalse.length !== 0 ||
      !(cond instanceof BinaryOpExpression) || cond.op !== BinaryOperator.Shr ||
      !(cond.left instanceof RegisterExpression) ||
      cond.left.register.name !== reg.name ||
      !(cond.right instanceof ConstantExpression) ||
      !(fill instanceof AssignExpression) ||
      !(fill.dst instanceof RegisterExpression) ||
      fill.dst.register.name !== reg.name ||
      !(fill.src instanceof BinaryOpExpression) ||
      fill.src.op !== BinaryOperator.Or ||
      !(fill.src.left instanceof RegisterExpression) ||
      fill.src.left.register.name !== reg.name ||
      !(fill.src.right instanceof ConstantExpression)
    ) {
      return undefined;
    }
    const topBit = Number(cond.right.constant.value);
    const mask = BigInt(fill.src.right.constant.value);
    if (!Number.isInteger(topBit) || topBit < 7 || topBit > 62) {
      return undefined;
    }
    // The fill must set every bit above the sign bit and none below it.
    const low = (1n << BigInt(topBit + 1)) - 1n;
    if (
      (mask & low) !== 0n ||
      ((mask >> BigInt(topBit + 1)) + 1n) & (mask >> BigInt(topBit + 1))
    ) {
      return undefined;
    }
    return topBit + 1;
  }

  /** Split ESIL string into meaningful tokens. */
  private tokenize(esil: string): string[] {
    // GOTO addresses original word positions, including empty words.
    return esil.split(";", 1)[0].split(",").map((token) => token.trim());
  }

  private regWidth(name: string): number {
    return this.registerSizes?.get(name) ?? 64;
  }

  private makeReg(name: string): RegisterExpression {
    if (name === "PC") name = this.pcName;
    const type = this.status?.flags.has(name) ? TypeInfo.boolean() : undefined;
    return new RegisterExpression(
      new IRRegister(name, this.regWidth(name), type),
    );
  }

  /**
   * `reg & MASK` where MASK covers the register's full width is the
   * register itself. radare2 spells arm64 zero-extended index operands that
   * way ("ldr x0, [x9, w8, uxtw 3]" lifts to "3,0xffffffff,w8,&,<<,x9,+"),
   * and keeping the no-op mask hides the register from the scaled-index and
   * reaching-definition matchers downstream.
   */
  private fullWidthMaskOperand(
    op: BinaryOperator,
    left: IRExpression,
    right: IRExpression,
  ): IRExpression | undefined {
    if (op !== BinaryOperator.And) return undefined;
    const [reg, mask] = right instanceof ConstantExpression
      ? [left, right]
      : [right, left];
    if (!(mask instanceof ConstantExpression)) return undefined;
    // x86 zero-extends a 32-bit `and edi, 7` into rdi as
    // `(rdi & 7) & 0xffffffff`; the inner mask already fits, so the outer
    // one is redundant.
    if (
      reg instanceof BinaryOpExpression && reg.op === BinaryOperator.And &&
      reg.right instanceof ConstantExpression &&
      BigInt(reg.right.constant.value) >= 0n &&
      (BigInt(reg.right.constant.value) & BigInt(mask.constant.value)) ===
        BigInt(reg.right.constant.value)
    ) {
      return reg;
    }
    if (!(reg instanceof RegisterExpression)) return undefined;
    const width = reg.register.size;
    if (!Number.isInteger(width) || width <= 0 || width >= 64) {
      return undefined;
    }
    const value = BigInt(mask.constant.value);
    return value === (1n << BigInt(width)) - 1n ? reg : undefined;
  }

  private isFlagDst(dst: IRExpression | undefined): boolean {
    if (!(dst instanceof RegisterExpression)) return false;
    const name = dst.register.name;
    if (this.status) return this.status.flags.has(name);
    if (this.registerSizes) return this.registerSizes.get(name) === 1;
    return FLAG_REG_NAMES.has(name);
  }

  /** An entry that records something done, never an operand to consume. */
  private isStatement(expr: IRExpression): boolean {
    return expr instanceof AssignExpression || this.isEffect(expr);
  }

  /**
   * Pop the topmost VALUE. radare2's assignments push nothing, so the
   * statements this lifter keeps on the stack are transparent to later
   * operands ("rdx,rax,L*,rax,=,-" subtracts from the product's high half,
   * not from the assignment). Recorded statements keep their order.
   */
  private popValue(stack: IRExpression[]): IRExpression | undefined {
    const recorded: IRExpression[] = [];
    while (stack.length > 0 && this.isStatement(stack[stack.length - 1])) {
      recorded.unshift(stack.pop() as IRExpression);
    }
    const value = stack.pop();
    stack.push(...recorded);
    return value;
  }

  private isEffect(expr: IRExpression): boolean {
    return expr instanceof ConditionalEffectExpression ||
      expr instanceof UnknownEffectExpression ||
      (expr instanceof AssignExpression &&
        (this.keepFlagWrites || !this.isFlagDst(expr.dst)));
  }

  private collectEffects(stack: IRExpression[]): IRExpression[] {
    return stack.filter((expr) => this.isEffect(expr));
  }

  private expressionWritesFlags(expr: IRExpression): boolean {
    if (expr instanceof AssignExpression) return this.isFlagDst(expr.dst);
    if (expr instanceof ConditionalEffectExpression) {
      return [...expr.whenTrue, ...expr.whenFalse].some((effect) =>
        this.expressionWritesFlags(effect)
      );
    }
    return false;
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
  private parseTokens(
    tokens: string[],
    stack: IRExpression[],
    nested = false,
  ): void {
    let i = 0;
    while (i < tokens.length && !this.stopped) {
      if (--this.remainingSteps < 0) throw Error("ESIL path limit exceeded");
      const tk = tokens[i];
      if (!tk) {
        i++;
        continue;
      }
      if (VM_CONTROL_TOKENS.has(tk)) {
        this.unliftedTokens.push(tk);
        return;
      }

      // Conditional block start: ?{ ... }
      if (tk === "?{") {
        const cond = this.popValue(stack);
        if (!cond) {
          throw new Error("ESIL parse error: missing condition for ?{");
        }

        const blocks = this.readConditionalBlocks(tokens, i + 1);
        if (cond instanceof ConstantExpression) {
          // A dead arm cannot change the operand stack or issue a VM command.
          const taken = BigInt(cond.constant.value) !== 0n;
          this.parseTokens(
            taken ? blocks.thenTokens : blocks.elseTokens,
            stack,
            true,
          );
          i = blocks.next;
          continue;
        }
        // BREAK exits this instruction even in nested arms. Parse the
        // remaining words under the original guard, so rewriting the
        // condition register inside the block cannot change the path.
        const exits = blocks.thenTokens.includes("BREAK") ||
          blocks.elseTokens.includes("BREAK");
        if (exits && blocks.next < tokens.length) {
          const suffix = tokens.slice(blocks.next);
          blocks.thenTokens = blocks.thenTokens.concat(suffix);
          blocks.elseTokens = blocks.elseTokens.concat(suffix);
        }
        const state = this.captureState();
        const outerValues = stack.filter((expr) => !this.isStatement(expr));
        const thenBranch = this.parseConditionalBranch(
          blocks.thenTokens,
          outerValues,
          state,
        );
        const elseBranch = this.parseConditionalBranch(
          blocks.elseTokens,
          outerValues,
          state,
        );
        this.restoreState(state);

        if (exits) {
          // No join follows. Discard stack residues on exit, never effects.
          if (thenBranch.effects.length || elseBranch.effects.length) {
            stack.push(
              new ConditionalEffectExpression(
                cond,
                thenBranch.effects,
                elseBranch.effects,
              ),
            );
          }
          this.wroteFlags ||= thenBranch.wroteFlags || elseBranch.wroteFlags;
          if (thenBranch.stopped !== elseBranch.stopped) {
            this.restoreState(thenBranch.stopped ? elseBranch : thenBranch);
          } else {
            this.mergeConditionalState(state, thenBranch, elseBranch);
            this.stopped = thenBranch.stopped;
          }
          return;
        }

        if (thenBranch.retainedValues !== elseBranch.retainedValues) {
          this.unliftedTokens.push("?{stack-merge}");
        } else if (thenBranch.retainedValues < outerValues.length) {
          // Both paths consumed the same values. Keep earlier effects intact.
          const effects = stack.filter((expr) => this.isStatement(expr));
          stack.splice(
            0,
            stack.length,
            ...effects,
            ...outerValues.slice(0, thenBranch.retainedValues),
          );
        }

        const hasEffects = thenBranch.effects.length > 0 ||
          elseBranch.effects.length > 0;
        const hasValues = thenBranch.value !== undefined ||
          elseBranch.value !== undefined;

        // Flag writes are not effects by default, but dropping only the
        // conditional one would leave the flag always clear.
        const bit = hasValues || elseBranch.statements.length
          ? undefined
          : this.conditionalBit(stack.at(-1), cond, thenBranch.statements);
        if (bit) {
          stack.pop();
          stack.push(bit);
        } else if (
          hasEffects && hasValues && thenBranch.value && elseBranch.value
        ) {
          // Computed values were frozen by capturePendingValues before
          // conflicting writes. Bind the selected result inside each arm,
          // without testing the (possibly overwritten) guard a second time.
          const result = this.createTemporary(64);
          thenBranch.effects.push(
            new AssignExpression(result, thenBranch.value),
          );
          elseBranch.effects.push(
            new AssignExpression(result, elseBranch.value),
          );
          stack.push(
            new ConditionalEffectExpression(
              cond,
              thenBranch.effects,
              elseBranch.effects,
            ),
            result,
          );
        } else if (hasEffects && !hasValues) {
          stack.push(
            new ConditionalEffectExpression(
              cond,
              thenBranch.effects,
              elseBranch.effects,
            ),
          );
        } else if (thenBranch.value && elseBranch.value) {
          stack.push(
            new ConditionalExpression(
              cond,
              thenBranch.value,
              elseBranch.value,
            ),
          );
        } else if (thenBranch.value || elseBranch.value) {
          // A value exists on only one path, so using it after the block would
          // silently choose a path. Make the whole instruction opaque.
          this.unliftedTokens.push("?{unbalanced-value}");
        }

        this.wroteFlags = this.wroteFlags ||
          thenBranch.wroteFlags || elseBranch.wroteFlags;

        this.mergeConditionalState(state, thenBranch, elseBranch);

        i = blocks.next;
        continue;
      }

      // End of block or else marker
      if (tk === "}" || tk === "}{") {
        // These are handled in the ?{ section
        i++;
        continue;
      }

      if (tk === "[*]" || tk === "=[*]") {
        if (!this.transferList(stack, tk === "=[*]")) {
          this.unliftedTokens.push(tk);
          return;
        }
        i++;
        continue;
      }

      if (tk === "[16]") {
        const address = this.popValue(stack);
        if (!address) throw Error("Missing packed load address");
        // esil_eq immediately consumes both words for a packed register.
        // Keep this one memory access intact for vector and struct copies.
        const name = tokens[i + 1];
        if (tokens[i + 2] === "=" && this.registerSizes?.get(name) === 128) {
          const dst = this.makeReg(name);
          this.packedRegisters(dst);
          const memory = this.createMemoryReference(address, 16, stack);
          this.capturePendingValues(stack, name);
          stack.push(new AssignExpression(dst, new MemoryExpression(memory)));
          i += 3;
          continue;
        }
        // Otherwise esil_peek_n pushes the low word first in either order.
        const order = this.byteOrder?.();
        if (!order) throw Error("Packed word order is unknown");
        const access = this.consecutiveMemory(address, stack);
        const first = access(8), second = access(8);
        if (order === "little") stack.push(first, second);
        else stack.push(second, first);
        i++;
        continue;
      }

      // Memory store: "=[n]" -- pops address first, then value
      const mstore = tk.startsWith("=[") && tk.match(/^=\[(\d+)\]$/);
      if (mstore) {
        const size = parseInt(mstore[1], 10);
        const addr = this.popValue(stack);
        const val = this.popValue(stack);
        if (!addr || !val) {
          throw new Error(
            "ESIL parse error: missing operands for memory store",
          );
        }

        // esil_poke_n reads the two views of one packed source register.
        if (size === 16) this.packedRegisters(val);
        const memref = this.createMemoryReference(addr, size, stack);
        this.capturePendingValues(stack);
        stack.push(new AssignExpression(new MemoryExpression(memref), val));
        i++;
        continue;
      }

      const hasMemoryWidth = tk.endsWith("]");

      // Memory read/modify/write: `value,address,+=[n]` and friends.
      const memoryBinAssign = hasMemoryWidth && tk.match(
        /^(\+|-|\*|\/|%|&|\||\^|<<|>>)=\[(\d+)\]$/,
      );
      if (memoryBinAssign) {
        const op = ESIL_TO_BINARY[memoryBinAssign[1]];
        const size = parseInt(memoryBinAssign[2], 10);
        const addr = this.popValue(stack);
        const val = this.popValue(stack);
        if (!op || !addr || !val) {
          throw new Error(
            `ESIL parse error: ${tk} requires value and address`,
          );
        }
        const dst = new MemoryExpression(
          this.createMemoryReference(addr, size, stack),
        );
        const result = this.integerBinary(op, dst, val);
        this.lastResult = result;
        this.lastResultUnknown = false;
        this.capturePendingValues(stack);
        stack.push(new AssignExpression(dst, result));
        i++;
        continue;
      }

      // In-place memory increment/decrement: `address,++=[n]`.
      const memoryIncAssign = hasMemoryWidth &&
        tk.match(/^(\+\+|--)=\[(\d+)\]$/);
      if (memoryIncAssign) {
        const size = parseInt(memoryIncAssign[2], 10);
        const addr = this.popValue(stack);
        if (!addr) {
          throw new Error(`ESIL parse error: ${tk} requires an address`);
        }
        const dst = new MemoryExpression(
          this.createMemoryReference(addr, size, stack),
        );
        const result = this.integerBinary(
          memoryIncAssign[1] === "++" ? BinaryOperator.Add : BinaryOperator.Sub,
          dst,
          new ConstantExpression(new IRConstant(1, 64)),
        );
        this.lastResult = result;
        this.lastResultUnknown = false;
        this.capturePendingValues(stack);
        stack.push(new AssignExpression(dst, result));
        i++;
        continue;
      }
      // Memory load: "[n]"
      const mload = tk.startsWith("[") && tk.match(/^\[(\d+)\]$/);
      if (mload) {
        const size = parseInt(mload[1], 10);
        const addr = this.popValue(stack);
        if (!addr) {
          throw new Error("ESIL parse error: missing operand for memory load");
        }

        // Create a proper memory reference using the address expression
        const memref = this.createMemoryReference(addr, size, stack);
        stack.push(new MemoryExpression(memref));
        i++;
        continue;
      }

      // "==" (esil_cmp): pops dst then src, pushes NOTHING; only records
      // old = dst, cur = dst - src for the flag ops that follow.
      if (tk === "==") {
        const dst = this.popValue(stack);
        const src = this.popValue(stack);
        if (!dst || !src) {
          throw new Error("ESIL parse error: == requires 2 operands");
        }
        this.lastResult = this.integerBinary(BinaryOperator.Sub, dst, src);
        this.lastResultUnknown = false;
        i++;
        continue;
      }

      // Assignment ops: "=" sets cur/old (flags), ":=" is the weak variant
      // that does not touch flag state. First pop is dst, second is src.
      if (tk === "=" || tk === ":=") {
        if (stack.length < 2) {
          throw new Error("ESIL parse error: = requires 2 operands");
        }
        const a = this.popValue(stack);
        const b = this.popValue(stack);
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
        // esil_eq consumes a second word for a packed destination. Snapshot
        // both sources before writing either half of the same register.
        if (
          tk === "=" && dst instanceof RegisterExpression &&
          dst.register.size === 128 && stack.some((x) => !this.isStatement(x))
        ) {
          const [lo, hi] = this.packedRegisters(dst);
          const low = this.popValue(stack)!;
          stack.push(val);
          this.capturePendingValues(stack, lo.register.name);
          const high = this.popValue(stack)!;
          this.capturePendingValues(stack, hi.register.name);
          stack.push(
            new AssignExpression(lo, low),
            new AssignExpression(hi, high),
          );
          i++;
          continue;
        }
        if (tk === "=") {
          this.lastResult = this.flagBits &&
              tokens.slice(i + 1).some((token) => /^\$[zscbo]/.test(token))
            ? this.snapshotFlagInputs(val, stack)
            : val;
          this.lastResultUnknown = false;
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
        this.capturePendingValues(
          stack,
          dst instanceof RegisterExpression ? dst.register.name : undefined,
        );
        stack.push(
          new AssignExpression(dst as any, /* IROperand */ val as any),
        );
        i++;
        continue;
      }

      // Plain "++" / "--" transform a stack value without writing its
      // source or changing cur/old flag state (unlike "++=" / "--=").
      if (tk === "++" || tk === "--") {
        const value = this.popValue(stack);
        if (!value) {
          throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
        }
        stack.push(
          this.integerBinary(
            tk === "++" ? BinaryOperator.Add : BinaryOperator.Sub,
            value,
            new ConstantExpression(new IRConstant(1, 64)),
          ),
        );
        i++;
        continue;
      }

      // "++=" / "--=" (esil_inceq/esil_deceq): increment or decrement a
      // register in place; pops one. x86 `inc eax` lifts to "eax,++=".
      if (tk === "++=" || tk === "--=") {
        const dst = this.popValue(stack);
        if (!dst) {
          throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
        }
        const result = this.integerBinary(
          tk === "++=" ? BinaryOperator.Add : BinaryOperator.Sub,
          dst,
          new ConstantExpression(new IRConstant(1, 64)),
        );
        this.lastResult = result;
        this.lastResultUnknown = false;
        this.capturePendingValues(stack);
        stack.push(new AssignExpression(dst as any, result));
        i++;
        continue;
      }

      // "!=" (esil_negeq): logical-negate a register in place; pops one.
      if (tk === "!=") {
        const dst = this.popValue(stack);
        if (!dst) {
          throw new Error("ESIL parse error: != requires 1 operand");
        }
        this.capturePendingValues(stack);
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
      if (tk in BINARY_ASSIGNMENTS) {
        const op = BINARY_ASSIGNMENTS[tk];
        const dst = this.popValue(stack);
        const val = this.popValue(stack);
        if (!dst || !val) {
          throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
        }
        // The temporary on the stack is its current value. Update the
        // binding instead of assigning to that value as an lvalue.
        const name = tokens[i - 1];
        const binExpr = this.integerBinary(op, dst as IRExpression, val);
        this.lastResult = binExpr;
        this.lastResultUnknown = false;
        if (name.startsWith("tmp") && this.esilTemps.get(name) === dst) {
          this.esilTemps.set(name, binExpr);
          i++;
          continue;
        }
        this.capturePendingValues(stack);
        stack.push(new AssignExpression(dst as any, binExpr));
        i++;
        continue;
      }

      // "~" SIGNEXT (esil_signext): "width,value,~" pops value first, then
      // the bit width, and pushes value sign-extended from that width.
      if (tk === "~") {
        const val = this.popValue(stack);
        const width = this.popValue(stack);
        if (!val || !width) {
          throw new Error("ESIL parse error: ~ requires 2 operands");
        }
        stack.push(
          this.integerBinary(BinaryOperator.SignExt, val, width),
        );
        i++;
        continue;
      }

      // "~=" SIGNEXT-assign (esil_signexteq): "width,reg,~=" sign-extends
      // reg in place from the given bit width.
      if (tk === "~=") {
        const dst = this.popValue(stack);
        const width = this.popValue(stack);
        if (!dst || !width) {
          throw new Error("ESIL parse error: ~= requires 2 operands");
        }
        this.capturePendingValues(stack);
        stack.push(
          new AssignExpression(
            dst as any,
            this.integerBinary(BinaryOperator.SignExt, dst, width) as any,
          ),
        );
        i++;
        continue;
      }

      // Only a forward jump between top-level words can be followed
      // without reconstructing the evaluator's conditional skip state.
      if (tk === "GOTO") {
        const target = this.popValue(stack);
        const word = target instanceof ConstantExpression
          ? Number(target.constant.value)
          : -1;
        if (
          nested || !Number.isSafeInteger(word) || word <= i ||
          word >= tokens.length ||
          tokens.slice(i + 1, word).some((token) =>
            token === "?{" || token === "}{" || token === "}"
          )
        ) {
          this.unliftedTokens.push(tk);
          return;
        }
        i = word;
        continue;
      }
      if (tk === "BREAK") {
        this.stopped = true;
        return;
      }

      // Flag ops referencing cur/old of the last flag-setting operation.
      // $z and $p pop nothing; $s, $c, $b, $o pop a bit-index constant.
      // Suffixed forms ($c7, $b63) carry the bit index in the token itself.
      if (tk[0] === "$" && /^\$([zpscbo]|[cb]\d+)$/.test(tk)) {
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
        const top = this.popValue(stack);
        if (!top) throw Error("ESIL parse error: DUP requires 1 operand");
        stack.push(top, top);
        i++;
        continue;
      }

      // SWAP: exchange the two topmost stack elements
      if (tk === "SWAP") {
        const a = this.popValue(stack), b = this.popValue(stack);
        if (!a || !b) {
          throw new Error("ESIL parse error: SWAP requires 2 operands");
        }
        stack.push(a, b);
        i++;
        continue;
      }

      // ROT moves the third value to the top: [a, b, c] -> [b, c, a].
      if (tk === "ROT") {
        const c = this.popValue(stack), b = this.popValue(stack);
        const a = this.popValue(stack);
        if (!a || !b || !c) {
          throw new Error("ESIL parse error: ROT requires 3 operands");
        }
        stack.push(b, c, a);
        i++;
        continue;
      }

      // NUM evaluates a lazy register token now, before later writes.
      if (tk === "NUM") {
        const value = this.popValue(stack);
        if (!value) {
          throw new Error("ESIL parse error: NUM requires 1 operand");
        }
        if (value instanceof RegisterExpression) {
          const captured = this.createTemporary(64);
          stack.push(new AssignExpression(captured, value), captured);
        } else stack.push(value);
        i++;
        continue;
      }

      // CLEAR: empty the stack
      if (tk === "CLEAR") {
        const effects = stack.filter((value) => this.isStatement(value));
        stack.length = 0;
        stack.push(...effects);
        i++;
        continue;
      }

      // POP: drop the top of the stack
      if (tk === "POP") {
        this.popValue(stack);
        i++;
        continue;
      }

      // x86 vector ESIL uses 64-bit chunks. XMM, YMM and ZMM overlap.
      const lane = /^(xmm|ymm|zmm)(\d+)\[([0-7])\]$/.exec(tk);
      if (lane && Number(lane[3]) < { xmm: 2, ymm: 4, zmm: 8 }[lane[1]]!) {
        const base = `xmm${lane[2]}`;
        const name = lane[3] === "0" ? base : `${base}_lane${lane[3]}`;
        stack.push(new RegisterExpression(new IRRegister(name, 64)));
        i++;
        continue;
      }

      // Register or variable
      if (isReg(tk)) {
        if (this.unknownTemps.has(tk)) {
          this.unliftedTokens.push(`conditional-temp:${tk}`);
        }
        const write = tokens[i + 1] === "=" || tokens[i + 1] === ":=";
        const temp = write ? undefined : this.esilTemps.get(tk);
        stack.push(temp ?? this.makeReg(tk));
        i++;
        continue;
      }

      // "L*" (esil_lmul): widening multiply. Pops two operands and pushes
      // the high half of the double-width product, then the low half (so
      // the low half is consumed first: "rdx,rax,L*,rax,=,...,rdx,=").
      if (tk === "L*") {
        const left = this.popValue(stack);
        const right = this.popValue(stack);
        if (!left || !right) {
          throw new Error("ESIL parse error: L* requires 2 operands");
        }
        const product = this.integerBinary(
          BinaryOperator.Mul,
          left,
          right,
          integerSemantics(128),
        );
        // esil_long_mul always widens two unsigned 64-bit inputs.
        const width = 64;
        stack.push(
          this.integerBinary(
            BinaryOperator.Shr,
            product,
            new ConstantExpression(new IRConstant(width, 64)),
            integerSemantics(128),
          ),
        );
        // The next operand sees only the low word, even if it is tested
        // for zero or reused before any narrowing register write.
        stack.push(this.integerBinary(BinaryOperator.Mul, left, right));
        i++;
        continue;
      }

      // Binary operator: first pop is dst (left), second is src (right);
      // the result is dst OP src, e.g. "src,dst,-" -> dst - src.
      if (tk in ESIL_TO_BINARY) {
        const left = this.popValue(stack);
        const right = this.popValue(stack);
        if (!left || !right) {
          throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
        }
        stack.push(
          this.fullWidthMaskOperand(ESIL_TO_BINARY[tk], left, right) ??
            this.integerBinary(ESIL_TO_BINARY[tk], left, right),
        );
        i++;
        continue;
      }

      // Unary operator
      if (tk in ESIL_TO_UNARY) {
        const opnd = this.popValue(stack);
        if (!opnd) {
          throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
        }
        stack.push(
          new UnaryOpExpression(ESIL_TO_UNARY[tk], opnd, integerSemantics(64)),
        );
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

  private packedRegisters(
    value?: IRExpression,
  ): [RegisterExpression, RegisterExpression] {
    if (value instanceof RegisterExpression) {
      const name = value.register.name;
      if (
        value.register.size === 128 &&
        this.registerSizes?.get(name + "l") === 64 &&
        this.registerSizes.get(name + "h") === 64
      ) {
        return [this.makeReg(name + "l"), this.makeReg(name + "h")];
      }
    }
    throw Error("Missing packed register halves");
  }

  /** Sample a list's base once. Displacements advance by each access width. */
  private consecutiveMemory(address: IRExpression, stack: IRExpression[]) {
    if (
      !(address instanceof RegisterExpression ||
        address instanceof ConstantExpression)
    ) {
      const saved = this.createTemporary(this.regWidth(this.pcName));
      stack.push(new AssignExpression(saved, address));
      address = saved;
    }
    let offset = 0;
    return (bytes: number) => {
      const pointer = offset
        ? this.integerBinary(
          BinaryOperator.Add,
          address,
          new ConstantExpression(new IRConstant(offset, 64)),
        )
        : address;
      offset += bytes;
      return new MemoryExpression(
        this.createMemoryReference(pointer, bytes, stack),
      );
    };
  }

  /** Both ESIL list operations consume the lowest-addressed operand first. */
  private transferList(stack: IRExpression[], store: boolean): boolean {
    const address = this.popValue(stack);
    const count = this.popValue(stack);
    if (!address || !(count instanceof ConstantExpression)) return false;
    const length = Number(count.constant.value);
    if (!Number.isSafeInteger(length) || length < 0 || length > 128) {
      return false;
    }
    if (length === 0) return true;
    // Computed values, including loads which alias the first store, have
    // already been evaluated by the time the VM consumes the list.
    if (store) this.capturePendingValues(stack);
    const access = this.consecutiveMemory(address, stack);
    const transfers: AssignExpression[] = [];
    for (let index = 0; index < length; index++) {
      const value = this.popValue(stack);
      if (!value || (!store && !(value instanceof RegisterExpression))) {
        return false;
      }
      const bits =
        value instanceof RegisterExpression && !value.register.temporary
          ? value.register.size
          : this.regWidth(this.pcName);
      const bytes = bits / 8;
      if (!Number.isInteger(bytes) || bytes < 1 || bytes > 8) return false;
      const memory = access(bytes);
      // Do not re-read a base register overwritten by an earlier LDM.
      if (
        !store &&
        transfers.some(({ dst }) =>
          dst instanceof RegisterExpression &&
          dst.register.name === memory.memref.base?.name
        )
      ) return false;
      if (!store && value instanceof RegisterExpression) {
        this.capturePendingValues(stack, value.register.name);
      }
      transfers.push(
        store
          ? new AssignExpression(memory, value)
          : new AssignExpression(value, memory),
      );
    }
    stack.push(...transfers);
    return true;
  }

  private integerBinary(
    op: string,
    left: IRExpression,
    right: IRExpression,
    semantics?: IntegerSemantics,
  ): BinaryOpExpression {
    const signed = [
      BinaryOperator.SDiv,
      BinaryOperator.SMod,
      BinaryOperator.Sar,
      BinaryOperator.SignExt,
    ].some((value) => value === op);
    const operandBits =
      [BinaryOperator.Sar, BinaryOperator.RotL, BinaryOperator.RotR].some(
          (value) => value === op,
        )
        ? left instanceof RegisterExpression
          ? Math.min(64, left.register.size)
          : this.registerSizes?.get(this.pcName) === 32
          ? 32
          : 64
        : undefined;
    return new BinaryOpExpression(
      op,
      left,
      right,
      semantics ?? integerSemantics(64, signed, operandBits),
    );
  }

  /** Freeze evaluated stack values before an effect can change their inputs.
   * Register tokens remain lazy ESIL references; computed values and loads do
   * not. Capturing all computed values also covers overlapping registers and
   * stores that may alias pending loads without guessing architecture facts.
   */
  private capturePendingValues(
    stack: IRExpression[],
    written?: string,
  ): void {
    const captures: AssignExpression[] = [];
    for (let index = 0; index < stack.length; index++) {
      const value = stack[index];
      if (
        this.isStatement(value) || value instanceof RegisterExpression ||
        value instanceof ConstantExpression
      ) continue;
      let mutable = false;
      walkIRExpression(value, {
        visitExpression: (expression) => {
          // A register write leaves memory and unrelated registers intact
          // (`ldp x22, x21, [sp, 0x30]` loads both before either write).
          const reads = (name?: string) =>
            name !== undefined &&
            (written === undefined ||
              (this.status?.mayOverlap(name, written) ??
                registersMayOverlap(name, written)));
          if (
            expression instanceof RegisterExpression &&
              reads(expression.register.name) ||
            expression instanceof MemoryExpression &&
              (written === undefined ||
                reads(expression.memref.base?.name) ||
                reads(expression.memref.index?.name))
          ) {
            mutable = true;
          }
        },
      });
      if (!mutable) continue;
      const temporary = this.createTemporary(64);
      captures.push(new AssignExpression(temporary, value));
      stack[index] = temporary;
    }
    stack.push(...captures);
  }

  private createTemporary(size: number): RegisterExpression {
    const register = new IRRegister(
      `esil_value_${this.insnAddr?.toString(16) ?? "0"}_${this
        .temporaryIndex++}`,
      size,
    );
    register.temporary = true;
    return new RegisterExpression(register);
  }

  /**
   * A flag expression is evaluated after the data write. Capture its inputs
   * first so an in-place update cannot change their meaning.
   */
  private snapshotFlagInputs(
    value: IRExpression,
    effects: IRExpression[],
  ): IRExpression {
    const saved = new Map<string, RegisterExpression>();
    const snapshot = (expr: IRExpression): IRExpression => {
      if (expr instanceof RegisterExpression) {
        const name = expr.register.name;
        let temporary = saved.get(name);
        if (!temporary) {
          temporary = this.createTemporary(expr.register.size);
          saved.set(name, temporary);
          effects.push(new AssignExpression(temporary, expr));
        }
        return temporary;
      }
      if (expr instanceof BinaryOpExpression) {
        return new BinaryOpExpression(
          expr.op,
          snapshot(expr.left),
          snapshot(expr.right),
          expr.integer,
          expr.floating,
        );
      }
      if (expr instanceof UnaryOpExpression) {
        return new UnaryOpExpression(
          expr.op,
          snapshot(expr.operand),
          expr.integer,
          expr.floating,
        );
      }
      if (expr instanceof ConversionExpression) {
        return new ConversionExpression(
          expr.operation,
          snapshot(expr.value),
          expr.size,
        );
      }
      return expr;
    };
    return snapshot(value);
  }

  /**
   * Lift a floating-point ESIL op. Binary FP arithmetic (F+, F-, F*, F/)
   * maps to the arithmetic operators; comparisons (F==, F<, F<=) to
   * comparison operators. Conversions remain explicit IR nodes so their
   * signedness/precision change cannot be mistaken for an identity while
   * the machine IR is still gaining full floating-point width semantics.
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
    // fma(m, n, a): r2 pops the factors first, then the addend.
    if (tk === "F*+") {
      const m = this.popValue(stack),
        n = this.popValue(stack),
        a = this.popValue(stack);
      if (!m || !n || !a) {
        throw new Error(`ESIL parse error: ${tk} requires 3 operands`);
      }
      stack.push(
        new BinaryOpExpression(
          BinaryOperator.Add,
          new BinaryOpExpression(BinaryOperator.Mul, m, n, undefined, true),
          a,
          undefined,
          true,
        ),
      );
      return true;
    }
    if (tk === "-F") {
      const value = this.popValue(stack);
      if (!value) throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
      stack.push(new UnaryOpExpression(UnaryOperator.Neg, value));
      return true;
    }
    if (tk in fpBinary) {
      // Same order as integer binary ops: first pop is the left operand
      // (dst), second is the right (src). r2 float ops compute dst OP src.
      const left = this.popValue(stack);
      const right = this.popValue(stack);
      if (!left || !right) {
        throw new Error(`ESIL parse error: ${tk} requires 2 operands`);
      }
      stack.push(
        new BinaryOpExpression(fpBinary[tk], left, right, undefined, true),
      );
      return true;
    }
    // Float format changes take a width below the value. Saturating
    // float-to-integer conversions take the destination width on top.
    // FSCALE pops the value first and the floating exponent second.
    if (["D2F", "F2D", "D2IS", "D2US", "FSCALE"].includes(tk)) {
      const top = this.popValue(stack);
      const second = this.popValue(stack);
      const [value, size] = tk === "D2IS" || tk === "D2US"
        ? [second, top]
        : [top, second];
      if (!value || !size) {
        throw new Error(`ESIL parse error: ${tk} requires value and size`);
      }
      stack.push(new ConversionExpression(tk, value, size));
      return true;
    }
    // Single-operand conversions retain their operation explicitly.
    if (FP_CONV_TOKENS.has(tk)) {
      const value = this.popValue(stack);
      if (!value) {
        throw new Error(`ESIL parse error: ${tk} requires 1 operand`);
      }
      stack.push(new ConversionExpression(tk, value));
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
    let bitIndex = tk.length > 2 ? Number(tk.slice(2)) : undefined;
    // pop the bit-index operand for the bare $s/$c/$b/$o forms
    if (tk.length === 2 && kind !== "z" && kind !== "p") {
      if (stack.length > 0) {
        const bit = this.popValue(stack);
        if (bit instanceof ConstantExpression) {
          bitIndex = Number(bit.constant.value);
        }
      } else {
        this.log.warn(`ESIL flag ${tk}: missing bit-index operand`);
      }
    }
    if (this.lastResultUnknown) {
      this.unliftedTokens.push(`conditional-flag-state:${tk}`);
    }
    const last = this.lastResult;
    // ARM data writes wrap to 32 bits; carry and overflow need the arithmetic
    // before that truncation, while zero and sign use the truncated result.
    let arithmetic = last;
    if (
      this.flagBits && arithmetic instanceof BinaryOpExpression &&
      arithmetic.op === BinaryOperator.And
    ) {
      if (
        arithmetic.left instanceof ConstantExpression &&
        arithmetic.left.constant.value === 0xffffffff
      ) arithmetic = arithmetic.right;
      else if (
        arithmetic.right instanceof ConstantExpression &&
        arithmetic.right.constant.value === 0xffffffff
      ) arithmetic = arithmetic.left;
    }
    const unsigned = (value: IRExpression) =>
      this.flagBits ? new ConversionExpression("uint32_t", value) : value;
    const signBit = (value: IRExpression): IRExpression =>
      new BinaryOpExpression(
        BinaryOperator.Ne,
        new BinaryOpExpression(
          BinaryOperator.And,
          unsigned(value),
          new ConstantExpression(new IRConstant(2 ** (bitIndex ?? 31), 32)),
        ),
        zero(),
      );
    switch (kind) {
      case "z": // zero flag: last result == 0
        if (
          last instanceof BinaryOpExpression && last.op === BinaryOperator.Sub
        ) {
          return new BinaryOpExpression(
            BinaryOperator.Eq,
            unsigned(last.left),
            unsigned(last.right),
          );
        }
        if (last) {
          return new BinaryOpExpression(
            BinaryOperator.Eq,
            unsigned(last),
            zero(),
          );
        }
        return this.makeReg("zf");
      case "s": // sign flag: sign bit of last result
        if (last) {
          if (this.flagBits) return signBit(last);
          return new BinaryOpExpression(BinaryOperator.Lt, last, zero());
        }
        return this.makeReg("sf");
      case "b": // borrow: for a subtraction a - b this is (unsigned) a < b
        if (
          arithmetic instanceof BinaryOpExpression &&
          arithmetic.op === BinaryOperator.Sub
        ) {
          return new BinaryOpExpression(
            BinaryOperator.Lt,
            unsigned(arithmetic.left),
            unsigned(arithmetic.right),
          );
        }
        return this.makeReg("borrow");
      case "c": // carry out of the last operation; keep symbolic
        if (
          this.flagBits && arithmetic instanceof BinaryOpExpression &&
          arithmetic.op === BinaryOperator.Add
        ) {
          return new BinaryOpExpression(
            BinaryOperator.Gt,
            new BinaryOpExpression(
              BinaryOperator.Add,
              new ConversionExpression("uint64_t", unsigned(arithmetic.left)),
              new ConversionExpression("uint64_t", unsigned(arithmetic.right)),
            ),
            new ConstantExpression(new IRConstant(0xffffffff, 64)),
          );
        }
        return this.makeReg("carry");
      case "o": // signed overflow of the last operation; keep symbolic
        if (
          this.flagBits && arithmetic instanceof BinaryOpExpression &&
          (arithmetic.op === BinaryOperator.Sub ||
            arithmetic.op === BinaryOperator.Add)
        ) {
          const differentSigns = new BinaryOpExpression(
            BinaryOperator.Xor,
            arithmetic.left,
            arithmetic.right,
          );
          return signBit(
            new BinaryOpExpression(
              BinaryOperator.And,
              arithmetic.op === BinaryOperator.Sub
                ? differentSigns
                : new UnaryOpExpression(
                  UnaryOperator.BitwiseNot,
                  differentSigns,
                ),
              new BinaryOpExpression(
                BinaryOperator.Xor,
                arithmetic.left,
                arithmetic,
              ),
            ),
          );
        }
        if (
          arithmetic instanceof BinaryOpExpression &&
          (arithmetic.op === BinaryOperator.Sub ||
            arithmetic.op === BinaryOperator.Add)
        ) {
          // Keep the operation the flag describes: `adds x8, x9, 4` is
          // ESIL `4,-1,*,x9,==,...,$o`, the overflow of `x9 + 4`.
          return new ConversionExpression(
            "OVERFLOW",
            this.overflowOperation(arithmetic),
          );
        }
        return this.makeReg("overflow");
      case "p": // parity of the low byte of the last result; keep symbolic
      default:
        return this.makeReg("parity");
    }
  }

  /** `a - (-1 * k)` (r2's spelling of `adds`) as `a + k`. */
  private overflowOperation(arithmetic: BinaryOpExpression): IRExpression {
    const right = arithmetic.right;
    if (
      arithmetic.op === BinaryOperator.Sub &&
      right instanceof BinaryOpExpression && right.op === BinaryOperator.Mul
    ) {
      const minusOne = (value: IRExpression) =>
        value instanceof ConstantExpression &&
        BigInt.asIntN(64, BigInt(value.constant.value)) === -1n;
      const addend = minusOne(right.left)
        ? right.right
        : minusOne(right.right)
        ? right.left
        : undefined;
      if (addend) {
        return new BinaryOpExpression(
          BinaryOperator.Add,
          arithmetic.left,
          addend,
          arithmetic.integer,
        );
      }
    }
    return arithmetic;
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
      } else if (token === "}") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
        // Preserve a nested block's terminator for its recursive parser.
        current.push(token);
      } else if (token === "}{") {
        if (depth === 1) current = elseTokens;
        else current.push(token);
      } else {
        current.push(token);
      }
      i++;
    }

    // r2's evaluator does not require a final `}` when a conditional runs to
    // the end of the ESIL string: the parse ends with the current skip depth.
    // Several architecture plugins intentionally emit this form (notably
    // nested ARM64 pstate updates), so EOF is an implicit block terminator.
    // Explicit nested terminators above are still retained and parsed.

    return { thenTokens, elseTokens, next: i };
  }

  private captureState(): ParserState {
    return {
      lastResult: this.lastResult,
      lastResultUnknown: this.lastResultUnknown,
      stopped: this.stopped,
      esilTemps: new Map(this.esilTemps),
      unknownTemps: new Set(this.unknownTemps),
    };
  }

  private restoreState(state: ParserState): void {
    this.lastResult = state.lastResult;
    this.lastResultUnknown = state.lastResultUnknown;
    this.stopped = state.stopped;
    this.esilTemps = new Map(state.esilTemps);
    this.unknownTemps = new Set(state.unknownTemps);
  }

  private parseConditionalBranch(
    tokens: string[],
    outerValues: IRExpression[],
    initialState: ParserState,
  ): ParsedConditionalBranch {
    this.restoreState(initialState);
    const stack = [...outerValues];
    this.parseTokens(tokens, stack, true);

    const effects = this.collectEffects(stack);
    const values = stack.filter((expr) => !this.isStatement(expr));
    let retainedValues = 0;
    while (
      retainedValues < outerValues.length &&
      values[retainedValues] === outerValues[retainedValues]
    ) retainedValues++;
    if (!this.stopped && values.length > retainedValues + 1) {
      this.unliftedTokens.push("?{stack-merge}");
    }
    const state = this.captureState();
    return {
      ...state,
      effects,
      value: values[retainedValues],
      retainedValues,
      wroteFlags: stack.some((expr) => this.expressionWritesFlags(expr)),
      statements: stack.filter((expr) => this.isStatement(expr)),
    };
  }

  /** `0,cf,:=,cond,?{,1,cf,:=,}` (x86 `bt`) computes one bit: `cond != 0`. */
  private conditionalBit(
    clear: IRExpression | undefined,
    cond: IRExpression,
    effects: readonly IRExpression[],
  ): AssignExpression | undefined {
    const writes = (expr: IRExpression | undefined, value: bigint) =>
      expr instanceof AssignExpression &&
        expr.dst instanceof RegisterExpression &&
        expr.dst.register.size === 1 &&
        expr.src instanceof ConstantExpression &&
        exactInteger(expr.src.constant.value) === value
        ? expr.dst
        : undefined;
    const flag = writes(clear, 0n);
    if (
      !flag || effects.length !== 1 ||
      writes(effects[0], 1n)?.register.name !== flag.register.name ||
      someIRExpression(cond, (expr) =>
        expr instanceof RegisterExpression &&
        expr.register.name === flag.register.name)
    ) return;
    return new AssignExpression(
      flag,
      this.integerBinary(
        BinaryOperator.Ne,
        cond,
        new ConstantExpression(new IRConstant(0, 64)),
      ),
    );
  }

  /** Merge only branch-local parser state that agrees on every path. */
  private mergeConditionalState(
    initial: ParserState,
    thenBranch: ParsedConditionalBranch,
    elseBranch: ParsedConditionalBranch,
  ): void {
    if (
      !thenBranch.lastResultUnknown && !elseBranch.lastResultUnknown &&
      sameIRValue(thenBranch.lastResult, elseBranch.lastResult)
    ) {
      this.lastResult = thenBranch.lastResult;
      this.lastResultUnknown = false;
    } else {
      this.lastResult = initial.lastResult;
      this.lastResultUnknown = true;
    }

    const names = new Set([
      ...thenBranch.esilTemps.keys(),
      ...elseBranch.esilTemps.keys(),
      ...thenBranch.unknownTemps,
      ...elseBranch.unknownTemps,
    ]);
    this.esilTemps = new Map(initial.esilTemps);
    this.unknownTemps = new Set(initial.unknownTemps);
    for (const name of names) {
      const whenTrue = thenBranch.esilTemps.get(name);
      const whenFalse = elseBranch.esilTemps.get(name);
      if (
        !thenBranch.unknownTemps.has(name) &&
        !elseBranch.unknownTemps.has(name) &&
        sameIRValue(whenTrue, whenFalse)
      ) {
        if (whenTrue) this.esilTemps.set(name, whenTrue);
      } else {
        this.esilTemps.delete(name);
        this.unknownTemps.add(name);
      }
    }
  }

  /**
   * Creates a proper memory reference from an address expression.
   * Handles different types of address expressions.
   */
  private createMemoryReference(
    addrExpr: IRExpression,
    size: number,
    stack: IRExpression[],
  ): IRMemoryRef {
    const fold = (expr: IRExpression): IRExpression => {
      if (!(expr instanceof BinaryOpExpression)) return expr;
      const left = fold(expr.left), right = fold(expr.right);
      const value = !expr.floating && left instanceof ConstantExpression &&
          right instanceof ConstantExpression
        ? foldIntegerBinary(
          expr.op,
          left.constant,
          right.constant,
          expr.integer,
        )
        : undefined;
      return value ? new ConstantExpression(value) : new BinaryOpExpression(
        expr.op,
        left,
        right,
        expr.integer,
        expr.floating,
      );
    };
    addrExpr = fold(addrExpr);
    const ref = (
      base?: IRRegister,
      offset = 0,
      index?: IRRegister,
      scale = 1,
    ) =>
      new IRMemoryRef(
        base,
        offset,
        index,
        scale,
        size,
        undefined,
        "bytes",
        undefined,
        {
          bits: this.registerSizes?.get(this.pcName) ?? 64,
          unit: "bytes",
        },
      );

    // A computed address is sampled at the access, before later writes
    // can change any of its inputs. Keep its exact arithmetic in the IR.
    const materialize = () => {
      const address = this.createTemporary(
        this.registerSizes?.get(this.pcName) ?? 64,
      );
      stack.push(new AssignExpression(address, addrExpr));
      return ref(address.register);
    };

    // ARM decoders wrap effective addresses to the pointer width. Keep the
    // affine address when every register fits that width; narrower masks
    // are actual address computations and must not be silently discarded.
    if (
      addrExpr instanceof BinaryOpExpression &&
      addrExpr.op === BinaryOperator.And
    ) {
      const literal = addrExpr.left instanceof ConstantExpression
        ? addrExpr.left
        : addrExpr.right instanceof ConstantExpression
        ? addrExpr.right
        : undefined;
      const value = literal === addrExpr.left ? addrExpr.right : addrExpr.left;
      const mask = literal && BigInt(literal.constant.value);
      const bits = [16, 32, 64].find((bits) =>
        mask === (1n << BigInt(bits)) - 1n
      );
      const fits = (expr: IRExpression): boolean => {
        if (expr instanceof RegisterExpression) {
          return expr.register.size <= (bits ?? 0);
        }
        if (expr instanceof ConstantExpression) return true;
        return expr instanceof BinaryOpExpression && fits(expr.left) &&
          fits(expr.right);
      };
      if (bits && fits(value)) addrExpr = value;
      else if (mask !== undefined) {
        const memory = this.createMemoryReference(value, size, stack);
        memory.addressMask = memory.addressMask === undefined
          ? mask
          : mask & BigInt(memory.addressMask);
        return memory;
      }
    }

    // Simple case: direct register (e.g., [rsp])
    if (addrExpr instanceof RegisterExpression) {
      return ref(addrExpr.register);
    }

    // Simple case: constant (e.g., [0x1000])
    if (addrExpr instanceof ConstantExpression) {
      const offset = Number(addrExpr.constant.value);
      return Number.isSafeInteger(offset)
        ? ref(undefined, offset)
        : materialize();
    }

    // Complex case: binary operation (e.g., [rsp+8])
    if (
      addrExpr instanceof BinaryOpExpression &&
      (addrExpr.op === BinaryOperator.Add || addrExpr.op === BinaryOperator.Sub)
    ) {
      const t = this.memoryTerm(addrExpr, 1);
      if (
        !t || !Number.isSafeInteger(t.offset) ||
        (t.scaled && !Number.isSafeInteger(t.scaled.scale))
      ) return materialize();
      // Segment + base + index can still fit a single IRMemoryRef when
      // any two terms are the same register.
      if (!t.scaled && t.regs.length === 3) {
        for (let i = 0; i < 3; i++) {
          const index = t.regs[(i + 1) % 3];
          if (index.name === t.regs[(i + 2) % 3].name) {
            return ref(t.regs[i], t.offset, index, 2);
          }
        }
      }
      if (t.regs.length > (t.scaled ? 1 : 2)) return materialize();
      const base = t.regs[0];
      const index = t.scaled?.index || t.regs[1];
      const scale = t.scaled?.scale ?? 1;

      const memory = ref(base, t.offset, index, scale);
      if (t.scaled?.signedBits) memory.indexSignedBits = t.scaled.signedBits;
      return memory;
    }

    // Unsupported computations must not turn into a fabricated zero address.
    throw Error(`Unsupported memory address: ${addrExpr}`);
  }

  private memoryTerm(
    expr: IRExpression,
    sign: 1 | -1,
  ): {
    regs: IRRegister[];
    offset: number;
    scaled?: { index: IRRegister; scale: number; signedBits?: number };
  } | undefined {
    if (expr instanceof RegisterExpression) {
      if (sign < 0) return undefined;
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
      if (!left || !right || left.scaled && right.scaled) return undefined;
      return {
        regs: [...left.regs, ...right.regs],
        offset: left.offset + right.offset,
        scaled: left.scaled || right.scaled,
      };
    }

    // Scaled index register in either operand order: ESIL "rdi,4,*" pops
    // the constant first, so x86 "[rsp + rdi*4]" arrives as (4 * rdi).
    if (expr instanceof BinaryOpExpression && expr.op === BinaryOperator.Mul) {
      const [reg, num] = expr.left instanceof RegisterExpression
        ? [expr.left, expr.right]
        : [expr.right, expr.left];
      if (
        reg instanceof RegisterExpression && num instanceof ConstantExpression
      ) {
        return {
          regs: [],
          offset: 0,
          scaled: {
            index: reg.register,
            scale: Number(num.constant.value) * sign,
          },
        };
      }
    }

    // AArch64 SXTW extends the index before shifting. Keeping the
    // extension on the index also covers an unscaled negative offset.
    if (
      expr instanceof BinaryOpExpression &&
      expr.op === BinaryOperator.SignExt &&
      expr.left instanceof RegisterExpression &&
      expr.right instanceof ConstantExpression
    ) {
      const signedBits = Number(expr.right.constant.value);
      if (
        ![8, 16, 32, 64].includes(signedBits) ||
        signedBits > expr.left.register.size
      ) return;
      return {
        regs: [],
        offset: 0,
        scaled: { index: expr.left.register, scale: sign, signedBits },
      };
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
      if (
        shift === undefined || !Number.isInteger(shift) || shift < 0 ||
        shift >= 32
      ) return;
      if (
        expr.left instanceof BinaryOpExpression &&
        expr.left.op === BinaryOperator.SignExt
      ) {
        const term = this.memoryTerm(expr.left, sign);
        if (term?.scaled) term.scaled.scale *= 2 ** shift;
        return term;
      }
      if (index) {
        return {
          regs: [],
          offset: 0,
          scaled: { index, scale: 2 ** shift * sign },
        };
      }
    }

    return undefined;
  }
}
