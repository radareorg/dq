// Field access through a struct pointer and element access through a scalar
// pointer must render as p->field / a[k], not raw *(p + off) arithmetic.
typedef struct Point { int x, y; } Point;
typedef struct Rect { Point tl; Point br; int tag; } Rect;

__attribute__((noinline))
int probe(Rect *r, int *a) {
    r->tl.y = a[2];                       // struct field write + nested + array read
    return r->br.x - r->tl.x + a[1];      // nested field reads + array read
}

int main(int argc, char **argv) {
    Rect r = { {0,0}, {argc,argc}, argc };
    int a[3] = { argc, argc, argc };
    return probe(&r, a);
}
