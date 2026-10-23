#[inline(never)]
fn step(value: i32) -> i32 {
    value + 1
}

#[inline(never)]
fn run(limit: i32) {
    let mut value = 0;
    while value < limit {
        println!("item {}", value);
        value = step(value);
    }
}

fn main() {
    run(std::hint::black_box(3));
}
