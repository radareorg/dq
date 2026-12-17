#include <stdio.h>

// GCC 13 completely peels these small loops even at -O1.
#if defined(__GNUC__) && !defined(__clang__)
#define KEEP_LOOP _Pragma("GCC unroll 1")
#else
#define KEEP_LOOP
#endif
int main(int argc, char **argv) {
	int grid[3][3];
	int i, j, total = 0;
	KEEP_LOOP
	for (i = 0; i < 3; i++)
		KEEP_LOOP
		for (j = 0; j < 3; j++)
			grid[i][j] = (i * 3 + j) * argc;
	KEEP_LOOP
	for (i = 0; i < 3; i++)
		total += grid[i][argc % 3];
	printf("total %d\n", total);
	return total;
}
