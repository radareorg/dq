import {
  CompositeExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  MemberAccessExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { replaceVariableReads } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  IRConstant,
  IRFunction,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftParameterParts } from "./SwiftABI.ts";
import { swiftStructLayout } from "./SwiftDirect.ts";

type Facts = readonly CPlusPlusClassFact[];
interface Field {
  name: string;
  type: string;
  register: string;
  cases?: string[];
}

export function swiftEnumCases(
  facts: Facts,
  type: string,
): string[] | undefined {
  const matches = facts.filter((c) => c.name === type);
  const [fact] = matches;
  if (
    matches.length !== 1 || fact.swiftKind !== "enum" ||
    fact.swiftLayoutConflict ||
    !fact.fields.length || fact.fields.length > 254 ||
    new Set(fact.fields.map((f) => f.name)).size !== fact.fields.length ||
    fact.fields.some((f) =>
      f.type || f.offset !== undefined || !/^[_A-Za-z]\w*$/.test(f.name)
    )
  ) return;
  return fact.fields.map((f) => f.name);
}

// Direct, unpadded machine words with at most one small enum in a slot.
// Packed fields, resilient layouts and indirect aggregates require other rules.
export function swiftDirectFields(
  info: SwiftSymbolInfo,
  facts: Facts,
  receiver: boolean,
): Field[] | undefined {
  if (!info.owner || info.ownerKind !== "Structure") return;
  const layout = swiftStructLayout(facts, info.owner);
  if (!layout || layout.fields.length < 2 || layout.fields.length > 4) return;
  const parts = swiftParameterParts(info.params, info.abiParams);
  if (
    receiver && (info.isStatic || info.kind !== "function" ||
      info.params.length !== info.abiParams.length ||
      new Set([...parts.gpr, ...parts.fpr].map((p) => p.param)).size !==
        info.abiParams.length)
  ) return;
  let x = receiver ? parts.gpr.length : 0, d = receiver ? parts.fpr.length : 0;
  const fields: Field[] = [];
  for (const [i, f] of layout.fields.entries()) {
    if (f.offset !== i * 8 || !f.type || !/^\w+$/.test(f.name)) return;
    const type = f.type.replace(/^Swift\./, "");
    const cases = swiftEnumCases(facts, type.replace(/\?$/, ""));
    if (!cases && !/^(?:U?Int(?:64)?|Double)$/.test(type)) return;
    const register = type === "Double" ? "d" + d++ : "x" + x++;
    if (x > 8 || d > 8) return;
    fields.push({ name: f.name, type, register, cases });
  }
  return fields;
}

export function recoverSwiftReceiver(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
  facts: Facts,
): void {
  if (fn.receiver) return;
  const fields = swiftDirectFields(info, facts, true);
  if (!fields) return;
  const params = fields.map((f) =>
    fn.signature.parameters.find((p) =>
      p.storage?.toString().replace(/^w/, "x") === f.register
    )
  );
  if (params.some((p) => !p)) return;
  for (const [i, f] of fields.entries()) {
    replaceVariableReads(
      fn.body,
      params[i]!.name,
      (read) =>
        new MemberAccessExpr(
          read.addrRange,
          new VarRefExpr(read.addrRange, "self"),
          f.name,
          new TypeInfo(f.type, f.cases ? 8 : 64),
        ),
    );
  }
  fn.signature.parameters = fn.signature.parameters.filter((p) =>
    !params.includes(p)
  );
}

// Require a leaf whose entire body materializes the constituent constants.
// Do not use a partial tuple, a register surviving a call or an aliased thunk.
export function recoverSwiftInitializer(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  facts: Facts,
): boolean {
  if (
    info.kind !== "init" || !info.result ||
    info.owner?.split(".").at(-1) !== info.result || fn.basicBlocks.size !== 1
  ) return false;
  const fields = swiftDirectFields(info, facts, false);
  if (!fields) return false;
  const insts = [...fn.basicBlocks.values()][0].instructions;
  const ret = insts.at(-1);
  if (
    !ret?.isReturn() || ret.sourceReturn || insts.length !== fields.length + 1
  ) return false;
  const values = new Map<string, ExprNode>();
  for (const inst of insts.slice(0, -1)) {
    const [dst, imm] = inst.operands;
    if (!(dst instanceof IRRegister)) return false;
    const reg = dst.name.replace(/^w/, "x");
    const field = fields.find((f) => f.register === reg);
    if (!field) return false;
    const range: [number, number] = [inst.addr, inst.endAddr];
    if (field.type === "Double" && inst.mnemonic === "fmov") {
      const move = instructionExprs(inst).find((e) =>
        e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
        e.dst.register.name === reg
      );
      if (
        !(move instanceof AssignExpression) ||
        !(move.src instanceof ConstantExpression)
      ) return false;
      const view = new DataView(new ArrayBuffer(8));
      view.setBigUint64(0, BigInt(move.src.constant.value));
      const value = view.getFloat64(0);
      if (!Number.isFinite(value)) return false;
      values.set(reg, new ConstExpr(range, value, TypeInfo.float(64)));
    } else if (inst.mnemonic === "mov" && imm instanceof IRConstant) {
      const n = Number(imm.value);
      if (!Number.isSafeInteger(n)) return false;
      if (field.cases) {
        const name = field.cases[n];
        if (!name && !(field.type.endsWith("?") && n === field.cases.length)) {
          return false;
        }
        values.set(reg, new VarRefExpr(range, name ? "." + name : "nil"));
      } else values.set(reg, new ConstExpr(range, n));
    } else return false;
  }
  if (values.size !== fields.length) return false;
  ret.sourceReturn = new CompositeExpr(
    [fn.addr, ret.endAddr],
    new TypeInfo(info.result, fields.length * 64),
    fields.map((f) => ({ name: f.name, value: values.get(f.register)! })),
  );
  return true;
}
