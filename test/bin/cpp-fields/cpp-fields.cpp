// Field access inside a C++ method body should resolve member names.
class Counter {
    int count_;
    int step_;
public:
    Counter(int start, int step) : count_(start), step_(step) {}
    __attribute__((noinline)) int advance() { count_ += step_; return count_; }
};
int main(int argc, char **argv) {
    Counter c(argc, 2);
    return c.advance();
}
