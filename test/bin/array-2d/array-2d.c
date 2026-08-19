#include <stdio.h>
int main(int argc, char **argv) {
	int grid[3][3];
	int i, j, total = 0;
	for (i = 0; i < 3; i++)
		for (j = 0; j < 3; j++)
			grid[i][j] = (i * 3 + j) * argc;
	for (i = 0; i < 3; i++)
		total += grid[i][argc % 3];
	printf("total %d\n", total);
	return total;
}
