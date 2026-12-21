import type { Query } from "./Contract.ts";

export function readModel(
  query: Query,
  text: string,
): Record<string, string> | null {
  const result = JSON.parse(text);
  if (result?.status === "unsat") {
    if (query.requireSat) throw Error(query.requireSat);
    return null;
  }
  if (result?.status !== "sat") {
    throw Error(query.label + ": solver returned " + result?.status);
  }
  if (query.requireUnsat) throw Error(query.requireUnsat);
  for (const name of query.variables) {
    const value = result.model?.[name];
    if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
      throw Error("invalid model for " + name);
    }
  }
  return result.model;
}

export function exportQuery(query: Query): string {
  return "; " + JSON.stringify(query.label) + "\n" + query.smt + "(reset)";
}

export function report(
  query: Query,
  model: Record<string, string> | null,
): string {
  if (model === null) return "PROVED " + query.label;
  const entries = Object.entries(model).filter(([name, value]) =>
    name === "other" || BigInt(value) !== 0n
  );
  return "REFUTED " + query.label +
    "\n" +
    (query.regionStart
      ? "Registers at " + query.regionStart
      : query.variables.includes("post0")
      ? "Entry and post-call registers (postN = XN after BL)"
      : "Entry registers") +
    " (omitted registers are zero)\n" +
    JSON.stringify(Object.fromEntries(entries));
}
