#include <cstdio>
#include <initializer_list>
#include <stdexcept>

int classify(int);
int integer_only(int);
int fallback(int);
int propagate(int);
int nested(int);

static int calls;
int risk(int x) {
    ++calls;
    if (x == 0) throw 17;
    if (x == -1) throw std::logic_error("negative");
    if (x < 0) throw 3.5;
    return x + 5;
}

int main() {
    for (int x = -2; x <= 2; ++x) {
        for (auto call : {classify, integer_only, fallback, propagate, nested}) {
            try {
                std::printf("%d ", call(x));
            } catch (const std::logic_error &) {
                std::puts("logic_error");
            } catch (double) {
                std::puts("double");
            }
        }
    }
    return calls;
}
