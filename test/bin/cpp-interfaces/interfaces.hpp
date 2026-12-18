#pragma once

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

void send(Writer &out, int n);
int fetch(const Reader *in, int n);
