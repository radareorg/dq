//! Sample 2: read the program input.
//!
//! The input buffer is the serialized SolanaParameters:
//!   u64      number of accounts
//!   ...      one AccountInfo record per account
//!   ...      instruction data at the end
//!
//! This sample only reads the account count (first 8 bytes, little endian) and
//! prints it with `sol_log_64_`, which is handy to check the VM is passing real
//! arguments to the program.

#![no_std]

extern "C" {
    fn sol_log_(msg: *const u8, len: u64);
    fn sol_log_64_(a: u64, b: u64, c: u64, d: u64, e: u64);
}

#[no_mangle]
pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
    let msg = b"accounts:";
    sol_log_(msg.as_ptr(), msg.len() as u64);

    if input.is_null() {
        let bad = b"null input";
        sol_log_(bad.as_ptr(), bad.len() as u64);
        return 1;
    }

    // u64 LE account count at offset 0.
    let n = core::ptr::read_unaligned(input as *const u64);
    sol_log_64_(n, 0, 0, 0, 0);
    0
}
