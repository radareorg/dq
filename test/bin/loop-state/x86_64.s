.text
.globl xor_bytes
.type xor_bytes,@function
xor_bytes:
    movl %edi, %eax
    jmp .Ltest
.Lbody:
    movzbl (%rsi), %ecx
    addq $1, %rsi
    xorl %ecx, %eax
.Ltest:
    movl %edx, %ecx
    subl $1, %edx
    testl %ecx, %ecx
    jne .Lbody
    ret
.size xor_bytes, .-xor_bytes

.globl xor_even
.type xor_even,@function
xor_even:
    movl %edi, %eax
    jmp .Leven_test
.Leven_body:
    movzbl (%rsi), %ecx
    testb $1, %cl
    jne .Leven_advance
    xorl %ecx, %eax
.Leven_advance:
    addq $1, %rsi
.Leven_test:
    movl %edx, %ecx
    subl $1, %edx
    testl %ecx, %ecx
    jne .Leven_body
    ret
.size xor_even, .-xor_even
