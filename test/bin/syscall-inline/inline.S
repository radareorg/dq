// Freestanding Linux analysis fixtures. Build with Zig; do not execute.
.text
.global _start
.global syscall_socket
.global syscall_mmap
.global syscall_exit
.global ipv4_literal
.type syscall_socket, %function
.type syscall_mmap, %function
.type syscall_exit, %function
.type ipv4_literal, %function

#if defined(__x86_64__)
_start:
syscall_socket:
    mov $2, %edi
    mov $1, %esi
    xor %edx, %edx
    mov $41, %eax
    syscall
    mov %rax, %rdi
    sub $16, %rsp
    movl $0x5c110002, (%rsp)
    movl $0x0100007f, 4(%rsp)
    movq $0, 8(%rsp)
    mov %rsp, %rsi
    mov $16, %edx
    mov $42, %eax
    syscall
    add $16, %rsp
    ret
.size syscall_socket, .-syscall_socket
syscall_mmap:
    xor %edi, %edi
    mov $4096, %esi
    mov $3, %edx
    mov $34, %r10d
    mov $-1, %r8
    xor %r9d, %r9d
    mov $9, %eax
    syscall
    ret
.size syscall_mmap, .-syscall_mmap
syscall_exit:
    mov $-1, %edi
    mov $60, %eax
    syscall
    ret
.size syscall_exit, .-syscall_exit
ipv4_literal:
    mov $0x0100007f, %eax
    ret
.size ipv4_literal, .-ipv4_literal
#elif defined(__i386__)
_start:
syscall_socket:
    mov $2, %ebx
    mov $1, %ecx
    xor %edx, %edx
    mov $359, %eax
    int $0x80
    mov %eax, %ebx
    sub $16, %esp
    movl $0x5c110002, (%esp)
    movl $0x0100007f, 4(%esp)
    movl $0, 8(%esp)
    movl $0, 12(%esp)
    mov %esp, %ecx
    mov $16, %edx
    mov $362, %eax
    int $0x80
    add $16, %esp
    ret
.size syscall_socket, .-syscall_socket
syscall_mmap:
    xor %ebx, %ebx
    mov $4096, %ecx
    mov $3, %edx
    mov $34, %esi
    mov $-1, %edi
    xor %ebp, %ebp
    mov $192, %eax
    int $0x80
    ret
.size syscall_mmap, .-syscall_mmap
syscall_exit:
    mov $-1, %ebx
    mov $1, %eax
    int $0x80
    ret
.size syscall_exit, .-syscall_exit
ipv4_literal:
    mov $0x0100007f, %eax
    ret
.size ipv4_literal, .-ipv4_literal
#elif defined(__aarch64__)
_start:
syscall_socket:
    mov x0, 2
    mov x1, 1
    mov x2, 0
    mov x8, 198
    svc 0
    sub sp, sp, 16
    mov w3, 2
    movk w3, 0x5c11, lsl 16
    str w3, [sp]
    mov w3, 0x7f
    movk w3, 0x0100, lsl 16
    str w3, [sp, 4]
    str xzr, [sp, 8]
    mov x1, sp
    mov x2, 16
    mov x8, 203
    svc 0
    add sp, sp, 16
    ret
.size syscall_socket, .-syscall_socket
syscall_mmap:
    mov x0, 0
    mov x1, 4096
    mov x2, 3
    mov x3, 34
    mov x4, -1
    mov x5, 0
    mov x8, 222
    svc 0
    ret
.size syscall_mmap, .-syscall_mmap
syscall_exit:
    mov w0, -1
    mov x8, 93
    svc 0
    ret
.size syscall_exit, .-syscall_exit
ipv4_literal:
    // One instruction provides an exact IPv4 hint target (127.0.0.0).
    mov w0, 127
    ret
.size ipv4_literal, .-ipv4_literal
#elif defined(__mips__)
.set noreorder
_start:
syscall_socket:
    li $a0, 2
    li $a1, 1
    li $a2, 0
    li $v0, 4183
    syscall
    move $a0, $v0
    addiu $sp, $sp, -32
#if defined(__MIPSEB__)
    li $t0, 0x0002115c
    sw $t0, 0($sp)
    li $t0, 0x7f000001
#else
    li $t0, 0x5c110002
    sw $t0, 0($sp)
    li $t0, 0x0100007f
#endif
    sw $t0, 4($sp)
    sw $zero, 8($sp)
    sw $zero, 12($sp)
    move $a1, $sp
    li $a2, 16
    li $v0, 4170
    syscall
    addiu $sp, $sp, 32
    jr $ra
    nop
.size syscall_socket, .-syscall_socket
syscall_mmap:
    move $a0, $zero
    li $a1, 4096
    li $a2, 3
    li $a3, 34
    addiu $sp, $sp, -32
    li $t0, -1
    sw $t0, 16($sp)
    sw $zero, 20($sp)
    li $v0, 4090
    syscall
    addiu $sp, $sp, 32
    jr $ra
    nop
.size syscall_mmap, .-syscall_mmap
syscall_exit:
    li $a0, -1
    li $v0, 4001
    syscall
    jr $ra
    nop
.size syscall_exit, .-syscall_exit
ipv4_literal:
    li $v0, 127
    jr $ra
    nop
.size ipv4_literal, .-ipv4_literal
#endif
