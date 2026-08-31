// Calls to C++ methods go through __stubs veneers r2 leaves named fcn.<addr>.
// They must resolve to member calls (c->set(10), c->advance()), not
// fcn_XXX(c, 10), and a no-arg method must not gain a caller-saved leftover.
class Counter {
    int count_;
    int step_;
public:
    Counter(int start, int step) : count_(start), step_(step) {}
    int advance();
    int get() const;
    void set(int v);
};
int Counter::advance() { count_ += step_; return count_; }
int Counter::get() const { return count_; }
void Counter::set(int v) { count_ = v; }

__attribute__((noinline)) int use_counter(Counter *c) {
    c->set(10);
    return c->advance() + c->get();
}
int main(int argc, char **argv) { Counter c(argc, 2); return use_counter(&c); }
