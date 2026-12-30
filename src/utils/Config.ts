// src/utils/Config.ts
// Simple in-memory configuration store with r2-like `e` semantics

export type ConfigValue = string | number | boolean;

function toStringValue(v: ConfigValue): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function parseValue(s: string): ConfigValue {
  const t = s.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (!Number.isNaN(Number(t)) && t !== "") return Number(t);
  return t;
}

export class Config {
  private static _instance: Config | null = null;
  static get instance(): Config {
    if (!this._instance) this._instance = new Config();
    return this._instance;
  }

  private store = new Map<string, ConfigValue>();
  private defaults: Record<string, ConfigValue> = {
    "debug": "error", // info for debug tests
    "passes": "ConstProp",
    "lang": "c",
    "color": true,
    "includes": false,
    "recompile": false,
    "casts": false,
    "vala.gir": "",
    "vala.vapi": "",
    "hardware.svd": "",
    "analysis.facts": "",
    "analysis.reachingdefs": true,
    "analysis.loops": true,
    "trycatch": true,
    "syscalls": true,
    "lift.callables": true,
    "inline": false,
    "inline.gotos": 5,
    "gotos": "auto",
    "export": false,
    "export.analysis": false,
    "output.format": "plain", // plain|json|offset|chelpers
  };
  // Possible values per key, shown by `pdqe.key=?` (r2 `e` semantics).
  // Keys listed here are queryable even without a default (e.g. tri-state
  // booleans like humanize where unset means "auto").
  private options: Record<string, string[]> = {
    "debug": ["debug", "info", "warn", "error"],
    "lang": [
      "c",
      "cpp",
      "objc",
      "python",
      "swift",
      "rust",
      "go",
      "dart",
      "java",
      "kotlin",
      "js",
      "ts",
      "csharp",
      "vala",
      "json",
      "sexp",
    ],
    "passes": ["ConstProp", "MemLift", "DCE"],
    "humanize": ["true", "false"],
    "color": ["true", "false"],
    "includes": ["true", "false"],
    "recompile": ["true", "false"],
    "casts": ["true", "false"],
    "dart.smi": ["true", "false"],
    "deadcode": ["true", "false"],
    "elide.arc": ["true", "false"],
    "analysis.reachingdefs": ["true", "false"],
    "analysis.loops": ["true", "false"],
    "trycatch": ["true", "false"],
    "syscalls": ["true", "false"],
    "lift.callables": ["true", "false"],
    "inline": ["true", "false"],
    "gotos": ["auto", "true", "false"],
    "export": ["false", "preview", "safe", "force", "true"],
    "export.analysis": ["true", "false"],
    "output.format": ["plain", "json", "offset", "chelpers"],
  };
  private listeners: Array<(key: string, value: ConfigValue) => void> = [];

  onChange(cb: (key: string, value: ConfigValue) => void): () => void {
    this.listeners.push(cb);
    return () => {
      const idx = this.listeners.indexOf(cb);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  private notify(key: string, value: ConfigValue) {
    for (const cb of this.listeners) {
      try {
        cb(key, value);
      } catch { /* ignore */ }
    }
  }

  has(key: string): boolean {
    return this.store.has(key) ||
      Object.prototype.hasOwnProperty.call(this.defaults, key) ||
      Object.prototype.hasOwnProperty.call(this.options, key);
  }

  /** True when the user assigned a value instead of using the default. */
  isExplicit(key: string): boolean {
    return this.store.has(key);
  }

  getOptions(key: string): string[] | undefined {
    return this.options[key];
  }

  get(key: string): ConfigValue | undefined {
    if (this.store.has(key)) return this.store.get(key);
    return this.defaults[key];
  }

  getString(key: string): string | undefined {
    const v = this.get(key);
    if (v === undefined || v === null) return undefined;
    return toStringValue(v);
  }

  getBoolean(key: string): boolean | undefined {
    const v = this.get(key);
    if (typeof v === "boolean") return v;
    if (typeof v === "string") return v.toLowerCase() === "true" || v === "1";
    if (typeof v === "number") return v !== 0;
    return undefined;
  }

  getNumber(key: string): number | undefined {
    const v = this.get(key);
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (typeof v !== "string" || v.trim() === "") return undefined;
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  getList(key: string): string[] {
    const v = this.getString(key) || "";
    if (!v) return [];
    return v.split(/[\,\s]+/).map((s) => s.trim()).filter(Boolean);
  }

  set(key: string, value: ConfigValue): void {
    this.store.set(key, value);
    this.notify(key, value);
  }

  setFromString(kv: string): { key: string; value: ConfigValue } | null {
    const eq = kv.indexOf("=");
    if (eq === -1) return null;
    const key = kv.slice(0, eq).trim();
    if (!this.has(key)) return null;
    const value = parseValue(kv.slice(eq + 1));
    this.set(key, value);
    return { key, value };
  }

  entries(): Array<[string, ConfigValue]> {
    const keys = new Set<string>([
      ...Object.keys(this.defaults),
      ...this.store.keys(),
    ]);
    return Array.from(keys).sort().map((k) => [k, this.get(k)!]);
  }

  toListing(): string {
    return this.entries().map(([k, v]) => `${k} = ${toStringValue(v)}`).join(
      "\n",
    );
  }
}

export const GlobalConfig = Config.instance;

/** Capture once before host reads or hooks. Shared by selected and inlined functions. */
export function analysisOptions(
  language = GlobalConfig.getString("lang") || "C",
) {
  return Object.freeze({
    language: language.toLowerCase(),
    passes: Object.freeze(GlobalConfig.getList("passes")),
    reachingDefs: GlobalConfig.getBoolean("analysis.reachingdefs") !== false,
    loops: GlobalConfig.getBoolean("analysis.loops") !== false,
    syscalls: GlobalConfig.getBoolean("syscalls") !== false,
    deadCode: GlobalConfig.getBoolean("deadcode") !== false,
    inline: GlobalConfig.getBoolean("inline") === true,
    callables: GlobalConfig.getBoolean("lift.callables") !== false,
    humanize: GlobalConfig.getBoolean("humanize"),
    casts: GlobalConfig.getBoolean("casts") === true,
    includes: GlobalConfig.getBoolean("includes") === true,
    dartSmi: GlobalConfig.getBoolean("dart.smi") !== false,
    recompile: GlobalConfig.getBoolean("recompile") === true,
    elideArc: GlobalConfig.getBoolean("elide.arc") !== false,
    gotos: GlobalConfig.getString("gotos") ?? "auto",
    inlineGotos: GlobalConfig.getNumber("inline.gotos") ?? 5,
    explicitInlineGotos: GlobalConfig.isExplicit("inline.gotos"),
    gir: GlobalConfig.getString("vala.gir"),
    vapi: GlobalConfig.getString("vala.vapi"),
    facts: GlobalConfig.getString("analysis.facts"),
    svd: GlobalConfig.getString("hardware.svd"),
    tryCatch: GlobalConfig.getBoolean("trycatch") !== false,
  });
}
export type AnalysisOptions = ReturnType<typeof analysisOptions>;
