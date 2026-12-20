/** Physical register facts and the default ABI roles from one drpj response.
 * Every spelling of a register points to the same group object. A partial
 * overlap is a separate relation and never establishes alias identity. */
type RegisterRange = {
  readonly start: number;
  readonly end: number;
  readonly bank: string;
};
type AliasGroup = ReadonlySet<string>;
/** Keep drpj rows for transport clients. Geometry is decoded by readRegisterProfile. */
export interface RegisterRows {
  readonly alias_info: readonly { role_str: string; reg: string }[];
  readonly reg_info: readonly { name: string }[];
}

export function registerRows(raw: unknown): RegisterRows | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const aliases = "alias_info" in raw && Array.isArray(raw.alias_info)
    ? raw.alias_info
    : [];
  const registers = "reg_info" in raw && Array.isArray(raw.reg_info)
    ? raw.reg_info
    : [];
  return {
    ...raw,
    alias_info: aliases.filter((a) =>
      typeof a?.role_str === "string" && typeof a.reg === "string" && a.reg
    ),
    reg_info: registers.filter((r) => typeof r?.name === "string" && r.name),
  };
}

export interface RegisterProfile {
  readonly known: boolean;
  readonly args: readonly string[];
  readonly results: ReadonlyMap<number, string>;
  readonly floating: ReadonlyMap<number, string>;
  readonly stackRegs: ReadonlySet<string>;
  readonly baseRegs: ReadonlySet<string>;
  readonly pcRegs: ReadonlySet<string>;
  readonly linkRegs: ReadonlySet<string>;
  readonly flagRegs: ReadonlySet<string>;
  readonly zeroRegs: ReadonlySet<string>;
  readonly aliasGroups: ReadonlyMap<string, AliasGroup>;
  readonly canonicalByAlias: ReadonlyMap<string, string>;
  readonly registerSizes: ReadonlyMap<string, number>;
  readonly registerRanges: ReadonlyMap<string, RegisterRange>;
  readonly registerOverlaps: ReadonlyMap<string, readonly string[]>;
}

export function readRegisterProfile(raw?: unknown): RegisterProfile {
  const known = !!raw && typeof raw === "object";
  const profile = raw as
    | { alias_info?: unknown; reg_info?: unknown }
    | undefined;
  const stackRegs = new Set<string>(), baseRegs = new Set<string>();
  const pcRegs = new Set<string>(), linkRegs = new Set<string>();
  const flagRegs = new Set<string>(), zeroRegs = new Set<string>();
  const roles = new Map([["SP", stackRegs], ["BP", baseRegs], ["PC", pcRegs], [
    "LR",
    linkRegs,
  ], ["RA", linkRegs]]);
  const inputs = new Map<number, string>(),
    results = new Map<number, string>(),
    floating = new Map<number, string>();
  const slots = new Map([["A", inputs], ["R", results], ["F", floating]]);
  if (Array.isArray(profile?.alias_info)) {
    for (const entry of profile.alias_info) {
      const role = entry?.role_str, reg = entry?.reg;
      if (typeof role !== "string" || typeof reg !== "string" || !reg) continue;
      const slot = /^([ARF])(\d+)$/.exec(role);
      if (slot) slots.get(slot[1])!.set(Number(slot[2]), reg);
      else roles.get(role)?.add(reg);
    }
  }
  const args = [...inputs].sort(([a], [b]) => a - b).map(([, name]) => name);
  const registerSizes = new Map<string, number>();
  const registerRanges = new Map<string, RegisterRange>();
  const aliasGroups = new Map<string, AliasGroup>();
  const canonicalByAlias = new Map<string, string>();
  function group(names: Set<string>) {
    for (const name of names) {
      const current = aliasGroups.get(name);
      if (current) { for (const alias of current) names.add(alias); }
    }
    for (const name of names) aliasGroups.set(name, names);
  }

  const banks = new Map<string, Map<number, Set<string>>>();
  const regs = Array.isArray(profile?.reg_info) ? profile.reg_info : [];
  for (const reg of regs) {
    const name = reg?.name;
    if (typeof name !== "string") continue;
    const bank = String(reg.type_str ?? reg.type ?? "");
    if (bank === "flg") flagRegs.add(name);
    if (reg.offset === -1) zeroRegs.add(name);
    if (Number.isSafeInteger(reg.size) && reg.size > 0) {
      registerSizes.set(name, reg.size);
    }
    const names = new Set([name]);
    const parent = typeof reg.parent === "string" ? reg.parent : name;
    names.add(parent);
    if (Array.isArray(reg.aliases)) {
      for (const alias of reg.aliases) {
        if (typeof alias === "string") names.add(alias);
      }
    }
    for (const alias of names) canonicalByAlias.set(alias, parent);
    group(names);

    const { offset, size } = reg;
    if (!Number.isSafeInteger(offset) || offset < 0) continue;
    const offsets = banks.get(bank) ?? new Map<number, Set<string>>();
    banks.set(bank, offsets);
    const views = offsets.get(offset) ?? new Set<string>();
    views.add(name);
    offsets.set(offset, views);
    if (
      Number.isSafeInteger(size) && size > 0 &&
      Number.isSafeInteger(offset + size)
    ) {
      registerRanges.set(name, { start: offset, end: offset + size, bank });
    }
  }
  for (const offsets of banks.values()) {
    for (const views of offsets.values()) {
      if (views.size < 2) continue;
      const widest = [...views].reduce((a, b) =>
        (registerSizes.get(b) ?? 0) > (registerSizes.get(a) ?? 0) ? b : a
      );
      for (const name of views) {
        if (canonicalByAlias.get(name) === name) {
          canonicalByAlias.set(name, widest);
        }
      }
      group(views);
    }
  }
  return {
    known,
    args,
    results,
    floating,
    stackRegs,
    baseRegs,
    pcRegs,
    linkRegs,
    flagRegs,
    zeroRegs,
    aliasGroups,
    canonicalByAlias,
    registerSizes,
    registerRanges,
    registerOverlaps: indexOverlaps(registerRanges),
  };
}

function indexOverlaps(registerRanges: ReadonlyMap<string, RegisterRange>) {
  const result = new Map<string, string[]>();
  const ranges = [...registerRanges].map(([name, range], order) => ({
    name,
    ...range,
    order,
    overlaps: [] as number[],
  }));
  const byBank = new Map<string, typeof ranges>();
  for (const range of ranges) {
    const bank = byBank.get(range.bank) ?? [];
    bank.push(range);
    byBank.set(range.bank, bank);
  }
  for (const bank of byBank.values()) {
    bank.sort((left, right) => left.start - right.start);
    for (let i = 0; i < bank.length; i++) {
      const range = bank[i];
      for (let j = i + 1; j < bank.length; j++) {
        const other = bank[j];
        if (other.start >= range.end) break;
        range.overlaps.push(other.order);
        other.overlaps.push(range.order);
      }
    }
  }
  for (const range of ranges) {
    // Preserve profile order independently of the sorted interval search.
    result.set(
      range.name,
      range.overlaps.sort((left, right) => left - right).map((order) =>
        ranges[order].name
      ),
    );
  }
  return result;
}
