#include "catches.hpp"

int classify(int x) {
    try {
        return risk(x);
    } catch (int value) {
        return value + 1;
    } catch (const std::logic_error &) {
        return -1;
    } catch (...) {
        return -2;
    }
}

int integer_only(int x) {
    try {
        return risk(x);
    } catch (int value) {
        return value;
    }
}

int fallback(int x) {
    try {
        return risk(x);
    } catch (...) {
        return -1;
    }
}

int propagate(int x) {
    try {
        return risk(x);
    } catch (const std::logic_error &) {
        throw;
    } catch (...) {
        return 7;
    }
}

int nested(int x) {
    try {
        try {
            return risk(x);
        } catch (int) {
            throw;
        }
    } catch (...) {
        return -1;
    }
}
