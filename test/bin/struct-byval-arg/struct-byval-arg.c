// A struct passed by value is spilled to the stack and read field by field.
// The reads must resolve to p.x / p.y, not the whole slot and a raw offset.
typedef struct Point { int x, y; } Point;
__attribute__((noinline))
int consume(Point p) { return p.x + p.y; }
int main(int argc, char **argv) {
    Point p = { argc, argc + 1 };
    return consume(p);
}
