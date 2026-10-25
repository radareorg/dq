.text
.globl xor_bytes
.type xor_bytes,%function
xor_bytes:
    b .Ltest
.Lbody:
    ldrb w9, [x1]
    add x1, x1, #1
    eor w0, w0, w9
.Ltest:
    mov w9, w2
    sub w2, w2, #1
    cmp w9, #0
    b.ne .Lbody
    ret
.size xor_bytes, .-xor_bytes
