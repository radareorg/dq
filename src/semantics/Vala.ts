import { rewriteExpressions, walkAst } from "../ast/AstTraversal.ts";
import {
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  MemberAccessExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { normalizeRuntimeSymbolName } from "./RuntimeSymbol.ts";
import {
  type ValaBindings,
  valaBuiltinTypeName,
  valaCTypeIdentity,
} from "./ValaBindings.ts";

export function valaStringType(type: unknown): boolean {
  return /^string\??$/.test(String((type as any)?.name ?? type ?? ""));
}
function charPointer(type: unknown): boolean {
  return /^(?:gchar|char)\*$/.test(
    valaCTypeIdentity(String((type as any)?.name ?? type ?? "")),
  );
}
const zero = (value: ExprNode): boolean =>
  value instanceof ConstExpr &&
  (value.value === 0 || (value.value as unknown) === 0n);

/** Source operations whose GLib ABI roles are explicit; no C-name prefix inference. */
export function recoverValaSemantics(
  fn: FunctionNode,
  bindings?: ValaBindings,
  pointerBits = 64,
): void {
  const nullableString = new TypeInfo("string?", pointerBits, true);
  const stringReads = new Set<VarRefExpr>();
  const shadowed = new Set<string>();
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode) shadowed.add(node.name);
  });
  const originalParameterTypes = new Map(
    fn.signature.parameters.filter((parameter) => !shadowed.has(parameter.name))
      .map((
        parameter,
      ) => [parameter.name, parameter.type]),
  );
  const asString = (value: ExprNode, nullable = true): ExprNode => {
    const stringType = nullable
      ? nullableString
      : new TypeInfo("string", pointerBits, true);
    if (
      value instanceof ConstExpr && typeof value.value === "string" ||
      valaStringType(value.typeInfo) &&
        (nullable || value.typeInfo?.name === "string")
    ) return value;
    if (
      zero(value) ||
      value instanceof VarRefExpr && /^(?:NULL|null)$/.test(value.name)
    ) return new VarRefExpr(value.addrRange, "null", nullableString);
    if (
      value instanceof VarRefExpr &&
      charPointer(originalParameterTypes.get(value.name))
    ) stringReads.add(value);
    return new CastExpr(value.addrRange, stringType as any, value);
  };
  rewriteExpressions(fn.body, (node) => {
    if (
      node instanceof BinaryExpr &&
      [BinaryOperator.Eq, BinaryOperator.Ne].includes(node.op)
    ) {
      const call = zero(node.right) && node.left instanceof CallExpr
        ? node.left
        : zero(node.left) && node.right instanceof CallExpr
        ? node.right
        : undefined;
      if (
        call && !call.callee && !call.receiver && !call.constructorCall &&
        normalizeRuntimeSymbolName(call.func) === "g_strcmp0" &&
        call.args.length === 2
      ) {
        return new BinaryExpr(
          node.addrRange,
          node.op,
          asString(call.args[0]),
          asString(call.args[1]),
          TypeInfo.boolean(),
        );
      }
    }
    if (
      !(node instanceof CallExpr) || node.callee || node.receiver ||
      node.constructorCall
    ) return node;
    const binding = bindings?.methods.get(
      normalizeRuntimeSymbolName(node.func),
    );
    if (
      !binding || node.args.length !== binding.parameters.length + 1 ||
      binding.instanceIndex !== 0
    ) return node;
    const receiver = node.args[0];
    const type = String(
      receiver.typeInfo?.name ?? (receiver instanceof VarRefExpr
        ? originalParameterTypes.get(receiver.name)?.name
        : "") ??
        "",
    );
    const identity = valaCTypeIdentity(type);
    if (
      identity !== binding.ownerCType + "*" &&
      identity.replace(/\?$/, "") !== binding.owner
    ) {
      return node;
    }
    const shape = (name: string) => {
      const normalized = valaBuiltinTypeName(name);
      const result = parseCTypeShape(
        valaBuiltinTypeName(name).replace(/^uint$/, "unsigned int").replace(
          /^ulong$/,
          "unsigned long",
        ).replace(/^uchar$/, "unsigned char").replace(
          /^(u?int)(8|16|32|64)$/,
          "$1$2_t",
        ),
      )?.scalar;
      return result && /^(?:long|ulong|size_t|ssize_t)$/.test(normalized)
        ? { ...result, bits: pointerBits }
        : result;
    };
    if (
      binding.parameters.some((parameter, index) => {
        const value = node.args[index + 1];
        const sourceType = value instanceof VarRefExpr
          ? originalParameterTypes.get(value.name) ?? value.typeInfo
          : value.typeInfo;
        if (valaStringType(parameter.type)) {
          return !(value instanceof ConstExpr &&
              typeof value.value === "string" ||
            valaStringType(sourceType) || charPointer(sourceType) ||
            parameter.type.endsWith("?") &&
              (zero(value) ||
                value instanceof VarRefExpr &&
                  /^(?:NULL|null)$/.test(value.name)));
        }
        if (parameter.type === "bool" && value instanceof ConstExpr) {
          return ![0, 1, 0n, 1n, false, true].includes(value.value as any);
        }
        if (
          value instanceof ConstExpr &&
          (typeof value.value === "number" || typeof value.value === "bigint")
        ) {
          const expected = shape(parameter.type);
          if (
            !expected || expected.category !== "integer" ||
            typeof value.value === "number" &&
              !Number.isSafeInteger(value.value)
          ) {
            return true;
          }
          const integer = BigInt(value.value);
          const minimum = expected.unsigned
            ? 0n
            : -(1n << BigInt(expected.bits - 1));
          const maximum = 1n <<
            BigInt(expected.bits - (expected.unsigned ? 0 : 1));
          return integer < minimum || integer >= maximum;
        }
        const type = value instanceof VarRefExpr
          ? originalParameterTypes.get(value.name) ?? value.typeInfo
          : value.typeInfo;
        const name = String(type?.name ?? "");
        if (
          valaCTypeIdentity(name) === valaCTypeIdentity(parameter.cType)
        ) {
          return false;
        }
        const actual = shape(name), expected = shape(parameter.type);
        return !actual || !expected || actual.bits !== expected.bits ||
          actual.category !== expected.category ||
          !!actual.unsigned !== !!expected.unsigned;
      })
    ) {
      return node;
    }
    node.callee = new MemberAccessExpr(
      node.addrRange,
      receiver,
      binding.member,
    );
    node.args = node.args.slice(1);
    node.args = node.args.map((value, index) => {
      const type = binding.parameters[index].type;
      if (valaStringType(type)) {
        return asString(value, type.endsWith("?"));
      }
      if (type === "bool" && value instanceof ConstExpr) {
        return new VarRefExpr(
          value.addrRange,
          value.value ? "true" : "false",
          TypeInfo.boolean(),
        );
      }
      return value;
    });
    const resultShape = shape(binding.returnType);
    node.typeInfo = new TypeInfo(binding.returnType, resultShape?.bits ?? 0);
    return node;
  });
  // A parameter used exclusively as string content may use the source string
  // type. Otherwise keep its pointer representation and explicit use-site cast.
  for (const parameter of fn.signature.parameters) {
    if (shadowed.has(parameter.name) || !charPointer(parameter.type)) continue;
    let seen = false, otherUse = false;
    walkAst(fn.body, (node) => {
      if (node instanceof VarRefExpr && node.name === parameter.name) {
        seen = true;
        if (!stringReads.has(node)) otherUse = true;
      }
    });
    if (!seen || otherUse) continue;
    parameter.type = nullableString as any;
    rewriteExpressions(fn.body, (node) => {
      if (
        node instanceof CastExpr && node.expr instanceof VarRefExpr &&
        node.expr.name === parameter.name && stringReads.has(node.expr) &&
        node.toType.name === "string?"
      ) {
        node.expr.typeInfo = nullableString;
        return node.expr;
      }
      return node;
    });
  }
}
