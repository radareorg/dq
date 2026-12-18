#include <stdexcept>

void raise_int() { throw 17; }
void raise_double() { throw 3.5; }
void raise_float() { throw -1.25f; }
void raise_char() { throw 'X'; }
void raise_bool() { throw true; }
void raise_ull() { throw 42ULL; }
void raise_custom(int x) { throw x; }
void raise_logic() { throw std::logic_error("negative"); }
void raise_range() { throw std::out_of_range("past the end"); }
