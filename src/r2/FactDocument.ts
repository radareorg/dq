import { type ArchModel, runtimePointer } from "../arch/ArchUtils.ts";
import type { ExternalFacts } from "../analysis/ExternalFacts.ts";

interface Image {
  file: string;
  base: number;
  cpu: string;
  bits: number;
  mapped: (address: number) => boolean;
}

function integer(input: unknown, bits: number): bigint {
  if (
    !(typeof input === "string" && /^(?:0x[\da-f]+|\d+)$/i.test(input) ||
      Number.isSafeInteger(input))
  ) throw Error("expected unsigned integer");
  const value = BigInt(input as string | number);
  if (value < 0n || value >= (1n << BigInt(bits))) {
    throw Error("value exceeds width");
  }
  return value;
}

function fields(row: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(row).some((key) => !allowed.includes(key))) {
    throw Error("unknown field");
  }
}

/** Decode untrusted captures once. Never infer a broader scope on bad input. */
export function readFactDocument(
  text: string,
  arch: ArchModel,
  image: Image,
): ExternalFacts {
  const result: ExternalFacts = { entries: [], errors: [], samples: [] };
  const report = (reason: string) =>
    result.errors.push(`/* reflow: facts ${reason} */`);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    report("invalid JSON");
    return result;
  }
  if (
    doc?.version !== 1 || !Array.isArray(doc.facts) ||
    Object.keys(doc).some((k) => !["version", "module", "facts"].includes(k))
  ) {
    report("invalid document");
    return result;
  }
  if (!image.file || doc.module !== image.file) {
    report("unmapped module");
    return result;
  }
  const sizes = arch.getRegisterSizes();
  for (const [index, row] of doc.facts.entries()) {
    try {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw Error("invalid record");
      }
      const { kind, bits, source, session, register, scope, strength } = row;
      if (row.module !== undefined && row.module !== image.file) {
        throw Error("unmapped module");
      }
      if (
        !["hint", "debugger", "r2frida", "trace", "esil"].includes(source) ||
        session !== undefined &&
          (typeof session !== "string" || !/^[\w.:-]{1,80}$/.test(session))
      ) throw Error("invalid source");
      const origin = session ? source + "/" + session : source;
      const fn = Number(integer(row.function, 53));
      if (!Number.isInteger(bits) || bits < 1 || bits > 512) {
        throw Error("invalid width");
      }
      const common = [
        "kind",
        "module",
        "bits",
        "source",
        "session",
        "function",
        "scope",
        "strength",
        "value",
        "base",
        "addressBits",
      ];
      const raw = integer(row.value, bits);
      let value = raw;
      if (row.base !== undefined) {
        if (bits !== image.bits || !Number.isSafeInteger(image.base)) {
          throw Error("invalid pointer width or base");
        }
        const pointer = runtimePointer(raw, image.cpu, row.addressBits);
        const delta = pointer - integer(row.base, bits);
        value = BigInt(image.base) + delta;
        if (
          value < 0n || value >= (1n << BigInt(bits)) || delta < 0n ||
          !Number.isSafeInteger(Number(value)) ||
          !image.mapped(Number(value))
        ) throw Error("unmapped pointer 0x" + raw.toString(16));
      } else if (row.addressBits !== undefined) {
        throw Error("missing runtime base");
      }
      const sample = { fn, source: origin, bits, raw, value };
      if (kind === "memory") {
        fields(row, [...common, "at", "bytes", "name"]);
        if (
          strength !== "observation" || !session || scope !== "before" ||
          bits !== image.bits ||
          typeof row.bytes !== "string" ||
          !/^(?:[a-fA-F0-9]{2}){1,4096}$/.test(row.bytes) ||
          typeof row.name !== "string" || !/^[\w.:-]{1,80}$/.test(row.name)
        ) throw Error("invalid memory capture");
        const bytes = row.bytes.match(/../g).map((b: string) =>
          parseInt(b, 16)
        );
        const end = Number(value) + bytes.length - 1;
        if (
          !Number.isSafeInteger(end) || BigInt(end) >= 1n << BigInt(bits) ||
          row.base !== undefined && !image.mapped(end)
        ) throw Error("invalid memory range");
        (result.memory ??= []).push({
          ...sample,
          at: Number(integer(row.at, 53)),
          bytes,
          name: row.name,
        });
        continue;
      }
      if (kind === "call" || kind === "switch") {
        fields(row, [...common, "at", "case"]);
        if (
          strength !== "observation" || scope !== "before" ||
          bits !== image.bits ||
          !Number.isSafeInteger(Number(value)) ||
          !image.mapped(Number(value)) ||
          (row.case !== undefined &&
            (kind !== "switch" || !Number.isSafeInteger(row.case)))
        ) throw Error("invalid target");
        result.samples!.push({
          ...sample,
          kind,
          at: Number(integer(row.at, 53)),
          case: row.case,
        });
        continue;
      }
      if (kind === "slot") {
        fields(row, [...common, "index"]);
        if (
          strength !== "observation" ||
          (scope !== "entry" && scope !== "return") ||
          !Number.isSafeInteger(row.index) || row.index < 0
        ) throw Error("invalid ABI slot");
        result.samples!.push({ ...sample, kind, scope, index: row.index });
        continue;
      }
      if (kind !== "register") throw Error("unknown storage");
      fields(row, [...common, "register", "at"]);
      const size = sizes.get(register);
      if (!size) throw Error("unknown register");
      if (bits > size) throw Error("width exceeds register");
      const point = scope === "before" || scope === "after";
      if (
        !point && scope !== "entry" && scope !== "return" ||
        point !== (row.at !== undefined)
      ) throw Error("invalid register scope");
      const at = point ? Number(integer(row.at, 53)) : undefined;
      if (strength === "assumption") {
        if (
          source !== "hint" || scope !== "entry" || size !== bits ||
          row.base !== undefined || arch.isProgramCounter(register)
        ) throw Error("invalid assumption");
        result.entries.push({ fn, register, value, source: origin });
      } else if (strength === "observation") {
        result.samples!.push({ ...sample, kind, scope, register, at });
      } else throw Error("invalid strength");
    } catch (error) {
      report(
        "record " + (index + 1) + " " +
          (error instanceof Error ? error.message : "invalid"),
      );
    }
  }
  return result;
}
