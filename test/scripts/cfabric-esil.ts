import { EsilParser } from "../../src/r2/esil.ts";

// Reuse the parser across instructions to exercise stack and diagnostic reset.
const parser = new EsilParser(new Map([["w0", 32], ["w1", 32]]));
for (
  const code of [
    "42,rax,=",
    "1,w1,+,w0,=",
    "1,rax,-,rbx,=",
    "0x12,rdx,=,rax,rbx,=",
    "8,rbp,-,[8],rax,=",
    "",
    "1,2,x1,=,x2,=",
    "0x4000,[4],w1,=",
    "BREAK",
    "GOTO",
    "1,=",
    "$$,rax,=",
  ]
) {
  const result = parser.liftAll(code, 64);
  console.log(
    code,
    result.complete,
    result.effects.map((effect) => effect.toString()).join("; "),
    result.unliftedTokens.join(","),
  );
}
