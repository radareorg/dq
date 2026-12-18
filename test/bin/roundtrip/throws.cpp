void raise_int() { throw 17; }
void raise_double() { throw 3.5; }
void raise_float() { throw -1.25f; }
void raise_char() { throw 'X'; }
void raise_bool() { throw true; }
void raise_ull() { throw 42ULL; }
void raise_custom(int x) { throw x; }
