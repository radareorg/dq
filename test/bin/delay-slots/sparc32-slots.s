/* SPARC V8, big endian. Function-local branches/calls have resolved offsets. */
.section ".text"
.align 4

.global delay_sparc_call
.type delay_sparc_call,#function
delay_sparc_call:
  sub %sp, 96, %sp
  st %o7, [%sp + 92]
  mov 5, %o0
  call .Lidentity
   add %o0, 7, %o0
  ld [%sp + 92], %o7
  retl
   add %sp, 96, %sp
.size delay_sparc_call, .-delay_sparc_call

.global delay_sparc_return_store
.type delay_sparc_return_store,#function
delay_sparc_return_store:
  retl
   st %o1, [%o0]
.size delay_sparc_return_store, .-delay_sparc_return_store

.global delay_sparc_branch_capture
.type delay_sparc_branch_capture,#function
delay_sparc_branch_capture:
  cmp %o0, 0
  be .Lcaptured_zero
   mov 1, %o0
  mov 2, %o0
.Lcaptured_zero:
  retl
   nop
.size delay_sparc_branch_capture, .-delay_sparc_branch_capture

.global delay_sparc_annul_store
.type delay_sparc_annul_store,#function
delay_sparc_annul_store:
  cmp %o0, 0
  be,a .Lannul_taken
   st %o2, [%o1]
  retl
   nop
.Lannul_taken:
  retl
   nop
.size delay_sparc_annul_store, .-delay_sparc_annul_store

.global delay_sparc_annul_never
.type delay_sparc_annul_never,#function
delay_sparc_annul_never:
  ba,a .Lannul_done
   st %o1, [%o0]
.Lannul_done:
  retl
   nop
.size delay_sparc_annul_never, .-delay_sparc_annul_never

.global delay_sparc_identity
.type delay_sparc_identity,#function
delay_sparc_identity:
.Lidentity:
  retl
   nop
.size delay_sparc_identity, .-delay_sparc_identity
