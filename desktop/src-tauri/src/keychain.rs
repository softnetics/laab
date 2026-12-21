//! The database key: 32 random bytes in the macOS Keychain or Windows
//! Credential Manager. The Raycast extension reads the macOS item.

use anyhow::{Result, bail};

#[cfg(target_os = "macos")]
const SERVICE: &str = "tech.softnetics.laab";
/// Where builds before the bundle id change kept the key.
#[cfg(target_os = "macos")]
const OLD_SERVICE: &str = "app.laab.mac";
#[cfg(target_os = "macos")]
const ACCOUNT: &str = "database-key";
/// errSecItemNotFound
#[cfg(target_os = "macos")]
const NOT_FOUND: i32 = -25300;

/// The stored key, or a new one if there is none.
#[cfg(target_os = "macos")]
pub fn database_key() -> Result<String> {
    use security_framework::passwords::{delete_generic_password, set_generic_password};
    use security_framework::random::SecRandom;

    if let Some(key) = stored_key(SERVICE)? {
        return Ok(key);
    }
    // Move the key from the old service, or the database it encrypted could
    // not be opened.
    if let Some(key) = stored_key(OLD_SERVICE)? {
        set_generic_password(SERVICE, ACCOUNT, key.as_bytes())?;
        let _ = delete_generic_password(OLD_SERVICE, ACCOUNT);
        return Ok(key);
    }
    let mut raw = [0u8; 32];
    SecRandom::default().copy_bytes(&mut raw)?;
    let key = hex::encode(raw);
    set_generic_password(SERVICE, ACCOUNT, key.as_bytes())?;
    Ok(key)
}

/// The key under `service`, or `None` if there is no such item.
#[cfg(target_os = "macos")]
fn stored_key(service: &str) -> Result<Option<String>> {
    use security_framework::passwords::get_generic_password;

    match get_generic_password(service, ACCOUNT) {
        Ok(bytes) => {
            let key = String::from_utf8(bytes)?;
            if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
                bail!("the keychain item {service}/{ACCOUNT} is not a database key");
            }
            Ok(Some(key))
        }
        Err(e) if e.code() == NOT_FOUND => Ok(None),
        // Most often the user denied the keychain prompt.
        Err(e) => bail!("อ่านกุญแจฐานข้อมูลจาก Keychain ไม่ได้: {e}"),
    }
}

#[cfg(target_os = "windows")]
pub fn database_key() -> Result<String> {
    use aes_gcm::aead::{OsRng, rand_core::RngCore};
    use std::ptr::{null_mut, slice_from_raw_parts};
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW, CredWriteW,
    };

    let mut target: Vec<u16> = "tech.softnetics.laab/database-key\0"
        .encode_utf16()
        .collect();
    let mut credential = null_mut::<CREDENTIALW>();
    // SAFETY: the target is NUL-terminated and the output pointer is valid.
    if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } != 0 {
        // SAFETY: CredReadW owns this allocation until CredFree.
        let bytes = unsafe {
            let cred = &*credential;
            if cred.CredentialBlob.is_null() || cred.CredentialBlobSize != 64 {
                CredFree(credential.cast());
                bail!("the Windows credential is not a database key");
            }
            let bytes =
                &*slice_from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize);
            let copy = bytes.to_vec();
            CredFree(credential.cast());
            copy
        };
        let key = String::from_utf8(bytes)?;
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("the Windows credential is not a database key");
        }
        return Ok(key);
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
        bail!("อ่านกุญแจฐานข้อมูลจาก Windows Credential Manager ไม่ได้: {error}");
    }
    let mut raw = [0u8; 32];
    OsRng.fill_bytes(&mut raw);
    let key = hex::encode(raw);
    let mut cred = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        CredentialBlobSize: key.len() as u32,
        CredentialBlob: key.as_ptr() as *mut u8,
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // SAFETY: all pointers refer to live buffers for the duration of the call.
    if unsafe { CredWriteW(&mut cred, 0) } == 0 {
        bail!(
            "บันทึกกุญแจฐานข้อมูลใน Windows Credential Manager ไม่ได้: {}",
            std::io::Error::last_os_error()
        );
    }
    Ok(key)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn database_key() -> Result<String> {
    bail!("database encryption requires a system credential store")
}
