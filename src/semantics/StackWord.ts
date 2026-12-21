// The caller resolves the frame base and restricts access to private slots.
// Registers and stack words share a snapshot, but calls may kill only registers.
export function transferStackWord<T>(
  state: Map<string, T>,
  reg: string,
  load: boolean,
  offset: number,
  size: 4 | 8,
  bytes: number,
) {
  if (
    !Number.isSafeInteger(offset) || offset < 0 || offset % size ||
    offset + size > bytes
  ) return false;
  const slot = "slot" + offset + "/" + size;
  const value = state.get(load ? slot : reg);
  if (value === undefined) return false;
  if (!load) {
    // Invalidate every overlapping view, including the other half of a wide store.
    state.delete("slot" + (offset - offset % 8) + "/8");
    state.delete("slot" + offset + "/4");
    if (size === 8) state.delete("slot" + (offset + 4) + "/4");
  }
  state.set(load ? reg : slot, value);
  return true;
}
