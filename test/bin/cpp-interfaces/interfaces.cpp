#include "interfaces.hpp"

#ifndef REBUILT
__attribute__((noinline)) void send(Writer &out, int n) {
    out.write(n);
}

__attribute__((noinline)) int fetch(const Reader *in, int n) {
    return in->read(n);
}
#endif

int main(int argc, char **) {
    Device device{};
    send(device, argc);
    return fetch(&device, 1);
}
