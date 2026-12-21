// Corpus for test/scripts/check-differential.ts. Every f_* function takes two
// integers, returns one and has no undefined behaviour for any input.
#include <stdint.h>
#define N __attribute__((noinline,used))
typedef uint32_t u32; typedef int32_t i32; typedef uint64_t u64; typedef int64_t i64; typedef uint8_t u8; typedef int8_t i8; typedef uint16_t u16; typedef int16_t i16;
// Keep the ELF entry point away from the functions under test.
N void _start(void) {}
N i32 f_absdiff(i32 a,i32 b){return a>b?(i32)((u32)a-(u32)b):(i32)((u32)b-(u32)a);}
N i32 f_clamp(i32 a,i32 b){if(a<-100)return -100;if(a>b)return b;return a;}
N i32 f_sdiv7(i32 a,i32 b){return a/7+b%7;}
N u32 f_udiv10(u32 a,u32 b){return a/10+b%10;}
N i32 f_sdivp2(i32 a,i32 b){return a/8+b%16;}
N i32 f_shifts(i32 a,i32 b){return (a>>(b&31))^(i32)((u32)a<<(b&15));}
N u32 f_rot(u32 a,u32 b){b&=31;return b?(a<<b)|(a>>(32-b)):a;}
N i32 f_narrow(i32 a,i32 b){return (i8)a+(i16)b;}
N u32 f_unarrow(u32 a,u32 b){return (u8)a*(u16)b;}
N i64 f_mulw(i32 a,i32 b){return (i64)a*b;}
N u32 f_mulhi(u32 a,u32 b){return (u32)(((u64)a*b)>>32);}
N i32 f_ucmp(u32 a,u32 b){return a<b?1:a==b?2:3;}
N i32 f_scmp(i32 a,i32 b){return a<b?1:a==b?2:3;}
N i32 f_andor(i32 a,i32 b){return ((a>0&&b>0)||(a<-5&&b<-5))?a:b;}
N i32 f_sumto(i32 a,i32 b){i32 s=0;for(i32 i=0;i<(a&63);i++)s+=i^b;return s;}
N i32 f_nested(i32 a,i32 b){i32 s=0;for(i32 i=0;i<(a&7);i++)for(i32 j=i;j<(b&7);j++)s+=i*j+1;return s;}
N u32 f_popcnt(u32 a,u32 b){u32 c=0;a^=b;while(a){a&=a-1;c++;}return c;}
N u32 f_gcd(u32 a,u32 b){a&=0xffff;b&=0xffff;while(b){u32 t=a%b;a=b;b=t;}return a;}
N i32 f_collatz(i32 a,i32 b){u32 n=(a&1023)+1;i32 c=0;while(n!=1&&c<(b&255)){n=(n&1)?3*n+1:n/2;c++;}return c;}
N i32 f_break(i32 a,i32 b){i32 s=0;for(i32 i=0;i<50;i++){if((i^a)%13==5)continue;if(s>(b&1023))break;s+=i;}return s;}
N i32 f_dowhile(i32 a,i32 b){u32 x=a;i32 n=0;do{x=x*31+b;n+=x&3;}while((x&0x3f)&&n<40&&(n+=1));return n;}
N i32 f_switch(i32 a,i32 b){switch(a&7){case 0:return b;case 1:return b+3;case 2:return b*2;case 3:return b^a;case 5:return -b;case 6:return ~b;default:return 9;}}
N i32 f_fall(i32 a,i32 b){i32 r=b&0xff;switch(a&7){case 0:r+=1;case 1:r*=2;break;case 4:r-=7;case 5:r^=a&15;break;default:r=1;}return r;}
N i32 f_goto(i32 a,i32 b){i32 r=0;a&=255;b&=255;if(a&1)goto x;r+=3;if(b&1)goto y;r+=5;x:r+=a;if(a>100)goto z;y:r^=b;z:return r;}
N i32 f_ternary(i32 a,i32 b){return a?b?1:2:b?3:4;}
N u64 f_mix64(u64 a,u64 b){a^=a>>33;a*=0xff51afd7ed558ccdULL;a^=b;a^=a>>29;return a;}
N i64 f_sext(i64 a,i64 b){return (i64)(i32)a+(i64)(i16)b;}
N i32 f_bitfield(i32 a,i32 b){return ((a>>5)&0x1f)|((b&0x3ff)<<7);}
N i32 f_sbf(i32 a,i32 b){return ((i32)((u32)a<<12)>>24)+b;}
N u32 f_bswap(u32 a,u32 b){return __builtin_bswap32(a)^__builtin_bswap16((u16)b);}
N i32 f_clz(u32 a,u32 b){return __builtin_clz(a|1)+__builtin_ctz(b|0x80000000u);}
N i32 f_minmax(i32 a,i32 b){i32 m=a<b?a:b,M=a<b?b:a;return (m&0xff)-(M&0xff);}
N i32 f_stackarr(i32 a,i32 b){i32 t[8];for(i32 i=0;i<8;i++)t[i]=(a>>i)&15;t[b&7]=77;i32 s=0;for(i32 i=0;i<8;i++)s=s*3+t[i];return s;}
N i32 f_sat(i32 a,i32 b){i32 r;if(__builtin_add_overflow(a,b,&r))return a<0?INT32_MIN:INT32_MAX;return r;}
N u32 f_fib(u32 a,u32 b){u32 x=0,y=1;for(a&=31;a;a--){u32 t=x+y;x=y;y=t;}return x^b;}
N u32 f_rec(u32 a,u32 b){a&=15;return a<2?a+(b&3):f_rec(a-1,b)+f_rec(a-2,b);}
N i32 f_call(i32 a,i32 b){return f_clamp(a,b&0xffff)+f_absdiff(b&0xffff,a&0xffff);}
N u32 f_adc(u64 a,u64 b){__uint128_t x=(__uint128_t)a*b;return (u32)(x>>64)^(u32)x;}
N i32 f_2exit(i32 a,i32 b){for(i32 i=0;i<32;i++){if((a>>i&1)&&(b>>i&1))return i;if(i>20&&!(a>>i&1))return -i;}return 99;}
N u32 f_crc(u32 a,u32 b){u32 c=~a;for(int i=0;i<8;i++)c=(c>>1)^(0xEDB88320u&-(c&1));return c^b;}
