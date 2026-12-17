#include <cstdio>

__attribute__((noinline)) int score(int x) {
	return x * 3;
}

__attribute__((noinline)) int score(int x, int y) {
	return score(x) + y;
}

int main(int argc, char **argv) {
	std::printf("score %d\n", score(argc, 7));
	return 0;
}
