struct Reader {
    virtual int read(int n) const = 0;
    virtual ~Reader() = default;
};

struct Writer {
    virtual void write(int n) = 0;
    virtual ~Writer() = default;
};

struct Device final : Reader, Writer {
    int value;
    int read(int n) const override { return n + value; }
    void write(int n) override { value = n; }
};

__attribute__((noinline)) void send(Writer &out, int n) {
    out.write(n);
}

__attribute__((noinline)) int fetch(const Reader *in, int n) {
    return in->read(n);
}

int main(int argc, char **) {
    Device device;
    send(device, argc);
    return fetch(&device, 1);
}
