// Built afresh for each optimization level. Unsigned arithmetic wraps.
#include <stdint.h>

#define LEAF __attribute__((noinline, used))

LEAF unsigned cancel(unsigned x, unsigned y) {
	unsigned dead = x * 3 + 9;
	dead ^= y;
	unsigned a = x ^ y;
	unsigned b = a ^ y;
	unsigned c = (b + 13) - 13;
	return c + y + 4;
}

LEAF unsigned consecutive(unsigned x) {
	unsigned a = x + 33;
	unsigned b = (x ^ x) | (a & 0);
	if ((x * (x + 1)) & 1) {
		return 777;
	}
	return (a ^ b) - 33;
}

LEAF unsigned separated(unsigned x) {
	if ((x * (x + 2)) & 1) {
		return 777;
	}
	return x + 1;
}

LEAF int limit(int x) {
	if (x < -5) {
		return -5;
	}
	return x > 30 ? 30 : x;
}

LEAF int distance(int x, int y) {
	return x > y ? x - y : y - x;
}

LEAF unsigned pack(unsigned a, unsigned b) {
	return ((a & 255) << 8) | (b & 255);
}

LEAF int grade(int x) {
	return x < 0 ? -1 : x < 10 ? 2 : x < 30 ? 4 : 8;
}

LEAF int halves(int x) {
	return x / 2;
}

LEAF int eighths(int x) {
	return x / 8;
}

LEAF int digits(const char *p) {
	int count = 0;
	while (*p) {
		if (*p >= '0' && *p <= '9') {
			count++;
		}
		p++;
	}
	return count;
}
