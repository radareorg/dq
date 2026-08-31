// Indexed access into an array of structs: pts[i].x. The scaled index
// (i << 3) must be de-scaled to i, not left as pts[i*8].
typedef struct Point { int x, y; } Point;
__attribute__((noinline))
int sum_x(Point *pts, int n) {
    int s = 0;
    for (int i = 0; i < n; i++) s += pts[i].x;
    return s;
}
int main(int argc, char **argv) {
    Point pts[2] = {{argc,0},{argc,0}};
    return sum_x(pts, 2);
}
