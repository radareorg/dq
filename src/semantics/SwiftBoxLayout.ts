import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { PayloadArm, PayloadLayout } from "./SwiftPayloadLayout.ts";

export interface BoxField {
  name: string;
  offset: number;
  child: boolean;
}

// A relative symbolic reference is one marker and a signed displacement
// from the displacement word. Its bytes may include embedded zeroes.
function reference(hex: string, addr: number) {
  if (!hex.startsWith("01") || hex.length < 10) return;
  const bytes = Uint8Array.from(
    hex.slice(2, 10).match(/../g)!,
    (s) => parseInt(s, 16),
  );
  const target = addr + 1 + new DataView(bytes.buffer).getInt32(0, true);
  return target > 0 && target % 4 === 0 ? target : undefined;
}

export function swiftBoxLayout(
  type: string,
  fields: CPlusPlusClassFact["fields"],
  base: number,
  descriptor: DataView,
  read: (at: number, size: number) => string,
): PayloadLayout | undefined {
  if (fields.length < 2 || fields.length > 4) return;
  function bytes(at: number, n: number) {
    if (!Number.isSafeInteger(at) || at < 0) return "";
    const raw = read(at, n).trim().toLowerCase();
    return raw.length === 2 * n && /^[0-9a-f]+$/.test(raw) ? raw : "";
  }
  const delta = descriptor.getInt32(0, true);
  if (!delta) return;
  const nominal = base + delta;
  const owner = bytes(nominal, 6);
  const context = reference(owner, nominal);
  if (!context || !owner.endsWith("00")) return;
  const packed = fields.every((_, i) =>
    descriptor.getUint32(16 + 12 * i, true) === 1
  );
  const arms: PayloadArm[] = [];
  let recursive = false;
  for (const [tag, f] of fields.entries()) {
    const record = 16 + tag * 12;
    const boxed = descriptor.getUint32(record, true) === 1;
    const at = base + record + 4 + descriptor.getInt32(record + 4, true);
    // AA repeats the first symbolic type. A counted substitution such
    // as A2A repeats it twice. Cross-check the tuple and the record so
    // an extra child cannot be inferred just from the projection loads.
    let children: boolean[];
    if (f.type === "Swift.Int" && bytes(at, 3) === "536900") children = [false];
    else if (boxed) {
      const tuple = f.type?.match(/^\(([^()]+)\)$/)?.[1].split(", ");
      const count = tuple?.length ?? 0;
      const raw = bytes(at, count > 2 ? 11 : 10);
      if (
        (f.type === "(" + type + ")" ||
          f.type === "(" + type + ", " + type + ")") &&
        reference(raw, at) === context && raw.slice(10) === "5f41417400"
      ) children = [true, true];
      else if (
        tuple && count >= 3 && count <= 8 && tuple.every((item) =>
          item === type
        ) &&
        reference(raw, at) === context &&
        raw.slice(10) === "5f41" + (0x30 + count - 1).toString(16) + "417400"
      ) children = tuple.map(() => true);
      else if (
        f.type === "(Swift.Int, " + type + ")" && raw.startsWith("53695f") &&
        reference(raw.slice(6), at + 3) === context && raw.endsWith("7400")
      ) children = [false, true];
      else if (
        f.type === "(" + type + ", Swift.Int)" &&
        reference(raw, at) === context &&
        raw.slice(10) === "5f53697400"
      ) children = [true, false];
      else if (
        f.type === type && reference(raw, at) === context &&
        raw.slice(10, 12) === "00"
      ) children = [true];
      else return;
      recursive = true;
    } else return;
    const bindings = children.map((child, i) =>
      child
        ? children.every(Boolean) && children.length > 1
          ? "child" + (i + 1)
          : "child"
        : "value"
    );
    let offset = 16;
    const box = children.map((child, i) => {
      const field = { child, name: bindings[i], offset };
      offset += child && !packed ? 16 : 8;
      return field;
    });
    arms.push({
      tag,
      mask: 255,
      bindings,
      box: boxed ? box : undefined,
      pattern: { name: f.name, fields: bindings.map((value) => ({ value })) },
    });
  }
  if (!recursive) return;
  return { words: 1, boxMode: packed ? "packed" : "split", arms };
}
