import type { SwiftCasePattern } from "../ast/HighLevelAST.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import { type BoxField, swiftBoxLayout } from "./SwiftBoxLayout.ts";

type ReadHex = (address: number, size: number) => string;
export interface PayloadArm {
  pattern: SwiftCasePattern;
  bindings: string[];
  tag: number;
  mask: number;
  empty?: { index: number; count: number };
  box?: BoxField[];
}
export interface PayloadLayout {
  words: number;
  arms: PayloadArm[];
  boxMode?: "packed" | "split";
}

// icj exposes the same type name for an indirect field as for a direct
// one. Check the original field records before assigning payload registers.
function records(
  type: string,
  facts: readonly CPlusPlusClassFact[],
  read: ReadHex,
) {
  const found = facts.filter((f) => f.name === type);
  const [fact] = found;
  if (
    found.length !== 1 || fact.swiftKind !== "enum" ||
    fact.swiftEnumLayoutConflict
  ) return;
  const fields = fact.fields;
  const base = fields[0]?.swiftRecord;
  if (
    fields.length < 2 || fields.length > 64 || !fields[0].type ||
    base === undefined ||
    !Number.isSafeInteger(base) ||
    base < 16 || base % 4 ||
    new Set(fields.map((f) => f.name)).size !== fields.length
  ) return;
  const size = 16 + 12 * fields.length;
  const hex = read(base - 16, size).trim();
  if (hex.length !== 2 * size || !/^[a-f\d]+$/i.test(hex)) return;
  const view = new DataView(
    Uint8Array.from(hex.match(/../g)!, (s) => parseInt(s, 16)).buffer,
  );
  const kind = view.getUint16(8, true);
  if (
    view.getUint16(10, true) !== 12 ||
    view.getUint32(12, true) !== fields.length
  ) return;
  let payloads = 0, indirect = false;
  for (const [i, f] of fields.entries()) {
    const at = 16 + i * 12;
    if (
      f.swiftRecord !== base + i * 12 || f.offset !== undefined ||
      !/^[A-Za-z_]\w*$/.test(f.name) ||
      view.getUint32(at, true) > 1 || !view.getInt32(at + 8, true) ||
      !!view.getInt32(at + 4, true) !== !!f.type
    ) return;
    if (view.getUint32(at, true) === 1) indirect = true;
    if (f.type) {
      if (i !== payloads) return;
      payloads++;
    }
  }
  if (
    !payloads ||
    kind !== (payloads === 1 ? 2 : 3)
  ) return;
  return { fields, payloads, indirect, view, base };
}

function directArm(
  name: string,
  tag: number,
  type?: string,
): PayloadArm | undefined {
  const pattern: SwiftCasePattern = { name, fields: [] };
  const bindings: string[] = [];
  if (type) {
    // A label around the whole tuple distinguishes one tuple payload
    // from a case declaring several independent associated values.
    const tuple = type.match(/^\(([A-Za-z_]\w*):\s*(\([^()]+\))\)$/);
    if (tuple) type = tuple[2];
    const parts = type.startsWith("(") && type.endsWith(")")
      ? type.slice(1, -1).split(",")
      : [type];
    if (parts.length > 3 || tuple && parts.length < 2) return;
    const labels = new Set<string>();
    for (const [i, part] of parts.entries()) {
      const m = part.trim().match(/^(?:([A-Za-z_]\w*):\s*)?Swift\.Int$/);
      if (!m || m[1] && labels.has(m[1])) return;
      if (m[1]) labels.add(m[1]);
      const value = parts.length === 1 ? "value" : "value" + (i + 1);
      pattern.fields.push({ label: m[1], value });
      bindings.push(value);
    }
    if (tuple) {
      pattern.fields = [{ label: tuple[1], value: { tuple: pattern.fields } }];
    }
  }
  return { pattern, bindings, tag, mask: 255 };
}

// Full-width Int payloads occupy x0...xN-1. The next register contains
// the tag byte. For two cases with a nested two-way enum in the first
// payload, bit 7 selects the outer case and the low byte retains the
// inner tag on the first path. Lower bits on the other path are unknown.
export function swiftPayloadLayout(
  type: string,
  facts: readonly CPlusPlusClassFact[],
  read: ReadHex,
  nested = false,
): PayloadLayout | undefined {
  if (type === "Swift.Int?") {
    return {
      words: 1,
      arms: [
        directArm("some", 0, "Swift.Int")!,
        directArm("none", 1)!,
      ],
    };
  }
  const descriptor = records(type, facts, read);
  if (!descriptor) return;
  const { fields, payloads } = descriptor;
  if (descriptor.indirect) {
    if (nested || payloads !== fields.length) return;
    return swiftBoxLayout(
      type,
      fields,
      descriptor.base - 16,
      descriptor.view,
      read,
    );
  }
  const empty = fields.length - payloads;
  const arms: PayloadArm[] = [];
  for (const [i, f] of fields.entries()) {
    // Empty cases share one primary tag. Their ordinal within this
    // group is stored in the otherwise unused payload words.
    const arm = directArm(f.name, Math.min(i, payloads), f.type);
    if (arm) {
      if (i >= payloads && empty > 1) {
        arm.empty = { index: i - payloads, count: empty };
      }
      arms.push(arm);
      continue;
    }
    if (
      nested || i !== 0 || !f.type || fields.length !== 2 ||
      fields[1].type !== "Swift.Int" ||
      f.type === type ||
      f.type !== "Swift.Int?" && !f.type.startsWith(type.split(".")[0] + ".")
    ) return;
    const inner = swiftPayloadLayout(f.type, facts, read, true);
    if (!inner || inner.words !== 1 || inner.arms.length !== 2) return;
    const other = directArm(fields[1].name, 128, "Swift.Int")!;
    other.mask = 128;
    return {
      words: 1,
      arms: [
        ...inner.arms.map((a) => ({
          ...a,
          pattern: { name: f.name, fields: [{ value: a.pattern }] },
        })),
        other,
      ],
    };
  }
  return { words: Math.max(...arms.map((a) => a.bindings.length)), arms };
}
