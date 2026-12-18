// test/esil-parser-test.ts
// -----------------------------------------------------------------------------
// Tests for the ESIL parser implementation
// -----------------------------------------------------------------------------

import { EsilParser } from "../src/r2/esil.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

let failures = 0;

// Simple test runner
function test(name: string, fn: () => boolean): void {
  try {
    const result = fn();
    console.log(`${result ? "PASS" : "FAIL"} ${name}`);
    if (!result) failures++;
  } catch (err) {
    failures++;
    console.error(`FAIL ${name} (error): ${err}`);
  }
}

// Helper to check if expressions match expected structure
function assertExpr(expr: any, expected: any): boolean {
  if (!expr) {
    console.error("  Expected expression but got undefined");
    return false;
  }

  if (expr.constructor.name !== expected.constructor.name) {
    console.error(
      `  Expected ${expected.constructor.name} but got ${expr.constructor.name}`,
    );
    return false;
  }

  // Check specific properties based on expression type
  if (expr instanceof ConstantExpression) {
    return expr.constant.value === expected.constant.value;
  } else if (expr instanceof RegisterExpression) {
    return expr.register.name === expected.register.name;
  } else if (expr instanceof BinaryOpExpression) {
    return expr.op === expected.op &&
      assertExpr(expr.left, expected.left) &&
      assertExpr(expr.right, expected.right);
  } else if (expr instanceof AssignExpression) {
    return assertExpr(expr.src, expected.src);
  } else if (expr instanceof MemoryExpression) {
    // Memory expression checks can be added here
    return true;
  } else if (expr instanceof UnaryOpExpression) {
    return expr.op === expected.op &&
      assertExpr(expr.operand, expected.operand);
  }

  return true;
}

