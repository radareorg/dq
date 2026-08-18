#include <stdio.h>
#include <stdint.h>

__attribute__((noinline)) uint64_t mix(uint64_t a, int64_t b) {
	return (a >> 3) + (uint64_t)(b / 5);
}

int main(int argc, char **argv) {
	uint64_t big = 0x123456789abcdef0ULL + (uint64_t)argc;
	printf("mix %llu\n", (unsigned long long)mix(big, -argc));
	return 0;
}
