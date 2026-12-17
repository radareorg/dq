#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Optional Darwin arm64 comparison against installed builds with symbols.
// check-r2-native.ts ../radare2 ~/.local/lib/libr_util.dylib [core_ghidra.dylib]
const [checkout, library, pluginCpp] = Deno.args;
if (!checkout || !library) {
  throw Error(
    "Expected radare2 checkout, libr_util.dylib and optionally core_ghidra.dylib",
  );
}
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const dir = await Deno.makeTempDir({ prefix: "r2dq-native-" });
async function run(command: string, args: string[], timeout = 180000) {
  const result = await new Deno.Command(command, {
    args,
    cwd: dir,
    signal: AbortSignal.timeout(timeout),
  }).output();
  const decode = (b: Uint8Array) => new TextDecoder().decode(b);
  if (!result.success) {
    throw Error(
      command + " exited " + result.code + "\n" + decode(result.stderr) +
        decode(result.stdout),
    );
  }
  return decode(result.stdout);
}
async function recover(
  file: string,
  language: "c" | "cpp",
  symbols: string[],
  declarations: string[] = [],
) {
  const nm = await run("nm", ["-n", file]);
  const addresses = new Map(
    Array.from(nm.matchAll(/^([\da-f]+) [tT] (\S+)$/gm), (m) => [m[2], m[1]]),
  );
  const cmds = [`pdqe.lang=${language}`, "pdqe.color=false", "pdqe.casts=true"];
  for (const declaration of declarations) cmds.push("td " + declaration);
  for (const name of symbols) {
    const address = addresses.get(name);
    if (!address) throw Error("Missing " + name);
    cmds.push(`?e BEGIN-${name}`, `af @ 0x${address}`, `pdq @ 0x${address}`);
  }
  const output = await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-e",
    "scr.color=0",
    "-e",
    "bin.relocs.apply=true",
    "-i",
    plugin,
    "-qc",
    cmds.join(";"),
    file,
  ]);
  const bodies = output.split(/^BEGIN-\S+\s*$/m).slice(1);
  if (
    bodies.length !== symbols.length ||
    bodies.some((b) =>
      !/\breturn(?:;|\s)/.test(b) || /\b[cnzv]f\b|\bthis\s*=(?!=)/.test(b)
    )
  ) throw Error(output);
  return bodies.join("\n");
}
async function execute(
  language: "c" | "cpp",
  source: string,
  flags: string[] = [],
) {
  const file = "test." + language;
  await Deno.writeTextFile(dir + "/" + file, source);
  const c = language === "c";
  for (const opt of ["-O0", "-O2"]) {
    await run(c ? "cc" : "c++", [
      c ? "-std=gnu11" : "-std=c++17",
      opt,
      "-fsanitize=undefined",
      "-fno-sanitize-recover=all",
      file,
      ...flags,
      "-o",
      "check",
    ]);
    await run(dir + "/check", [], 10000);
    console.log("PASS " + language + " " + opt);
  }
}
// Use a fresh shared library so the host compiler supplies both ordinary
// calls and optimized branch or tail-call forms without changing test/bin.
async function checkCppCleanup() {
  const header = `
#include <cstdlib>
#include <cstdint>
#include <cassert>
struct Buffer {
  void *p;
  void clear();
  int clear_and_get(bool ready);
  void drop();
};
`;
  await Deno.writeTextFile(
    dir + "/cleanup.cpp",
    header + `
void Buffer::clear() {
  if (p) free(p);
  p = nullptr;
}
int Buffer::clear_and_get(bool ready) {
  if (ready) free(p);
  return ready ? 4 : 7;
}
void Buffer::drop() { free(p); }
`,
  );
  for (const opt of ["-O0", "-O2"]) {
    const file = dir + "/cleanup.dylib";
    await run("c++", [
      "-std=c++17",
      opt,
      "-dynamiclib",
      "cleanup.cpp",
      "-o",
      file,
    ]);
    const methods = await recover(file, "cpp", [
      "__ZN6Buffer5clearEv",
      "__ZN6Buffer13clear_and_getEb",
      "__ZN6Buffer4dropEv",
    ]);
    console.log("Checking Buffer methods compiled with " + opt);
    await execute(
      "cpp",
      header + `
static int releases;
static int data;
static void record_free(void *p) {
  assert(p == &data);
  releases++;
}
#define free record_free
${methods}
#undef free
int main() {
  Buffer b{&data};
  assert(b.clear_and_get(false) == 7 && !releases);
  assert(b.clear_and_get(true) == 4 && releases == 1);
  b.drop();
  assert(releases == 2);
  b.clear();
  assert(releases == 3 && !b.p);
  b.clear();
  assert(releases == 3 && !b.p);
}
`,
    );
  }
}

