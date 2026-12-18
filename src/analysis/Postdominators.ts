// Nearest first, including the node itself. Limit both the recursion depth
// and the total size of the chains. Cycles need loop recovery first.
export function dagPostdominators<T>(
  entry: T,
  edges: (id: T) => readonly T[] | undefined,
): Map<T, T[]> | undefined {
  const post = new Map<T, T[]>();
  const active = new Set<T>();
  function visit(id: T): T[] | undefined {
    if (post.has(id)) return post.get(id);
    if (active.has(id) || active.size + post.size >= 128) return;
    const next = edges(id);
    if (!next) return;
    active.add(id);
    let common: T[] | undefined;
    for (const edge of next) {
      const path = visit(edge);
      if (!path) return;
      common = common?.filter((x) => path.includes(x)) ?? path;
    }
    active.delete(id);
    const path = [id, ...(common ?? [])];
    post.set(id, path);
    return path;
  }
  if (visit(entry)) return post;
}
