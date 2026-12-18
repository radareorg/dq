// Keep the consumer and the epilogue shared even when swiftc would
// duplicate them or turn the calls into tail branches.
.text
.globl _$s6Shapes6sharedySdSi_S2dtF
.p2align 2
_$s6Shapes6sharedySdSi_S2dtF:
    stp x29, x30, [sp, #-16]!
    mov x29, sp
    cbz x0, Lnone
    bl _$s6Shapes8makePairyAA0C0VSgSi_S2dtF
    b Lconsume
Lnone:
    mov x0, #0
    mov x1, #0
    mov w2, #1
Lconsume:
    bl _$s6Shapes8readPairySdAA0C0VSgF
    ldp x29, x30, [sp], #16
    ret
.globl _$s6Shapes6mergedyAA4PairVSgSi_S2dtF
.p2align 2
_$s6Shapes6mergedyAA4PairVSgSi_S2dtF:
    stp x29, x30, [sp, #-16]!
    mov x29, sp
    cbz x0, Labsent
    bl _$s6Shapes8makePairyAA0C0VSgSi_S2dtF
    b Ldone
Labsent:
    mov x0, #0
    mov x1, #0
    mov w2, #1
Ldone:
    ldp x29, x30, [sp], #16
    ret
