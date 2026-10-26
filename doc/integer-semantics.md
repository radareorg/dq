# Native integer and address semantics

Machine arithmetic facts are independent of inferred source-language types.
`IRExpression.integer` records the operation's width, signed interpretation,
wrapping behavior, and (for ASR/rotates) operand width. Registers and memory
loads retain their storage widths. ESIL arithmetic normally uses 64 bits even
when a subsequent register write keeps only 8, 16 or 32 bits. `L*` needs a
128-bit intermediate to retain both product halves.

The lifter attaches these facts to integer operations. IR rewriting and reaching
definitions preserve them, and expression mapping carries them into the AST. C
type propagation cannot redefine their arithmetic meaning. Folding uses BigInt
with explicit widths; unannotated legacy expressions retain the conservative
folding rules rather than acquiring guessed machine semantics.

The C backend uses unsigned arithmetic for modular calculations, preserves
narrow writes when inlining register values, and emits helpers for dynamic
shifts, rotates, sign extension and division. Helper arguments evaluate once,
including when the input is a volatile device access. Shift counts outside the
ESIL width yield zero or sign fill; architecture-specific count masks remain
explicit operands. Signed division overflow is handled without C overflow.
Division helpers model ESIL's numeric result, not its separate trap state.

`IRMemoryRef.address` records address width and byte units separately from
access width. Proven entry pointer parameters seed address-value recovery;
copying or adding byte offsets retains those facts. Recovered pointer arithmetic
uses `uintptr_t`, avoiding C's implicit multiplication by pointee size. A weak
register temporary carrying a lifted pointer uses host pointer storage when the
recovered C is compiled. A register write retaining all target address bits
preserves that representation, while genuine narrower conversions and pointer
masks remain observable. This does not make numeric target addresses
automatically refer to mapped host memory.

`make -C test integer-runtime` checks thirteen x86-64 instruction samples and
seven explicit ESIL/IR cases in 295,920 executions of recovered C with UBSan at
`-O0`, `-O2`, and `-O3`. The samples cover wrapping arithmetic, narrow
multiplication, shifts, rotates, and signed/unsigned comparisons.
`make -C test address-runtime` adds 1,152 checks for byte offsets through word
pointers, scaled loads, pointer-to-integer conversion, intentional pointer
masking, unsigned byte loads through signed `char *`, and a lifted 32-bit V850
pointer. Both targets run in `make test`; no existing test binary is rebuilt.
