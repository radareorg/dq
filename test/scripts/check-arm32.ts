#!/usr/bin/env -S deno run --allow-read --allow-run
// Independently assembled ARM/Thumb examples; no firmware input is used.
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
async function decompile(
  hex: string,
  bits: number,
  signature: string,
): Promise<string> {
  const result = await new Deno.Command("r2", {
    args: [
      "-NN",
      "-a",
      "arm",
      "-b",
      String(bits),
      "-m",
      "0x1000",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `wx ${hex};af;afs ${signature};pdqe.export=false;pdqe.lang=cpp;pdq`,
      "malloc://128",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) throw Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}
function assert(name: string, okay: boolean, code: string): void {
  if (!okay) throw Error(`FAIL ${name}\n${code}`);
  console.log(`PASS ${name}`);
}
// A fresh session stays unanalyzed. Only the explicit af below creates a
// function; pdq must use that function without adding any others.
const session = await new Deno.Command("r2", {
  args: [
    "-NN",
    "-a",
    "arm",
    "-b",
    "32",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    "pdqe.casts=true > /dev/null",
    "-qc",
    "wx 2a00a0e31eff2fe1;aflc;pdq;aflc;af;afs int answer(void);pdqe.export=false;pdq;aflc",
    "malloc://32",
  ],
  stdout: "piped",
  stderr: "piped",
}).output();
const sessionOut = new TextDecoder().decode(session.stdout);
const sessionErr = new TextDecoder().decode(session.stderr);
assert(
  "pdq leaves a fresh session unanalyzed and explains the required explicit analysis",
  session.success &&
    (sessionOut + sessionErr).includes("run af or aaa first") &&
    JSON.stringify(sessionOut.match(/^\d+$/gm)) === '["0","0","1"]' &&
    sessionOut.includes("return 42;"),
  sessionOut + sessionErr,
);
// push {r4,lr}; ldr r4,[r1]; strb r2,[r0,r4]; add r4,1;
// str r4,[r1]; pop {r4,pc}. The Thumb variant uses ADDS.
for (
  const [bits, hex] of [
    [32, "10402de9004091e50420c0e7014084e2004081e51080bde8"],
    [16, "10b50c680255641c0c6010bd"],
  ] as const
) {
  const code = await decompile(
    hex,
    bits,
    "void encode(unsigned char *buffer, int &offset, unsigned char value)",
  );
  assert(
    `${bits}-bit instruction mode preserves the byte store and C++ reference update`,
    /buffer\[.*\] = value;/.test(code) && /offset = r4;/.test(code) &&
      !code.includes("*(offset)"),
    code,
  );
  assert(
    `${bits}-bit instruction mode lifts register-list epilogues completely`,
    !code.includes("unknown_effect") && !/\b(?:sp|lr|pc)\b/.test(code),
    code,
  );
}
// cmp r0,7; movls r0,11; movhi r0,22; bx lr
const conditional = await decompile(
  "070050e30b00a0931600a0831eff2fe1",
  32,
  "int choose(unsigned int value)",
);
assert(
  "predicated ARM writes retain both values and a return value",
  conditional.includes("11") && conditional.includes("22") &&
    /return [^;]+;/.test(conditional) &&
    !conditional.includes("unknown_effect"),
  conditional,
);
assert(
  "predicate flags are defined before the later conditional instruction reads them",
  conditional.includes("bool zf =") && conditional.includes("bool cf ="),
  conditional,
);
// ldr r0,[pc,0]; bx lr; .word 42
const literal = await decompile("004870472a000000", 16, "int literal(void)");
assert(
  "Thumb literal loads use the aligned PC and actual binary byte order",
  literal.includes("return 42;") && !literal.includes("unknown_effect"),
  literal,
);
