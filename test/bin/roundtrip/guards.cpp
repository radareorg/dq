#include "guards.hpp"

int protect(int x) {
    Guard a(x);
    Guard b(x + 1);
    return work(x);
}
