#pragma once

struct Counter {
	int value;
	int step;
	int advance();
	int get() const;
};
