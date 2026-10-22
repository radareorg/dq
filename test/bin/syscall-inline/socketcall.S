// Analysis-only Linux socketcall vectors, including a deliberately missing slot.
.text
.global _start
.global vector_socket
.global vector_bind
.global vector_incomplete
.type vector_socket, %function
.type vector_bind, %function
.type vector_incomplete, %function

#if defined(__i386__)
_start:
vector_socket:
    push $0
    push $1
    push $2
    mov %esp, %ecx
    mov $1, %ebx
    mov $102, %eax
    int $0x80
    add $12, %esp
    ret
.size vector_socket, .-vector_socket
vector_bind:
    sub $28, %esp
    movl $0x5c110002, 12(%esp)
    movl $0x0100007f, 16(%esp)
    movl $0, 20(%esp)
    movl $0, 24(%esp)
    lea 12(%esp), %eax
    movl $7, (%esp)
    mov %eax, 4(%esp)
    movl $16, 8(%esp)
    mov %esp, %ecx
    mov $2, %ebx
    mov $102, %eax
    int $0x80
    add $28, %esp
    ret
.size vector_bind, .-vector_bind
vector_incomplete:
    sub $12, %esp
    movl $2, (%esp)
    movl $1, 4(%esp)
    mov %esp, %ecx
    mov $1, %ebx
    mov $102, %eax
    int $0x80
    add $12, %esp
    ret
.size vector_incomplete, .-vector_incomplete
#elif defined(__mips__)
.set noreorder
_start:
vector_socket:
    addiu $sp, $sp, -12
    addiu $t0, $zero, 2
    sw $t0, 0($sp)
    addiu $t0, $zero, 1
    sw $t0, 4($sp)
    sw $zero, 8($sp)
    addu $a1, $sp, $zero
    addiu $a0, $zero, 1
    addiu $v0, $zero, 4102
    syscall
    addiu $sp, $sp, 12
    jr $ra
    nop
.size vector_socket, .-vector_socket
vector_bind:
    addiu $sp, $sp, -28
#if defined(__MIPSEB__)
    lui $t0, 0x0002
    ori $t0, $t0, 0x115c
    sw $t0, 12($sp)
    lui $t0, 0x7f00
    ori $t0, $t0, 0x0001
#else
    lui $t0, 0x5c11
    ori $t0, $t0, 0x0002
    sw $t0, 12($sp)
    lui $t0, 0x0100
    ori $t0, $t0, 0x007f
#endif
    sw $t0, 16($sp)
    sw $zero, 20($sp)
    sw $zero, 24($sp)
    addiu $t0, $zero, 7
    sw $t0, 0($sp)
    addiu $t0, $sp, 12
    sw $t0, 4($sp)
    addiu $t0, $zero, 16
    sw $t0, 8($sp)
    addu $a1, $sp, $zero
    addiu $a0, $zero, 2
    addiu $v0, $zero, 4102
    syscall
    addiu $sp, $sp, 28
    jr $ra
    nop
.size vector_bind, .-vector_bind
vector_incomplete:
    addiu $sp, $sp, -12
    addiu $t0, $zero, 2
    sw $t0, 0($sp)
    addiu $t0, $zero, 1
    sw $t0, 4($sp)
    addu $a1, $sp, $zero
    addiu $a0, $zero, 1
    addiu $v0, $zero, 4102
    syscall
    addiu $sp, $sp, 12
    jr $ra
    nop
.size vector_incomplete, .-vector_incomplete
#endif
