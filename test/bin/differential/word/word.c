// Fixed-width register operations for 32-bit targets. Both inputs are live.
#include <stdint.h>
typedef uint32_t u32;
typedef int32_t i32;
#define N __attribute__((noinline, used))
N void _start(void) {}
N u32 f_word_add(u32 a, u32 b) { return a + b; }
N u32 f_word_sub(u32 a, u32 b) { return a - b; }
N u32 f_word_mix(u32 a, u32 b) { return (a ^ b) + (a & b); }
N u32 f_word_scale(u32 a, u32 b) { return a * 9 + b; }
N u32 f_word_mask(u32 a, u32 b) { return (a & 255) ^ (b & 65535); }
N u32 f_word_shl(u32 a, u32 b) { return a << (b & 31); }
N u32 f_word_shr(u32 a, u32 b) { return a >> (b & 31); }
N i32 f_word_sar(i32 a, u32 b) { return a >> (b & 31); }
N u32 f_word_rotate(u32 a, u32 b) { return ((a << 11) | (a >> 21)) ^ b; }
N u32 f_word_carry(u32 a, u32 b) { return a + b < a; }
