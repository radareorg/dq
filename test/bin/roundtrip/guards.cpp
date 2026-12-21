#include "guards.hpp"

int protect(int x) {
    Guard a(x);
    Guard b(x + 1);
    return work(x);
}

int guarded(int x) {
    Guard a(x);
    try {
        return work(x);
    } catch (...) {
        throw;
    }
}

int checked(int x) {
    Guard a(x);
    Guard b(x + 1);
    try {
        if (!x) return 4;
        return work(x);
    } catch (...) {
        throw;
    }
}
