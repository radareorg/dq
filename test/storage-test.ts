import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRMemoryRef, IRRegister } from "../src/ir/IR.ts";
import { mayAlias, sameStorage, storageOverlaps } from "../src/ir/Storage.ts";

const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "SP", reg: "top" }],
  reg_info: [
    { name: "top", offset: 0, size: 32, aliases: ["other_top"] },
    { name: "part", offset: 8, size: 8 },
    { name: "cursor", offset: 32, size: 32 },
    { name: "index", offset: 64, size: 32 },
  ],
});
const reg = (name: string) => new IRRegister(name, 32);
const top = reg("top"), alias = reg("other_top"), index = reg("index");
const mem = (offset: number, bits = 32, base = top, idx?: IRRegister) =>
  new IRMemoryRef(base, offset, idx, idx ? 4 : 1, bits);

function check(
  name: string,
  left: IRMemoryRef | IRRegister,
  right: IRMemoryRef | IRRegister,
  expected: "exact" | "overlap" | "possible" | "disjoint",
) {
  for (const [a, b] of [[left, right], [right, left]]) {
    if (
      sameStorage(a, b, arch) !== (expected === "exact") ||
      storageOverlaps(a, b, arch) !==
        (expected === "exact" || expected === "overlap") ||
      mayAlias(a, b, arch) !== (expected !== "disjoint")
    ) throw Error(name);
  }
  console.log("PASS " + name);
}

const temp = reg("top");
temp.temporary = true;
check("equivalent register views", top, alias, "exact");
check("shifted register", top, new IRRegister("part", 8), "overlap");
check("temporary with a register spelling", top, temp, "disjoint");
check("register and its pointee", top, mem(0), "disjoint");
check(
  "different pointers can alias",
  mem(0),
  mem(16, 32, reg("cursor")),
  "possible",
);
check("same starting byte, different width", mem(0), mem(0, 8), "overlap");
check("negative displacement", mem(-3), mem(0), "overlap");
check("adjacent slices", mem(-4), mem(0), "disjoint");
check("address wrap", mem(0xfffffffe), mem(0), "overlap");
check("same wrapped displacement", mem(0xfffffffc), mem(-4), "exact");
check(
  "normalized widths",
  mem(0),
  new IRMemoryRef(alias, 0, undefined, 1, 4, undefined, "bytes"),
  "exact",
);
check("missing width", mem(0), new IRMemoryRef(top, 8), "possible");
check(
  "rounded displacement",
  mem(0),
  mem(Number.MAX_SAFE_INTEGER + 1),
  "possible",
);
const indexed = mem(0, 32, alias, index);
check("fixed and indexed", mem(0), indexed, "possible");
check("same index expression", indexed, mem(0, 32, top, reg("index")), "exact");
check("same index, next word", indexed, mem(4, 32, top, index), "disjoint");
for (const field of ["scale", "indexSignedBits", "addressMask"] as const) {
  const changed = mem(0, 32, top, index);
  changed[field] = 8;
  check(field, indexed, changed, "possible");
}
const old = reg("index");
old.readAt = 0;
check("different index read", indexed, mem(0, 32, top, old), "possible");
const masked = mem(8), other = mem(12);
masked.addressMask = other.addressMask = -8;
check("mask can erase a displacement", masked, other, "possible");
