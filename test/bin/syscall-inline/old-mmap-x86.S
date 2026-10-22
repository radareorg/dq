// Linux i386 syscall 90 takes one structure pointer, unlike mmap2 (192).
.text
.global _start
.type _start, %function
_start:
    sub $24, %esp
    movl $0, (%esp)
    movl $4096, 4(%esp)
    movl $3, 8(%esp)
    movl $34, 12(%esp)
    movl $-1, 16(%esp)
    movl $0, 20(%esp)
    mov %esp, %ebx
    mov $90, %eax
    int $0x80
    add $24, %esp
    ret
.size _start, .-_start