try {
  const util = await Deno.realPath(library);
  const include = await Deno.realPath(checkout + "/libr/include");
  const code = await recover(util, "c", [
    "_r_queue_is_empty",
    "_r_strbuf_is_empty",
    "_r_mem_is_zero",
    "_r_mem_is_printable",
    "_r_num_minmax_swap",
    "_r_range_overlap",
    "_r_strbuf_fini",
    "_r_queue_free",
    "_r_stack_free",
    "_r_mem_zero",
    "_r_list_new",
    "_r_strbuf_new",
  ], ["void r_mem_zero(void *p, size_t n)"]);
  await execute(
    "c",
    `
#include <r_util.h>
#include <assert.h>
// The unprefixed declaration must reach the Mach-O symbol through afsj.
void _r_mem_zero(void *, size_t);
// Check the recovered signatures and record which objects would be freed.
void _r_queue_free(uint64_t *);
void _r_stack_free(uint64_t *);
// Keep the inferred pointer returns. Resolve the file-local allocation
// helpers whose Mach-O duplicate suffixes vary between builds.
void *_r_list_new(void);
void *_r_strbuf_new(int64_t);
${
      [...new Set(code.match(/\b_r_new0(?:_\d+)?\b/g) ?? [])].map((name) =>
        "#define " + name + " r_new0"
      ).join("\n")
    }
#define _r_list_init r_list_init
#define _r_strbuf_set(b, s) r_strbuf_set((b), (const char *)(uintptr_t)(s))
// Match the raw indirect-call ABI recovered without a callback prototype.
static int visits;
static int32_t record_visit(uint64_t value) {
  assert(value == 10 + visits);
  visits++;
  return 0;
}
void _r_strbuf_fini(uint8_t *);
static void *released[2];
static int releases;
static void record_free(void *p) {
  assert(releases < 2);
  released[releases++] = p;
}
#define free record_free
${code}
#undef free
int main(void) {
  for (size_t n=0; n<=16; n++) {
    unsigned char actual[18], expected[18];
    memset(actual, 0xab, sizeof(actual));
    memcpy(expected, actual, sizeof(actual));
    r_mem_zero(expected+1, n);
    _r_mem_zero(actual+1, n);
    assert(!memcmp(actual, expected, sizeof(actual)));
  }
  RList *list = _r_list_new();
  assert(list && !list->head && !list->tail && !list->length && !list->free);
  r_list_free(list);
  const char *cases[] = { NULL, "abc", "longer than the inline string buffer" };
  for (int i = 0; i < 3; i++) {
    RStrBuf *sb = _r_strbuf_new((intptr_t)cases[i]);
    RStrBuf *expected = r_strbuf_new(cases[i]);
    assert(sb && sb->len == expected->len);
    assert(!strcmp(r_strbuf_get(sb), r_strbuf_get(expected)));
    r_strbuf_free(sb);
    r_strbuf_free(expected);
  }
  _r_queue_free(NULL);
  _r_strbuf_fini(NULL);
  assert(!releases);
  _r_stack_free(NULL);
  for (int top = -1; top < 3; top++) {
    for (int callback = 0; callback <= 1; callback++) {
      uint64_t elements[] = {10,11,12};
      RStack stack = {.elems=(void **)elements, .n_elems=3, .top=top};
      if (callback) {
        int32_t (*visit)(uint64_t) = record_visit;
        memcpy(&stack.free, &visit, sizeof(visit));
      }
      releases = visits = 0;
      _r_stack_free((uint64_t *)&stack);
      assert(visits == (callback ? top+1 : 0));
      assert(releases == 2 && released[0] == elements && released[1] == &stack);
    }
  }
  releases = 0;
  RQueue *q = r_queue_new(3);
  assert(q);
  _r_queue_free((uint64_t *)q);
  assert(releases == 2 && released[0] == q->elems && released[1] == q);
  r_queue_free(q);
  for (int weak=0; weak<=1; weak++) {
    releases = 0;
    char *data = malloc(8);
    assert(data);
    RStrBuf actual = {{'a','b'}, SIZE_MAX-1, data, SIZE_MAX, weak};
    RStrBuf expected = actual;
    if (!weak) expected.ptr = malloc(8);
    r_strbuf_fini(&expected);
    _r_strbuf_fini((uint8_t *)&actual);
    assert(releases == !weak && (weak || released[0] == data));
    assert(actual.ptr == expected.ptr && actual.len == expected.len);
    assert(actual.ptrlen == expected.ptrlen && actual.weakref == expected.weakref);
    assert(!memcmp(actual.buf, expected.buf, sizeof(actual.buf)));
    free(data);
  }
  RQueue queue = {0};
  RStrBuf buf = {0};
  const uint64_t values[] = {0, 1, 2, UINT32_MAX, 1ULL<<32, INT64_MAX, 1ULL<<63, UINT64_MAX};
  const int count = sizeof(values)/sizeof(*values);
  for (int i=0; i<count; i++) {
    queue.size = values[i];
    buf.len = values[i];
    assert(_r_queue_is_empty((intptr_t)&queue) == r_queue_is_empty(&queue));
    assert(_r_strbuf_is_empty((intptr_t)&buf) == r_strbuf_is_empty(&buf));
    for (int j=0; j<count; j++) {
      uint64_t x=values[i], y=values[j];
      ut64 a=x, b=y;
      r_num_minmax_swap(&a,&b);
      _r_num_minmax_swap(&x,&y);
      assert(x==a && y==b);
      for (int k=0; k<count; k++) for (int l=0; l<count; l++) {
        int d;
        uint32_t delta=0;
        int expected = r_range_overlap(values[i],values[j],values[k],values[l],&d);
        assert(_r_range_overlap(values[i],values[j],values[k],values[l],&delta) == expected);
        assert(delta == (uint32_t)d);
      }
    }
  }
  for (int n=-1; n<=8; n++) for (int i=0; i<8; i++) for (int byte=0; byte<256; byte++) {
    uint8_t bytes[8]={0};
    bytes[i] = byte;
    assert(_r_mem_is_zero(bytes,n) == r_mem_is_zero(bytes,n));
    memset(bytes,' ',sizeof(bytes));
    bytes[i] = byte;
    assert(_r_mem_is_printable((intptr_t)bytes,n) == r_mem_is_printable(bytes,n));
  }
}
`,
    ["-I" + include, util],
  );
  if (pluginCpp) {
    await checkCppCleanup();
    const methods = await recover(await Deno.realPath(pluginCpp), "cpp", [
      "__ZNK6ghidra7Address9isInvalidEv",
      "__ZNK6ghidra7AddresseqERKS0_",
      "__ZNK6ghidra7AddressneERKS0_",
    ]);
    // The two words model Address::base and Address::offset on this ABI.
    // Compare with the three inline predicates in the native address.hh.
    await execute(
      "cpp",
      `
#include <stdint.h>
#include <cassert>
namespace ghidra {
struct Address {
  uint64_t base, offset;
  int32_t isInvalid() const;
  uint32_t operator==(Address const&) const;
  int32_t operator!=(Address const&) const;
};
}
${methods}
int main() {
  const uint64_t cases[] = {0,1,1ULL<<32,1ULL<<63,UINT64_MAX};
  for(auto a:cases) for(auto b:cases) for(auto c:cases) for(auto d:cases) {
    const ghidra::Address left{a,b}, right{c,d};
    assert(left.isInvalid() == (a==0));
    assert((left==right) == (a==c && b==d));
    assert((left!=right) == (a!=c || b!=d));
  }
}
`,
    );
  }
} finally {
  await Deno.remove(dir, { recursive: true });
}
