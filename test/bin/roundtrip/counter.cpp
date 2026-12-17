#include "counter.hpp"

int Counter::advance() {
	value += step;
	return value;
}

int Counter::get() const {
	return value;
}
