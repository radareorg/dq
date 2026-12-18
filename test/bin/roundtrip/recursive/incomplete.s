// The primary tag distinguishes .number from the empty cases. Nothing
// here identifies an individual empty case. The other exit returns x0
// unchanged, even though its ret follows a constant return in memory.
.text
.globl _$s5Cases7partialySiAA6SingleOF
.p2align 2
_$s5Cases7partialySiAA6SingleOF:
    and w8, w1, #0xff
    cmp w8, #1
    b.ne Lpayload
    mov x0, #44
    ret
Lpayload:
    ret
