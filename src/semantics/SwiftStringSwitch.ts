import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CompositeExpr,
  ConstExpr,
  type FunctionNode,
  IfNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftDirectCall, swiftDirectTarget } from "./SwiftDirectCalls.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";
import { swiftStringEquality } from "./SwiftStringEquality.ts";
import {
  findCase,
  type StringImage,
  stringImport,
  swiftStringCode,
} from "./SwiftStringCode.ts";
import { swiftStringIndex, swiftStringLookup } from "./SwiftStringLookup.ts";
import { swiftStringTable } from "./SwiftStringTable.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";

export function recoverSwiftStringSwitch(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  image: StringImage,
  facts: readonly CPlusPlusClassFact[],
): ((ast: FunctionNode) => void) | undefined {
  const cc = fn.callingConvention;
  const initializer = info.kind === "init";
  if (
    info.throws || info.isAsync || info.wrappers.length ||
    info.params.length !== 1 ||
    info.paramNominals?.[0]?.name !== "Swift.String" ||
    info.abiParams.length !== 1 || info.abiParams[0] !== 0 ||
    !info.result || !info.resultNominal ||
    cc?.name !== "swift" || cc.args[0] !== "x0" || cc.args[1] !== "x1" ||
    cc.ret !== "x0" ||
    (image.getMangledNames?.(fn.addr)?.length ?? 0) > 1
  ) return;
  if (initializer) {
    if (
      info.ownerKind !== "Enum" || info.path.length !== 3 ||
      info.labels[0] !== "rawValue" ||
      info.resultNominal.name !== info.owner + "?"
    ) return;
  } else if (info.kind !== "function" || info.owner || info.path.length !== 2) {
    return;
  }

  let tags: string[] | undefined;
  const result = info.resultNominal;
  if (result.name !== "Swift.Int") {
    if (
      result.kind !== "BoundGenericEnum" || !info.result.endsWith("?") ||
      result.name !== info.path[0] + "." + info.result
    ) return;
    tags = swiftEnumCases(facts, result.name.slice(0, -1));
    if (!tags || tags.length < 2 || tags.length > 64) return;
  }
  const ops = swiftStringCode(fn, image, initializer);
  if (!ops) return;
  const lookup = swiftStringLookup(ops, image, initializer, tags);
  const mapped = lookup ??
    (!initializer && swiftStringEquality(ops, image, tags));
  if (!mapped) {
    const call = ops.find((op) =>
      op.mnemonic === "bl" && stringImport(image, op) === findCase
    );
    if (call) {
      fn.diagnostics.push(
        `/* reflow: incomplete Swift string dispatch at 0x${
          call.addr.toString(16)
        } */`,
      );
      const index = !initializer && swiftStringIndex(ops, image, false);
      if (index && index.call === call) {
        const keys = tags && swiftStringTable(image, index.table, tags.length);
        return (ast) => preserveLookup(ast, info, index, keys);
      }
    }
    return;
  }
  const returnType = new TypeInfo(info.result, tags ? 8 : 64);
  const input = initializer ? "rawValue" : "input";
  const type = swiftStringTypeInfo();
  const prefix: IfNode[] = [];
  if (mapped.guard) {
    const { call, expected, miss } = mapped.guard;
    const inst = fn.entryBlock.instructions[call];
    if (!inst?.isCall() || inst.addr !== ops[call].addr) return;
    const callee = swiftDirectTarget(fn, inst, image);
    if (
      !callee || callee.info.path[0] !== info.path[0] ||
      callee.info.path[1] === input ||
      callee.info.resultNominal?.name !== "Swift.Int" ||
      callee.info.params.length !== 1 ||
      callee.info.paramNominals?.[0]?.name !== "Swift.String"
    ) return;
    const range: [number, number] = [inst.addr, ops[call + 2].addr + 4];
    const value = swiftDirectCall(inst, callee, [
      new VarRefExpr(range, input, type),
    ], returnType);
    const test = new BinaryExpr(
      range,
      BinaryOperator.Ne,
      value,
      new ConstExpr(range, expected, returnType),
    );
    prefix.push(
      new IfNode(
        range,
        test,
        new BlockNode(range, [
          new ReturnNode(range, new ConstExpr(range, miss, returnType)),
        ]),
      ),
    );
  }
  return (ast) => {
    const range = ast.body.addrRange;
    ast.signature.parameters = [{
      name: input,
      label: info.labels[0],
      storage: "x0",
      type: type as any,
    }];
    ast.signature.returnType = returnType as any;
    if (initializer) ast.swiftFailableInitializer = info.path[1];
    const cases = [...mapped.values, mapped.miss].map((value, index) => {
      const expr = typeof value === "bigint"
        ? new ConstExpr(range, value, returnType)
        : new VarRefExpr(range, value === null ? "nil" : "." + value);
      const body = initializer && value !== null
        ? [
          new AssignmentNode(range, new VarRefExpr(range, "self"), expr),
          new BreakNode(range),
        ]
        : [new ReturnNode(range, expr)];
      const arm = new SwitchCase(
        range,
        index === mapped.keys.length ? "default" : index,
        new BlockNode(range, body),
      );
      arm.swiftString = mapped.keys[index];
      return arm;
    });
    ast.body.statements = [
      ...prefix,
      new SwitchNode(range, new VarRefExpr(range, input, type), cases),
    ];
  };
}

// The consumer may be unknown even when the lookup itself is certain.
// In particular, x0 holds the table at the call but held the first input
// word on entry. Keep the two incoming words together across that write.
function preserveLookup(
  ast: FunctionNode,
  info: SwiftSymbolInfo,
  index: NonNullable<ReturnType<typeof swiftStringIndex>>,
  keys?: string[],
) {
  const params = ast.signature.parameters;
  if (
    params.length !== 2 || params[0].storage !== "x0" ||
    params[1].storage !== "x1"
  ) return;
  const names = new Set(["input", ...params.map((p) => p.name)]);
  const calls: CallExpr[] = [];
  let live = false;
  walkAst(ast.body, (n) => {
    if (
      n instanceof CallExpr && n.addrRange[0] === index.call.addr &&
      n.targetAddr === index.call.jump
    ) calls.push(n);
    if (n instanceof VarRefExpr && names.has(n.name)) live = true;
  });
  if (
    live || calls.length !== 1 ||
    !calls[0].args.every((a) =>
      a instanceof ConstExpr || a instanceof VarRefExpr
    )
  ) return;
  const call = calls[0], range = call.addrRange;
  const type = swiftStringTypeInfo();
  ast.signature.parameters = [{
    name: "input",
    label: info.labels[0],
    storage: "x0",
    type: type as any,
  }];
  const cases = keys
    ? new CompositeExpr(
      range,
      new TypeInfo("[StaticString]", 64, false, true),
      keys.map((key) => ({ value: new ConstExpr(range, key, type) })),
    )
    : new ConstExpr(range, index.table);
  call.args = [cases, new VarRefExpr(range, "input", type)];
  call.argumentLabels = ["cases", "string"];
}
