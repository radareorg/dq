// Focused rendering checks for semantic JNI dispatch calls.

import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 0];
const generator = new CCodeGenerator();

function render(call: CallExpr): string {
  return generator.generateStatement(new ExprStmtNode(range, call), 0);
}

assert(
  "JNIEnv dispatch uses the source-level C interface table spelling",
  render(
    new CallExpr(range, "JNIEnv.NewStringUTF", [
      new VarRefExpr(range, "env"),
      new ConstExpr(range, "test"),
    ]),
  ) === '(*env)->NewStringUTF(env, "test");',
);

assert(
  "JavaVM dispatch keeps its explicit VM ABI argument",
  render(
    new CallExpr(range, "JavaVM.GetEnv", [
      new VarRefExpr(range, "vm"),
      new VarRefExpr(range, "penv"),
      new VarRefExpr(range, "JNI_VERSION_1_6"),
    ]),
  ) === "(*vm)->GetEnv(vm, penv, JNI_VERSION_1_6);",
);

assert(
  "ordinary direct calls retain the generic C renderer",
  render(new CallExpr(range, "puts", [new ConstExpr(range, "ok")])) ===
    'puts("ok");',
);
