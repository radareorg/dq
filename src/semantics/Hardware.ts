/** Explicit device facts. Masks preserve access width without C bitfield layout assumptions. */
export interface HardwareField {
  name: string;
  offset: number;
  width: number;
  mask: number;
}
export interface HardwareRegister {
  name: string;
  address: number;
  bits: number;
  access?: string;
  fields: HardwareField[];
}

const identifier = /^[A-Za-z_]\w*$/;
const tag = (xml: string, name: string): string | undefined =>
  new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`).exec(xml)?.[1].trim();
const blocks = (xml: string, name: string): string[] =>
  Array.from(
    xml.matchAll(new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)</${name}>`, "g")),
  ).filter((m) => !/\bderivedFrom\s*=/.test(m[1])).map((m) => m[2]);
const integer = (text: string | undefined): number | undefined =>
  text && /^(?:0x[\da-f]+|\d+)$/i.test(text) ? Number(text) : undefined;

/**
 * Read concrete CMSIS-SVD peripherals, registers and fields. Derived objects,
 * arrays and clusters require expansion by the SVD producer and are skipped.
 * No external entities or executable XML features are interpreted.
 */
export function hardwareFromSvd(source: string): Map<number, HardwareRegister> {
  if (source.length > 16_000_000 || /<!DOCTYPE|<!ENTITY/i.test(source)) {
    throw Error("Unsupported SVD document");
  }
  const xml = source.replace(/<!--[\s\S]*?-->/g, "");
  if (!/<device\b/.test(xml) || !/<\/device>/.test(xml)) {
    throw Error("Invalid SVD device");
  }
  const result = new Map<number, HardwareRegister>();
  const ambiguous = new Set<number>();
  const defaults = xml.split(/<peripherals\b/)[0];
  const defaultBits = integer(tag(defaults, "size"));
  for (const peripheral of blocks(xml, "peripheral")) {
    const header = peripheral.split(/<registers\b/)[0];
    const name = tag(header, "name");
    const base = integer(tag(header, "baseAddress"));
    if (!name || !identifier.test(name) || base === undefined) continue;
    if (/<cluster\b/.test(peripheral)) continue;
    const body = peripheral.replace(/<cluster\b[\s\S]*?<\/cluster>/g, "");
    for (const register of blocks(body, "register")) {
      const head = register.split(/<fields\b/)[0];
      const regName = tag(head, "name");
      const offset = integer(tag(head, "addressOffset"));
      const bits = integer(tag(head, "size")) ?? integer(tag(header, "size")) ??
        defaultBits;
      if (
        !regName || !identifier.test(regName) || /<dim\b/.test(head) ||
        offset === undefined || bits === undefined ||
        ![8, 16, 32].includes(bits)
      ) continue;
      const address = base + offset;
      if (!Number.isSafeInteger(address) || address < 0) continue;
      const fields: HardwareField[] = [];
      for (const field of blocks(register, "field")) {
        const fieldName = tag(field, "name");
        const range = /^\[(\d+):(\d+)\]$/.exec(tag(field, "bitRange") ?? "");
        const low = integer(tag(field, "bitOffset")) ??
          integer(tag(field, "lsb")) ?? (range ? Number(range[2]) : undefined);
        const high = integer(tag(field, "msb")) ??
          (range ? Number(range[1]) : undefined);
        const width = integer(tag(field, "bitWidth")) ??
          (high !== undefined && low !== undefined
            ? high - low + 1
            : undefined);
        if (
          !fieldName || !identifier.test(fieldName) || low === undefined ||
          width === undefined || width < 1 || low + width > bits ||
          /<dim\b/.test(field)
        ) continue;
        fields.push({
          name: fieldName,
          offset: low,
          width,
          mask: (2 ** width - 1) * 2 ** low,
        });
      }
      const fact: HardwareRegister = {
        name: `${name}_${regName}`,
        address,
        bits,
        access: tag(head, "access") ?? tag(header, "access") ??
          tag(defaults, "access"),
        fields,
      };
      // Ambiguous address aliases do not provide a unique display name.
      if (result.has(address) || ambiguous.has(address)) {
        result.delete(address);
        ambiguous.add(address);
      } else result.set(address, fact);
    }
  }
  return result;
}
