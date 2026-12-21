import {
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  type FunctionNode,
  GotoNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableWrite } from "../ast/AstTraversal.ts";
import type { Contract } from "./Contract.ts";
import type { ReadFlow } from "./ReadFlow.ts";
import { astCase } from "./EarlyReturns.ts";

// Lower the decompiler's statements independently of the instruction decoder.
// Every memory reference gets the next read index, even on an alias.
export function flowContract(ast: FunctionNode): Contract | undefined {
  const steps: ReadFlow["steps"] = [];
  const values = new Map<string, string>(),
    predicates = new Map<string, string>();
  for (const p of ast.signature.parameters) {
    if (
      typeof p.storage !== "string" || !/^x[0-7]$/.test(p.storage) ||
      p.type.size !== 64 || values.has(p.name)
    ) return;
    values.set(p.name, p.storage);
  }
  function lower(n: AstNode): string | undefined {
    if (n instanceof VarRefExpr) return values.get(n.name);
    if (
      n instanceof ConstExpr && !n.literalKind && typeof n.value === "number" &&
      Number.isSafeInteger(n.value)
    ) return String(n.value);
    if (
      n instanceof BinaryExpr && n.op === "+" && !n.floating &&
      n.typeInfo?.size === 64 &&
      (!n.typeInfo.isPointer || n.typeInfo.underlyingType?.size === 8)
    ) {
      const a = lower(n.left), b = lower(n.right);
      if (a && b && a.length + b.length < 1024) {
        return "(" + a + " + " + b + ")";
      }
    }
    if (n instanceof ConditionalExpr && n.condition instanceof VarRefExpr) {
      const test = predicates.get(n.condition.name),
        yes = lower(n.whenTrue),
        no = lower(n.whenFalse);
      if (test && yes && no && test.length + yes.length + no.length < 1024) {
        return `((${test}) ? ${yes} : ${no})`;
      }
    }
  }
  let reads = 0, returns = 0;
  let dispatch = false;
  const body = ast.body.statements;
  if (body.length > 80) return;
  for (const [index, node] of body.entries()) {
    if (node instanceof IfNode) {
      const [jump] = node.thenBlock.statements;
      if (jump instanceof GotoNode) {
        const c = node.condition;
        if (
          node.elseBlock || node.thenBlock.statements.length !== 1 ||
          !(c instanceof BinaryExpr) || c.floating || c.floatCompareBits ||
          !["==", "!="].includes(c.op) || !(c.left instanceof VarRefExpr) ||
          !/^w([0-9]|[12][0-9]|30)$/.test(c.left.name) ||
          !(c.right instanceof ConstExpr) || Number(c.right.value) !== 0
        ) return;
        const left = lower(c.left);
        if (!left) return;
        steps.push({
          when: "(" + left + " & 0xffffffff) " + c.op + " 0",
          tail: { target: "0x" + jump.target.toString(16), args: [] },
        });
        dispatch = true;
        continue;
      }
      const item = astCase(ast, index);
      if (!item) return;
      const { left: a, op, right: b } = item;
      const left = values.get(a), right = values.get(b);
      if (!left || !right) return;
      steps.push({ when: left + " " + op + " " + right, w0: item.w0 });
      returns++;
    } else if (
      node instanceof GotoNode && node === body.at(-1) && dispatch && reads
    ) {
      return {
        arch: "aarch64",
        bits: 64,
        flow: {
          steps,
          tail: { target: "0x" + node.target.toString(16), args: [] },
        },
      };
    } else if (node instanceof ReturnNode) {
      const call = node.expr;
      if (
        !reads || !returns || node !== body.at(-1) ||
        !(call instanceof CallExpr) || call.callKind !== "b" || call.callee ||
        call.targetAddr === undefined || !call.args.length ||
        call.args.length > 8 || call.argumentStorage?.some((reg, i) =>
          reg !== "x" + i
        )
      ) return;
      const args: string[] = [];
      for (const arg of call.args) {
        const value = lower(arg);
        if (!value) return;
        args.push(value);
      }
      return {
        arch: "aarch64",
        bits: 64,
        flow: {
          steps,
          tail: { target: "0x" + call.targetAddr.toString(16), args },
        },
      };
    } else {
      const write = variableWrite(node);
      if (!write?.value || predicates.has(write.name)) return;
      const { name, value } = write;
      if (value instanceof MemExpr) {
        const bits = value.typeInfo?.size;
        if (bits !== 64 && bits !== 32) return;
        const address = value.expr;
        const read = address instanceof VarRefExpr &&
            /^(?:global\.)?0x[0-9a-f]+$/i.test(address.name)
          ? address.name.replace(/^global\./, "")
          : lower(address);
        if (!read || reads >= 16) return;
        steps.push({ read, bits });
        values.set(name, "m" + reads++);
      } else if (
        value instanceof BinaryExpr && value.op === "|" && !value.floating &&
        /^w[0-9]+$/.test(name)
      ) {
        const a = lower(value.left), b = lower(value.right);
        if (!a || !b || a.length + b.length > 1024) return;
        values.set(name, "((" + a + " | " + b + ") & 0xffffffff)");
      } else if (
        node instanceof VariableDeclNode && node.typeInfo.name === "bool" &&
        value instanceof BinaryExpr && value.op === "==" && !value.floating
      ) {
        const lhs = lower(value.left), rhs = lower(value.right);
        if (!lhs || !/^m\d+$/.test(lhs) || rhs !== "0" || values.has(name)) {
          return;
        }
        const source = steps.filter((s) => "read" in s)[Number(lhs.slice(1))];
        if (!source || !("bits" in source) || source.bits !== 32) return;
        predicates.set(name, lhs + " == 0");
      } else {
        const text = lower(value);
        if (!text) return;
        values.set(name, text);
      }
    }
  }
}
