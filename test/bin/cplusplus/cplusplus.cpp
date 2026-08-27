#include <stdexcept>

namespace geometry {

class Shape {
public:
    explicit Shape(int bias) : bias_(bias) {}
    virtual ~Shape() = default;
    virtual int area(int scale) const = 0;

protected:
    int bias_;
};

class Tagged {
public:
    virtual ~Tagged() = default;
    virtual const char *tag() const { return "rectangle"; }
};

class Rectangle final : public Shape, private Tagged {
public:
    Rectangle(int width, int height)
        : Shape(1), width_(width), height_(height) {}

    int area(int scale) const override {
        return (width_ * height_ + bias_) * scale;
    }

private:
    int width_;
    int height_;
};

__attribute__((noinline)) int virtual_area(const Shape &shape, int scale) {
    return shape.area(scale);
}

__attribute__((noinline)) int guarded_area(int width, int height) {
    try {
        if (width < 0) {
            throw std::invalid_argument("negative width");
        }
        if (height < 0) {
            throw 7;
        }
        Rectangle rectangle(width, height);
        return virtual_area(rectangle, 1);
    } catch (const std::invalid_argument &) {
        return -1;
    } catch (int value) {
        return value;
    } catch (...) {
        return -2;
    }
}

} // namespace geometry

int main(int argc, char **argv) {
    return geometry::guarded_area(argc - 1, argv[0][0]);
}
