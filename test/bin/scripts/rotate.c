#include <stdint.h>

__attribute__((noinline)) uint64_t rotate64(uint64_t value) {
	return (value << 13) | (value >> 51);
}

int main(void) {
	return (int)rotate64(3);
}