function runTests(): void {
  console.log("ESIL Parser Tests");
  console.log("================");

  const parser = new EsilParser();

  // Simple assignment test
  test("Simple assignment", () => {
    const expr = parser.parse("42,rax,=");
    return assertExpr(
      expr,
      new AssignExpression(
        new RegisterExpression({ name: "rax", size: 64 }),
        new ConstantExpression({ value: 42, size: 64 }),
      ),
    );
  });

  // Binary operation test: r2 pops dst first, so "rax,rbx,+" is rbx + rax
  test("Binary operation", () => {
    const expr = parser.parse("rax,rbx,+");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Add,
        new RegisterExpression({ name: "rbx", size: 64 }),
        new RegisterExpression({ name: "rax", size: 64 }),
      ),
    );
  });

  // Non-commutative operand order: "src,dst,-" computes dst - src
  test("Subtraction operand order", () => {
    const expr = parser.parse("rax,rbx,-");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Sub,
        new RegisterExpression({ name: "rbx", size: 64 }),
        new RegisterExpression({ name: "rax", size: 64 }),
      ),
    );
  });

  // Floating-point arithmetic: "d1,d0,F/" computes d0 / d1 (dst / src).
  test("Float division operand order", () => {
    const expr = parser.parse("d1,d0,F/");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Div,
        new RegisterExpression({ name: "d0", size: 64 }),
        new RegisterExpression({ name: "d1", size: 64 }),
      ),
    );
  });

  // Float multiply lifts to Mul.
  test("Float multiply", () => {
    const expr = parser.parse("d2,d0,F*");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Mul,
        new RegisterExpression({ name: "d0", size: 64 }),
        new RegisterExpression({ name: "d2", size: 64 }),
      ),
    );
  });

  // Size-carrying conversions must remain explicit until the IR models their
  // exact precision and signedness.
  test("Float conversion remains explicit", () => {
    const expr = parser.parse("64,d0,F2D");
    return expr instanceof ConversionExpression &&
      expr.operation === "F2D" &&
      expr.value instanceof RegisterExpression &&
      expr.value.register.name === "d0" &&
      expr.size instanceof ConstantExpression &&
      expr.size.constant.value === 64;
  });

  // The whole float chain lifts with no unlifted tokens.
  test("Float chain has no unlifted tokens", () => {
    const expr = parser.parse("32,64,d0,F2D,64,d2,F2D,F*,D2F,d0,=");
    return expr instanceof AssignExpression &&
      expr.src instanceof ConversionExpression &&
      expr.src.operation === "D2F" &&
      parser.unliftedTokens.length === 0;
  });

  // Memory load test
  test("Memory load", () => {
    const expr = parser.parse("rax,[8]");
    return expr instanceof MemoryExpression;
  });

  // Memory store test
  test("Memory store", () => {
    const expr = parser.parse("42,rax,=[8]");
    return expr instanceof AssignExpression;
  });

  // Complex memory addressing test
  test("Complex memory addressing", () => {
    const expr = parser.parse("8,rsp,+,[8]");
    return expr instanceof MemoryExpression;
  });

  test("Signed index extends before scaling and preserves the base", () => {
    const sized = new EsilParser(new Map([["x9", 64], ["w8", 32]]));
    const load = sized.parse("3,32,w8,~,<<,x9,+,[8]");
    const plain = sized.parse("3,w8,<<,x9,+,[8]");
    const unscaled = sized.parse("32,w8,~,x9,+,[1]");
    return load instanceof MemoryExpression &&
      load.memref.indexSignedBits === 32 &&
      load.memref.index?.name === "w8" && load.memref.base?.name === "x9" &&
      load.memref.scale === 8 && plain instanceof MemoryExpression &&
      plain.memref.indexSignedBits === undefined &&
      unscaled instanceof MemoryExpression && unscaled.memref.scale === 1 &&
      unscaled.memref.indexSignedBits === 32;
  });

  // Unary operation test
  test("Unary operation", () => {
    const expr = parser.parse("rax,!");
    return assertExpr(
      expr,
      new UnaryOpExpression(
        UnaryOperator.LogicalNot,
        new RegisterExpression({ name: "rax", size: 64 }),
      ),
    );
  });

  // Conditional block test
  test("Conditional block", () => {
    const expr = parser.parse("zf,?{,42,rax,=,}");
    if (!(expr instanceof ConditionalEffectExpression)) return false;
    const effect = expr.whenTrue[0];
    return expr.condition instanceof RegisterExpression &&
      expr.condition.register.name === "zf" &&
      effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      effect.dst.register.name === "rax" &&
      effect.src instanceof ConstantExpression &&
      effect.src.constant.value === 42 &&
      expr.whenFalse.length === 0;
  });

  test("Conditional block with else", () => {
    const expr = parser.parse("zf,?{,1,rax,=,}{,2,rax,=,}");
    if (!(expr instanceof ConditionalEffectExpression)) return false;
    const whenTrue = expr.whenTrue[0] as AssignExpression;
    const whenFalse = expr.whenFalse[0] as AssignExpression;
    return whenTrue instanceof AssignExpression &&
      whenTrue.src instanceof ConstantExpression &&
      whenTrue.src.constant.value === 1 &&
      whenFalse instanceof AssignExpression &&
      whenFalse.src instanceof ConstantExpression &&
      whenFalse.src.constant.value === 2;
  });

  test("Conditional temporaries require matching load widths", () => {
    const lift = (width: number) =>
      parser.liftAll(
        `zf,?{,rax,[1],tmp,=,}{,rax,[${width}],tmp,=,},tmp,rbx,=`,
      );
    return lift(8).unliftedTokens.includes("conditional-temp:tmp") &&
      lift(1).flagResult?.integer?.bits === 8;
  });

  test("Conditional flags cannot use one arm's load width", () => {
    const lift = parser.liftAll(
      "zf,?{,rax,[1],rbx,=,}{,rax,[8],rbx,=,},$z,zf,:=",
    );
    return lift.unliftedTokens.includes("conditional-flag-state:$z");
  });

  test("Conditional preserves every effect in both branches", () => {
    const expr = parser.parse(
      "zf,?{,1,rax,=,2,rbx,=,}{,3,rax,=,4,rbx,=,}",
    );
    return expr instanceof ConditionalEffectExpression &&
      expr.whenTrue.length === 2 && expr.whenFalse.length === 2;
  });

  test("Nested conditional blocks remain nested", () => {
    const expr = parser.parse(
      "zf,?{,cf,?{,1,rax,=,}{,2,rax,=,},}{,3,rax,=,}",
    );
    return expr instanceof ConditionalEffectExpression &&
      expr.whenTrue[0] instanceof ConditionalEffectExpression &&
      expr.whenFalse[0] instanceof AssignExpression;
  });

  test("End of ESIL implicitly closes a conditional", () => {
    const expr = parser.parse("zf,?{,cf,?{,}{,1,rax,=,}");
    return expr instanceof ConditionalEffectExpression &&
      expr.whenTrue[0] instanceof ConditionalEffectExpression;
  });

  test("Value-producing conditional becomes a ternary", () => {
    const expr = parser.parse("zf,?{,1,}{,2,}");
    return expr instanceof ConditionalExpression &&
      expr.whenTrue instanceof ConstantExpression &&
      expr.whenTrue.constant.value === 1 &&
      expr.whenFalse instanceof ConstantExpression &&
      expr.whenFalse.constant.value === 2;
  });

  // Nested expressions test: "1,rax,+,rbx,*" is rbx * (rax + 1)
  test("Nested expressions", () => {
    const expr = parser.parse("1,rax,+,rbx,*");
    return expr instanceof BinaryOpExpression &&
      expr.op === BinaryOperator.Mul &&
      expr.left instanceof RegisterExpression &&
      expr.right instanceof BinaryOpExpression;
  });

  // Multiple operations test
  test("Multiple operations", () => {
    const expr = parser.parse("1,rax,+,8,*,rbx,=");
    return expr instanceof AssignExpression;
  });

  test("DUP duplicates stack top", () => {
    const expr = parser.parse("rax,DUP,+");
    return expr instanceof BinaryOpExpression &&
      expr.left instanceof RegisterExpression &&
      expr.right instanceof RegisterExpression &&
      expr.left.register.name === expr.right.register.name;
  });

  // Memory store operand order: "value,addr,=[n]" stores value at addr
  test("Memory store operand order", () => {
    const expr = parser.parse("42,rax,=[8]") as AssignExpression;
    if (!(expr instanceof AssignExpression)) return false;
    const dst = expr.dst as any;
    return dst instanceof MemoryExpression &&
      dst.memref.base?.name === "rax" &&
      assertExpr(expr.src, new ConstantExpression({ value: 42, size: 64 }));
  });

  test("Memory compound assignment", () => {
    const expr = parser.parse("edx,eax,+=[4]") as AssignExpression;
    if (!(expr instanceof AssignExpression)) return false;
    return expr.dst instanceof MemoryExpression &&
      expr.dst.memref.base?.name === "eax" &&
      expr.src instanceof BinaryOpExpression &&
      expr.src.op === BinaryOperator.Add &&
      expr.src.left instanceof MemoryExpression &&
      expr.src.right instanceof RegisterExpression &&
      expr.src.right.register.name === "edx" &&
      parser.unliftedTokens.length === 0;
  });

  test("Memory increment assignment", () => {
    const expr = parser.parse("eax,++=[4]") as AssignExpression;
    if (!(expr instanceof AssignExpression)) return false;
    return expr.dst instanceof MemoryExpression &&
      expr.src instanceof BinaryOpExpression &&
      expr.src.op === BinaryOperator.Add &&
      expr.src.right instanceof ConstantExpression &&
      expr.src.right.constant.value === 1 &&
      parser.unliftedTokens.length === 0;
  });

  // Sign-extend: real x86-64 `movsx rax, bl` -> "8,bl,~,rax,="
  test("SIGNEXT ~ from movsx", () => {
    const expr = parser.parse("8,bl,~,rax,=");
    return expr instanceof AssignExpression &&
      assertExpr(
        expr.src,
        new BinaryOpExpression(
          BinaryOperator.SignExt,
          new RegisterExpression({ name: "bl", size: 64 }),
          new ConstantExpression({ value: 8, size: 64 }),
        ),
      );
  });

  // Sign-extend: real arm64 `ldrsw x0, [x1]` ESIL
  test("SIGNEXT ~ from ldrsw", () => {
    const expr = parser.parse("32,0,x1,+,DUP,tmp,=,[4],~,x0,=");
    if (!(expr instanceof AssignExpression)) return false;
    const src = expr.src as any;
    return src instanceof BinaryOpExpression &&
      src.op === BinaryOperator.SignExt &&
      src.left instanceof MemoryExpression &&
      src.right instanceof ConstantExpression &&
      src.right.constant.value === 32;
  });

  // Flag ops must not corrupt the stack: real x86-64 `cmp eax, 3` ESIL.
  // `==` pushes nothing; $z pops nothing; $s/$b/$o pop their bit index.
  test("cmp flag ops keep stack shape", () => {
    const expr = parser.parse(
      "3,eax,==,$z,zf,:=,32,$b,cf,:=,$p,pf,:=,31,$s,sf,:=," +
        "3,0x80000000,-,!,31,$o,^,of,:=,3,$b,af,:=",
    );
    return expr instanceof AssignExpression &&
      parser.unliftedTokens.length === 0;
  });

  // $z after == synthesizes an equality from the compared operands
  test("$z after == synthesizes equality", () => {
    const expr = parser.parse("3,eax,==,$z,zf,:=") as AssignExpression;
    return expr instanceof AssignExpression &&
      assertExpr(
        expr.src,
        new BinaryOpExpression(
          BinaryOperator.Eq,
          new RegisterExpression({ name: "eax", size: 64 }),
          new ConstantExpression({ value: 3, size: 64 }),
        ),
      );
  });

  // Real arm64 `cmp x0, x1` ESIL parses cleanly
  test("arm64 cmp flag ops", () => {
    const expr = parser.parse(
      "x1,x0,==,$z,zf,:=,63,$s,nf,:=,64,$b,!,cf,:=," +
        "63,x1,x0,^,x1,x0,-,x0,^,&,>>,vf,:=",
    );
    return expr instanceof AssignExpression &&
      parser.unliftedTokens.length === 0;
  });

  // Suffixed flag forms parse without stack damage
  test("suffixed $c7/$b0 forms", () => {
    const expr = parser.parse("$c7,cf,:=,$b0,bf,:=");
    return expr instanceof AssignExpression &&
      parser.unliftedTokens.length === 0;
  });

  // Signed division: "rbx,rax,~/" computes (int64_t)rax / (int64_t)rbx
  test("Signed division ~/", () => {
    const expr = parser.parse("rbx,rax,~/");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.SDiv,
        new RegisterExpression({ name: "rax", size: 64 }),
        new RegisterExpression({ name: "rbx", size: 64 }),
      ),
    );
  });

  // Signed modulo
  test("Signed modulo ~%", () => {
    const expr = parser.parse("rbx,rax,~%");
    return expr instanceof BinaryOpExpression &&
      expr.op === BinaryOperator.SMod;
  });

  // Arithmetic shift right: real x86 `sar` uses "5,eax,ASR"
  test("ASR arithmetic shift", () => {
    const expr = parser.parse("5,eax,ASR");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Sar,
        new RegisterExpression({ name: "eax", size: 64 }),
        new ConstantExpression({ value: 5, size: 64 }),
      ),
    );
  });

  // Rotate: real x86 `ror eax, 3` -> "3,eax,ROR,eax,="
  test("ROR rotate", () => {
    const expr = parser.parse("3,eax,ROR,eax,=") as AssignExpression;
    return expr instanceof AssignExpression &&
      assertExpr(
        expr.src,
        new BinaryOpExpression(
          BinaryOperator.RotR,
          new RegisterExpression({ name: "eax", size: 64 }),
          new ConstantExpression({ value: 3, size: 64 }),
        ),
      );
  });

  // SWAP exchanges the top two stack entries: "1,2,SWAP,-" is 1 - 2
  test("SWAP stack shape", () => {
    const expr = parser.parse("1,2,SWAP,-");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Sub,
        new ConstantExpression({ value: 1, size: 64 }),
        new ConstantExpression({ value: 2, size: 64 }),
      ),
    );
  });

  // Binary op-assign order: "3,eax,-=" is eax = eax - 3
  test("Op-assign operand order", () => {
    const expr = parser.parse("3,eax,-=") as AssignExpression;
    return expr instanceof AssignExpression &&
      assertExpr(
        expr.src,
        new BinaryOpExpression(
          BinaryOperator.Sub,
          new RegisterExpression({ name: "eax", size: 64 }),
          new ConstantExpression({ value: 3, size: 64 }),
        ),
      );
  });

  // "!=" is negate-in-place, not not-equal: "cf,!=" -> cf = !cf
  test("!= negate-assign", () => {
    const expr = parser.parse("cf,!=") as AssignExpression;
    return expr instanceof AssignExpression &&
      assertExpr(
        expr.src,
        new UnaryOpExpression(
          UnaryOperator.LogicalNot,
          new RegisterExpression({ name: "cf", size: 64 }),
        ),
      );
  });

  // NUM is an IR-level identity; CLEAR empties the stack
  test("NUM and CLEAR", () => {
    const num = parser.parse("7,NUM");
    const cleared = parser.parse("1,2,3,CLEAR");
    return num instanceof ConstantExpression && cleared === undefined;
  });

  // Register width lookup from the register profile
  test("Register width lookup", () => {
    const sized = new EsilParser(new Map([["eax", 32], ["rax", 64]]));
    const expr = sized.parse("eax") as RegisterExpression;
    return expr instanceof RegisterExpression && expr.register.size === 32;
  });

  // Unknown tokens quarantine understood fragments instead of letting a
  // partial assignment masquerade as complete instruction semantics.
  test("Unlifted token produces an authoritative unknown effect", () => {
    const lift = parser.liftAll("1,rax,=,=[*]");
    const found = lift.unliftedTokens.includes("=[*]");
    const opaque = lift.effects[0] instanceof UnknownEffectExpression;
    const diagnostic = lift.partialEffects[0] instanceof AssignExpression;
    parser.parse("1,rax,=");
    return !lift.complete && found && opaque && diagnostic &&
      parser.unliftedTokens.length === 0;
  });

  // GOTO consumes its target and is reported as unlifted
  test("GOTO reported as unlifted", () => {
    const expr = parser.parse("0,GOTO");
    return expr instanceof UnknownEffectExpression &&
      parser.unliftedTokens.includes("GOTO");
  });

  test("Malformed conditional produces an explicit parse failure", () => {
    const lift = parser.liftAll("?{,1,rax,=,}");
    return !lift.complete &&
      lift.effects[0] instanceof UnknownEffectExpression &&
      lift.unliftedTokens.includes("<parse-error>") &&
      lift.diagnostic?.includes("missing condition") === true;
  });

  // Real arm64 "ldp w8, w9, [x0]" ESIL carries TWO loads in one string;
  // parseAll must expose both assignments in program order.
  test("parseAll returns both ldp assignments", () => {
    const all = parser.parseAll("0,x0,+,[4],w8,=,4,0,x0,+,+,[4],w9,=");
    if (all.length !== 2) return false;
    const [first, second] = all as AssignExpression[];
    return first instanceof AssignExpression &&
      second instanceof AssignExpression &&
      (first.dst as RegisterExpression).register.name === "w8" &&
      (second.dst as RegisterExpression).register.name === "w9";
  });

  // Nested additive address trees must keep the base register: the second
  // ldp load address is ((0 + x0) + 4) -> base=x0, offset=4, not *(4).
  test("ldp second load keeps base register", () => {
    const all = parser.parseAll("0,x0,+,[4],w8,=,4,0,x0,+,+,[4],w9,=");
    const second = all[1] as AssignExpression;
    const mem = second.src as MemoryExpression;
    return mem instanceof MemoryExpression &&
      mem.memref.base?.name === "x0" &&
      mem.memref.offset === 4;
  });

  // Real arm64 "stp x21, x22, [sp]" ESIL is two stores; both must
  // survive with correct slot offsets (sp+0 and sp+8).
  test("parseAll returns both stp stores", () => {
    const all = parser.parseAll("x21,sp,0,+,=[8],x22,sp,0,+,8,+,=[8]");
    if (all.length !== 2) return false;
    const [first, second] = all as AssignExpression[];
    const m0 = first.dst as MemoryExpression;
    const m1 = second.dst as MemoryExpression;
    return m0 instanceof MemoryExpression &&
      m0.memref.base?.name === "sp" && m0.memref.offset === 0 &&
      (first.src as RegisterExpression).register.name === "x21" &&
      m1 instanceof MemoryExpression &&
      m1.memref.base?.name === "sp" && m1.memref.offset === 8 &&
      (second.src as RegisterExpression).register.name === "x22";
  });

  // Epilogue "ldp x29, x30, [var_30h]": address (8 + (48 + sp)) must
  // fold to base=sp offset=56 rather than dropping the register.
  test("nested add address folds regs and offsets", () => {
    const all = parser.parseAll("8,48,sp,+,+,[8],lr,=");
    const assign = all[0] as AssignExpression;
    const mem = assign.src as MemoryExpression;
    return mem instanceof MemoryExpression &&
      mem.memref.base?.name === "sp" &&
      mem.memref.offset === 56;
  });

  // parse() keeps its historical contract: the LAST non-flag assignment.
  test("parse returns last assignment of multi-effect string", () => {
    const expr = parser.parse(
      "0,x0,+,[4],w8,=,4,0,x0,+,+,[4],w9,=",
    ) as AssignExpression;
    return expr instanceof AssignExpression &&
      (expr.dst as RegisterExpression).register.name === "w9";
  });

  if (failures > 0) {
    throw new Error(`${failures} ESIL parser tests failed`);
  }
}

// Run the tests
runTests();
