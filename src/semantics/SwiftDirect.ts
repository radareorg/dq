import type { FunctionConvention } from "../r2/RadareInterface.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";

export function swiftStructLayout(
  facts: readonly CPlusPlusClassFact[],
  name: string,
): CPlusPlusClassFact | undefined {
  const matches = facts.filter((f) => f.name === name);
  const [fact] = matches;
  if (
    matches.length === 1 && fact.swiftKind === "struct" &&
    !fact.swiftLayoutConflict
  ) return fact;
}

export interface SwiftDirectValue {
  type: string;
  payload: string;
  fields: { name?: string; type: string; register: string }[];
  tag?: string;
}

// ARM64 direct aggregates of full-width scalars. A single-payload optional
// carries the scalar bits in integer registers, then a separate tag byte.
// Plain aggregates advance the integer and floating banks independently.
export function swiftDirectValue(
  type: string,
  module?: string,
  facts: readonly CPlusPlusClassFact[] = [],
  convention?: FunctionConvention,
): SwiftDirectValue | undefined {
  const optional = type.endsWith("?");
  const payload = optional ? type.slice(0, -1) : type;
  const scalar = /^(?:U?Int(?:64)?|Double)$/;
  const parts: { name?: string; type: string }[] = [];
  if (payload.startsWith("(") && payload.endsWith(")")) {
    for (const part of payload.slice(1, -1).split(",")) {
      const match = part.trim().match(/^(?:(\w+):\s*)?(\w+)$/);
      if (!match || !scalar.test(match[2])) return;
      parts.push({ name: match[1], type: match[2] });
    }
    if (parts.length < 2) return;
  } else if (optional && scalar.test(payload)) {
    parts.push({ type: payload });
  } else {
    if (!module || !/^[A-Za-z_]\w*$/.test(payload)) return;
    const layout = swiftStructLayout(facts, module + "." + payload);
    if (!layout) return;
    for (const [i, field] of layout.fields.entries()) {
      const name = field.name, t = field.type?.replace(/^Swift\./, "");
      if (
        field.offset !== i * 8 || !t || !scalar.test(t) ||
        !/^[a-zA-Z_]\w*$/.test(name) || parts.some((p) => p.name === name)
      ) return;
      parts.push({ name, type: t });
    }
    if (parts.length < 2) return;
  }
  if (parts.length + Number(optional) > 4) return;
  const fields: SwiftDirectValue["fields"] = [];
  let x = 0, d = 0;
  for (const part of parts) {
    const register = !optional && part.type === "Double"
      ? "d" + d++
      : "x" + x++;
    fields.push({ ...part, register });
  }
  const tag = optional ? "x" + x++ : undefined;
  // Older afcrj versions only report ret. Never fill gaps in an explicit
  // register list or treat a width alias as an additional result.
  if (x && convention?.ret && convention.ret !== "x0") return;
  for (let i = 0; i < x; i++) {
    if (convention?.rets && convention.rets[i] !== "x" + i) return;
  }
  for (let i = 0; i < d; i++) {
    if (
      convention?.fprets &&
      !convention.fprets[i]?.replace(/[{}]/g, "").split(",").includes("d" + i)
    ) return;
  }
  return { type, payload, fields, tag };
}
