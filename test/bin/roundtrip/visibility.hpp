#pragma once

namespace lab {
class Base {
    virtual int read(int x) const = 0;
protected:
    static int twice(int x);
    virtual int adjust(int x) const;
public:
    virtual ~Base() = default;
    int compute(int x) const { return read(x); }
};

class Impl final : public Base {
    int adjust(int x) const override;
public:
    int read(int x) const override { return adjust(x); }
};
}
