#include "counter.hpp"
#include <cstdio>

int main(int argc, char **argv) {
	Counter c{argc, argc - 2};
	int first = c.advance();
	int second = c.advance();
	std::printf("%d %d %d\n", first, second, c.get());
	return c.get();
}
