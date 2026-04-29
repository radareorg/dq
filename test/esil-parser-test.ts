// test/esil-parser-test.ts
// -----------------------------------------------------------------------------
// Tests for the ESIL parser implementation
// -----------------------------------------------------------------------------

import { EsilParser } from "../src/r2/esil.js";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../src/ir/IR.js";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.js";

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

  // Binary operation test
  test("Binary operation", () => {
    const expr = parser.parse("rax,rbx,+");
    return assertExpr(
      expr,
      new BinaryOpExpression(
        BinaryOperator.Add,
        new RegisterExpression({ name: "rax", size: 64 }),
        new RegisterExpression({ name: "rbx", size: 64 }),
      ),
    );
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
    return expr instanceof AssignExpression;
  });

  test("Conditional block with else", () => {
    const expr = parser.parse("zf,?{,1,rax,=,}{,2,rax,=,}");
    return expr instanceof AssignExpression;
  });

  // Nested expressions test
  test("Nested expressions", () => {
    const expr = parser.parse("1,rax,+,rbx,*");
    return expr instanceof BinaryOpExpression &&
      expr.op === BinaryOperator.Mul &&
      expr.left instanceof BinaryOpExpression;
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

  if (failures > 0) {
    throw new Error(`${failures} ESIL parser tests failed`);
  }
}

// Run the tests
runTests();
