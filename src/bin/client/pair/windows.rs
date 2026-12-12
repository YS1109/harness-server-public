use std::ffi::c_void;
use std::ptr::{null, null_mut};

#[repr(C)]
struct Blob {
    size: u32,
    data: *mut u8,
}

#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(
        input: *mut Blob,
        description: *const u16,
        entropy: *mut Blob,
        reserved: *mut c_void,
        prompt: *mut c_void,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
    fn CryptUnprotectData(
        input: *mut Blob,
        description: *mut *mut u16,
        entropy: *mut Blob,
        reserved: *mut c_void,
        prompt: *mut c_void,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

pub(super) fn protect(bytes: Vec<u8>) -> super::Result<Vec<u8>> {
    dpapi(bytes, true)
}

pub(super) fn unprotect(bytes: Vec<u8>) -> super::Result<Vec<u8>> {
    dpapi(bytes, false)
}

fn dpapi(mut bytes: Vec<u8>, protect: bool) -> super::Result<Vec<u8>> {
    const UI_FORBIDDEN: u32 = 1;
    let mut input = Blob {
        size: bytes.len().try_into()?,
        data: bytes.as_mut_ptr(),
    };
    let mut output = Blob {
        size: 0,
        data: null_mut(),
    };
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &mut input,
                null(),
                null_mut(),
                null_mut(),
                null_mut(),
                UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &mut input,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        if output.data.is_null() {
            return Err("DPAPI returned no credential data".into());
        }
        let result = std::slice::from_raw_parts(output.data, output.size as usize).to_vec();
        LocalFree(output.data.cast());
        Ok(result)
    }
}
