// glibc _FORTIFY_SOURCE wrappers (`__printf_chk`, `__memcpy_chk`, ...) are
// the compiler's business, not the program's: render them as the plain call
// they stand for, without the bounds/flag arguments the wrapper adds.

/** Plain callee and the argument slots the fortified wrapper inserts. */
const FORTIFIED: Record<string, { plain: string; drop: number[] }> = {
  __printf_chk: { plain: "printf", drop: [0] },
  __fprintf_chk: { plain: "fprintf", drop: [1] },
  __sprintf_chk: { plain: "sprintf", drop: [1, 2] },
  __snprintf_chk: { plain: "snprintf", drop: [2, 3] },
  __vprintf_chk: { plain: "vprintf", drop: [0] },
  __vfprintf_chk: { plain: "vfprintf", drop: [1] },
  __vsprintf_chk: { plain: "vsprintf", drop: [1, 2] },
  __vsnprintf_chk: { plain: "vsnprintf", drop: [2, 3] },
  __memcpy_chk: { plain: "memcpy", drop: [3] },
  __memmove_chk: { plain: "memmove", drop: [3] },
  __memset_chk: { plain: "memset", drop: [3] },
  __mempcpy_chk: { plain: "mempcpy", drop: [3] },
  __strcpy_chk: { plain: "strcpy", drop: [2] },
  __stpcpy_chk: { plain: "stpcpy", drop: [2] },
  __strncpy_chk: { plain: "strncpy", drop: [3] },
  __strcat_chk: { plain: "strcat", drop: [2] },
  __strncat_chk: { plain: "strncat", drop: [3] },
  __fgets_chk: { plain: "fgets", drop: [1] },
  __fread_chk: { plain: "fread", drop: [1] },
  __read_chk: { plain: "read", drop: [3] },
  __getcwd_chk: { plain: "getcwd", drop: [2] },
  __realpath_chk: { plain: "realpath", drop: [2] },
  __longjmp_chk: { plain: "longjmp", drop: [] },
};

/**
 * The plain call a fortified glibc symbol stands for, with the wrapper's
 * extra argument slots removed; undefined for any other callee.
 */
export function fortifiedCall(
  name: string,
  args: any[],
): { name: string; args: any[] } | undefined {
  const base = name.replace(/^.*\./, "").replace(/^_(?=__)/, "");
  // own keys only: a Dart or JS method named toString or constructor must not
  // find Object.prototype's function, which has no drop list
  if (!Object.prototype.hasOwnProperty.call(FORTIFIED, base)) return undefined;
  const entry = FORTIFIED[base];
  return {
    name: entry.plain,
    args: args.filter((_, i) => !entry.drop.includes(i)),
  };
}
