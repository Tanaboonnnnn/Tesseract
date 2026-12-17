// This private pipe protocol is independent of HOME/APPDATA and never loads
// a shell. Windows still binds the ciphertext to the current user.
use std::io::{self, Read};

const MAX_INPUT: usize = 8_192;
fn rejected() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Drive credential protection failed")
}

struct Sensitive(Vec<u8>);
impl Drop for Sensitive {
    fn drop(&mut self) {
        erase(&mut self.0);
    }
}
fn erase(bytes: &mut [u8]) {
    for byte in bytes {
        // A plain zero-fill could be optimized out before deallocation.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}
fn frame(mut reader: impl Read) -> io::Result<Sensitive> {
    let mut header = [0; 4];
    reader.read_exact(&mut header).map_err(|_| rejected())?;
    let size = u32::from_le_bytes(header) as usize;
    if !(1..=MAX_INPUT).contains(&size) {
        return Err(rejected());
    }
    let mut payload = Sensitive(vec![0; size]);
    // Only read the declared frame; do not wait for a redirected console's EOF.
    reader.read_exact(&mut payload.0).map_err(|_| rejected())?;
    Ok(payload)
}

#[cfg(windows)]
pub use native::run;

#[cfg(windows)]
mod native {
    use super::{erase, frame, rejected, MAX_INPUT};
    use std::{
        ffi::c_void,
        io::{self, Write},
        ptr::{null, null_mut},
        slice,
    };

    #[repr(C)]
    struct Blob {
        size: u32,
        bytes: *mut u8,
    }
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data: *mut Blob,
            description: *const u16,
            optional_entropy: *mut Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            data: *mut Blob,
            description: *mut *mut u16,
            optional_entropy: *mut Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
        fn GetStdHandle(which: u32) -> *mut c_void;
        fn GetFileType(file: *mut c_void) -> u32;
    }
    const UI_FORBIDDEN: u32 = 0x01;
    const FILE_TYPE_PIPE: u32 = 0x03;

    struct Output(Blob);
    impl Drop for Output {
        fn drop(&mut self) {
            let blob = &mut self.0;
            if !blob.bytes.is_null() {
                // Crypt32 owns the allocation contract; release it even on
                // local validation or stdout failures, after erasing its contents.
                unsafe {
                    erase(slice::from_raw_parts_mut(blob.bytes, blob.size as usize));
                    LocalFree(blob.bytes.cast());
                }
            }
        }
    }
    fn drive_token(bytes: &[u8]) -> bool {
        !bytes.is_empty() && bytes.len() <= MAX_INPUT && bytes.iter().all(|b| (0x21..=0x7e).contains(b))
    }
    pub fn run(encrypt: bool) -> io::Result<()> {
        // Never read from or disclose a credential to an interactive console.
        if !unsafe {
            GetFileType(GetStdHandle(-10i32 as u32)) == FILE_TYPE_PIPE
                && GetFileType(GetStdHandle(-11i32 as u32)) == FILE_TYPE_PIPE
        } {
            return Err(rejected());
        }
        let mut input = frame(io::stdin().lock())?;
        if (encrypt && !drive_token(&input.0)) || (!encrypt && input.0.len() <= 32) {
            return Err(rejected());
        }
        let mut blob = Blob { size: input.0.len() as u32, bytes: input.0.as_mut_ptr() };
        let mut output = Output(Blob { size: 0, bytes: null_mut() });
        // CurrentUser is the absence of LOCAL_MACHINE. Like the previous .NET
        // implementation, optional entropy is NULL and no UI can be shown.
        let ok = unsafe {
            if encrypt {
                CryptProtectData(&mut blob, null(), null_mut(), null_mut(), null_mut(), UI_FORBIDDEN, &mut output.0)
            } else {
                CryptUnprotectData(&mut blob, null_mut(), null_mut(), null_mut(), null_mut(), UI_FORBIDDEN, &mut output.0)
            }
        };
        let result = &output.0;
        if ok == 0 || result.bytes.is_null() || result.size == 0 || result.size > 16_384 {
            return Err(rejected());
        }
        let bytes = unsafe { slice::from_raw_parts(result.bytes, result.size as usize) };
        if !encrypt && !drive_token(bytes) {
            return Err(rejected());
        }
        let mut stdout = io::stdout().lock();
        stdout.write_all(bytes).and_then(|()| stdout.flush()).map_err(|_| rejected())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct NoEof<R>(R);
    impl<R: Read> Read for NoEof<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let len = self.0.read(buf)?;
            assert_ne!(len, 0, "must not wait for EOF after the frame");
            Ok(len)
        }
    }
    #[test]
    fn accepts_one_bounded_frame_without_reading_eof() {
        let framed = NoEof(&b"\x03\x00\x00\x00abc"[..]);
        assert_eq!(frame(framed).unwrap().0.as_slice(), b"abc");
    }
    #[test]
    fn rejects_invalid_lengths_before_processing() {
        for input in [&b""[..], &b"\x00\x00\x00\x00"[..], &b"\x01\x20\x00\x00"[..], &b"\x04\x00\x00\x00abc"[..]] {
            assert_eq!(frame(input).err().unwrap().kind(), io::ErrorKind::InvalidData);
        }
    }
}
