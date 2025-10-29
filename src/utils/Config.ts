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
    "reflow.debug": "error", // info for debug tests
    "reflow.passes": "ConstProp",
    "reflow.lang": "C",
    "reflow.analysis.reachingdefs": true,
    "reflow.analysis.loops": true,
    "reflow.export": true,
    "reflow.output.format": "plain", // plain|json|offset|chelpers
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
      Object.prototype.hasOwnProperty.call(this.defaults, key);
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
