//! Sample 1: minimal "hello world".
//! Logs a string with the Solana `sol_log_` syscall and returns success.
//!
//! No solana-program SDK needed: the SBF VM resolves `sol_log_` by name at load
//! time, so a plain extern declaration is enough.

#![no_std]

extern "C" {
    fn sol_log_(msg: *const u8, len: u64);
}

/// Solana calls the ELF symbol `entrypoint` with r1 = pointer to the serialized
/// SolanaParameters. Return value 0 means success.
#[no_mangle]
pub unsafe extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    let msg = b"Hello, Solana!";
    sol_log_(msg.as_ptr(), msg.len() as u64);
    0
}
