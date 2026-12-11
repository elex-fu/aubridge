use super::{conflict, Identity};
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr;
use windows_sys::Win32::Foundation::{ERROR_HANDLE_EOF, GENERIC_WRITE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{SetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    GetKernelObjectSecurity, GetSecurityDescriptorControl, GetSecurityDescriptorDacl,
    DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::*;

pub(super) fn open(path: &Path, directory: bool) -> io::Result<(File, Identity)> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if directory {
        options.access_mode(FILE_READ_ATTRIBUTES);
    }
    let file = options.open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The file owns the handle throughout the query and info is a writable output.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let ino = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    if ino == 0
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && info.nNumberOfLinks != 1)
    {
        return Err(conflict());
    }
    Ok((
        file,
        Identity {
            dev: info.dwVolumeSerialNumber.into(),
            ino,
        },
    ))
}

fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut value: Vec<_> = path.as_os_str().encode_wide().collect();
    if value.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "embedded NUL in file path",
        ));
    }
    value.push(0);
    Ok(value)
}

fn at(operation: &'static str) -> impl FnOnce(io::Error) -> io::Error {
    move |error| io::Error::new(error.kind(), format!("{operation}: {error}"))
}

// Relative security descriptors are DWORD-aligned. Read owner and group as well as the DACL
// so a replacement cannot silently acquire a different owner or different inheritance rules.
fn security(file: &File) -> io::Result<Vec<u32>> {
    let flags = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut size = 0;
    // The first call reports the required size. The second fills the owned buffer.
    unsafe { GetKernelObjectSecurity(file.as_raw_handle(), flags, ptr::null_mut(), 0, &mut size) };
    if size == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut descriptor = vec![0u32; (size as usize).div_ceil(size_of::<u32>())];
    if unsafe {
        GetKernelObjectSecurity(
            file.as_raw_handle(),
            flags,
            descriptor.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(descriptor)
}

fn copy_permissions(source: &File, staged: &File) -> io::Result<()> {
    let mut descriptor = security(source).map_err(at("read project file permissions"))?;
    if security(staged).map_err(at("read staged file permissions"))? == descriptor {
        return Ok(());
    }
    let sd = descriptor.as_mut_ptr().cast();
    let (mut control, mut version) = (0, 0);
    // The self-relative descriptor remains owned and live for both calls.
    if unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut version) } == 0 {
        return Err(at("read permission inheritance")(io::Error::last_os_error()));
    }
    let protection = if control & SE_DACL_PROTECTED != 0 {
        PROTECTED_DACL_SECURITY_INFORMATION
    } else {
        UNPROTECTED_DACL_SECURITY_INFORMATION
    };
    let (mut present, mut defaulted, mut dacl) = (0, 0, ptr::null_mut());
    if unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) } == 0 {
        return Err(at("read file access rules")(io::Error::last_os_error()));
    }
    if present == 0 || dacl.is_null() {
        return Err(at("copy file access rules")(conflict()));
    }
    // Use the file-specific inheritance semantics while the verified descriptor still owns the ACL.
    let status = unsafe {
        SetSecurityInfo(
            staged.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | protection,
            ptr::null_mut(),
            ptr::null_mut(),
            dacl,
            ptr::null_mut(),
        )
    };
    if status != 0 {
        return Err(at("set staged file permissions")(
            io::Error::from_raw_os_error(status as i32),
        ));
    }
    let applied = security(staged).map_err(at("verify staged file permissions"))?;
    if applied != descriptor {
        #[cfg(test)]
        eprintln!("File security verification differs at DWORD {:?}, descriptor lengths {}/{}, control {:#x}/{:#x}",
            descriptor.iter().zip(&applied).position(|(a, b)| a != b),
            descriptor.len(), applied.len(), descriptor[0] >> 16, applied[0] >> 16);
        return Err(at("verify staged file permissions")(conflict()));
    }
    Ok(())
}

pub(super) fn single_data_stream(path: &Path) -> io::Result<()> {
    let name = wide(path)?;
    let mut stream = WIN32_FIND_STREAM_DATA::default();
    let out = (&mut stream as *mut WIN32_FIND_STREAM_DATA).cast();
    // A document with additional NTFS streams cannot be replaced by a single-stream file.
    let handle = unsafe { FindFirstStreamW(name.as_ptr(), FindStreamInfoStandard, out, 0) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let name = &stream.cStreamName[..stream
        .cStreamName
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(stream.cStreamName.len())];
    let unnamed = name.iter().copied().eq("::$DATA".encode_utf16());
    let more = unsafe { FindNextStreamW(handle, out) } != 0;
    let error = io::Error::last_os_error();
    unsafe {
        FindClose(handle);
    }
    if !unnamed || more {
        return Err(conflict());
    }
    if error.raw_os_error() != Some(ERROR_HANDLE_EOF as i32) {
        return Err(error);
    }
    Ok(())
}

pub(super) fn private_stage(path: &Path, target: &Path) -> io::Result<File> {
    let (original, _) = open(target, false)?;
    single_data_stream(target)?;
    // Exclusive sharing protects the empty stage until its full security descriptor is verified.
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .access_mode(GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC)
        .share_mode(0)
        .open(path)
        .map_err(at("create private project file"))?;
    let prepare = || {
        let attributes = |file: &File| -> io::Result<_> {
            Ok(file.metadata()?.file_attributes()
                & !(FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NORMAL))
        };
        if attributes(&original)? != attributes(&file)? {
            return Err(conflict());
        }
        copy_permissions(&original, &file)
    };
    if let Err(error) = prepare() {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

pub(super) fn replace(target: &Path, prepared: &Path) -> io::Result<()> {
    {
        let (original, _) = open(target, false)?;
        let (staged, _) = open(prepared, false)?;
        if security(&original).map_err(at("recheck project file permissions"))?
            != security(&staged).map_err(at("recheck staged file permissions"))?
        {
            return Err(conflict());
        }
    }
    single_data_stream(target)?;
    let target = wide(target)?;
    let prepared = wide(prepared)?;
    // Close verification handles first: Windows can refuse replacing an open destination.
    // A same-directory rename keeps the verified ACL. ReplaceFileW would merge inherited ACEs.
    if unsafe {
        MoveFileExW(
            prepared.as_ptr(),
            target.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        Err(at("replace project file")(io::Error::last_os_error()))
    } else {
        Ok(())
    }
}

// Query the final named file independently of the handle-based staging implementation.
#[cfg(test)]
pub(super) fn file_permissions(path: &Path) -> (bool, Vec<u32>) {
    use windows_sys::Win32::Security::GetFileSecurityW;
    let name = wide(path).unwrap();
    let flags = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut size = 0;
    unsafe { GetFileSecurityW(name.as_ptr(), flags, ptr::null_mut(), 0, &mut size) };
    assert!(
        size > 0,
        "read file security size: {}",
        io::Error::last_os_error()
    );
    let mut descriptor = vec![0u32; (size as usize).div_ceil(size_of::<u32>())];
    let sd = descriptor.as_mut_ptr().cast();
    // The path and DWORD-aligned descriptor remain valid throughout both API calls.
    assert_ne!(
        unsafe { GetFileSecurityW(name.as_ptr(), flags, sd, size, &mut size) },
        0,
        "read named file security: {}",
        io::Error::last_os_error()
    );
    let (mut control, mut revision) = (0, 0);
    assert_ne!(
        unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) },
        0
    );
    (control & SE_DACL_PROTECTED != 0, descriptor)
}
