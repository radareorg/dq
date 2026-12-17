// The compiler sees the actual definitions via -include. This avoids
// guessing the recovered parameter and return types in a separate driver.
#include <stdint.h>
#include <stdio.h>
#include <limits.h>

#if defined(REBUILT) && defined(__APPLE__)
#define FN(name) _##name
#else
#define FN(name) name
#endif

int main(void) {
	static const int edges[] = {
		0, -1, 1, -2, 2, -5, -6, 9, 10, 11, 29, 30, 31, 255, 256, INT_MIN, INT_MAX
	};
	uint32_t state = 42;
	for (unsigned i = 0; i < 1024; i++) {
		state = state * 1664525u + 1013904223u;
		int x = i < sizeof(edges) / sizeof(*edges) ? edges[i] : (int)state;
		unsigned y = i * 713u;
		unsigned result = FN(cancel)(x, y);
		char text[] = "9a0z12";
		text[2] = (char)x;
		printf("%d %u %u %u %d %d %u %d %d %d %d\n", x, result,
			(unsigned)FN(consecutive)(x), (unsigned)FN(separated)(x),
			(int)FN(limit)(x), (int)FN(distance)(x / 2, (int)y),
			(unsigned)FN(pack)(x, y), (int)FN(grade)(x),
			(int)FN(halves)(x), (int)FN(eighths)(x), (int)FN(digits)((void *)text));
	}
	return 0;
}
