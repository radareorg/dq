// In a DAG, a block's immediate postdominator is the nearest common
// ancestor of its successors in the postdominator tree. Build it in
// postorder so a long straight-line tail needs only one link per block.
export function dagPostdominators<T>(
  entry: T,
  edges: (id: T) => readonly T[] | undefined,
) {
  const parent = new Map<T, T>();
  const depth = new Map<T, number>();
  function common(nodes: readonly T[]): T | undefined {
    let a = nodes[0];
    for (let i = 1; i < nodes.length; i++) {
      let b = nodes[i];
      while (a !== b) {
        const da = depth.get(a), db = depth.get(b);
        // Different roots end at different exits.
        if (da === undefined || db === undefined || (!da && !db)) return;
        if (da >= db) a = parent.get(a)!;
        if (db >= da) b = parent.get(b)!;
      }
    }
    return a;
  }

  const active = new Set<T>();
  const stack: { id: T; next: readonly T[]; index: number }[] = [];
  function enter(id: T) {
    if (active.has(id) || active.size + depth.size >= 4096) return false;
    const next = edges(id);
    if (!next) return false;
    active.add(id);
    stack.push({ id, next, index: 0 });
    return true;
  }
  if (!enter(entry)) return;
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.index < top.next.length) {
      const child = top.next[top.index++];
      if (!depth.has(child) && !enter(child)) return;
      continue;
    }
    const join = common(top.next);
    if (join !== undefined) parent.set(top.id, join);
    depth.set(top.id, join === undefined ? 0 : depth.get(join)! + 1);
    active.delete(top.id);
    stack.pop();
  }
  return { parent, common };
}
