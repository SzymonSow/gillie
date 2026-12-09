use std::ffi::c_void;
use std::io;
use std::net::{SocketAddr, TcpStream};

type Handle = *mut c_void;

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: i32 = 1;
const STILL_ACTIVE: u32 = 259;
const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
const AF_INET: u32 = 2;
const TCP_TABLE_OWNER_PID_CONNECTIONS: i32 = 4;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
const HKEY_CURRENT_USER: usize = 0x8000_0001;
const RRF_RT_REG_SZ: u32 = 0x0000_0002;
pub const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn GetCurrentProcess() -> Handle;
    fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    fn CloseHandle(h: Handle) -> i32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(
        token: Handle,
        class: i32,
        info: *mut c_void,
        len: u32,
        ret: *mut u32,
    ) -> i32;
    fn EqualSid(a: *mut c_void, b: *mut c_void) -> i32;
    fn RegGetValueW(
        key: Handle,
        subkey: *const u16,
        value: *const u16,
        flags: u32,
        ty: *mut u32,
        data: *mut c_void,
        len: *mut u32,
    ) -> i32;
}

#[link(name = "iphlpapi")]
unsafe extern "system" {
    fn GetExtendedTcpTable(
        table: *mut c_void,
        size: *mut u32,
        order: i32,
        af: u32,
        class: i32,
        reserved: u32,
    ) -> u32;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(alg: Handle, buf: *mut u8, len: u32, flags: u32) -> i32;
}

pub fn fill_random(buf: &mut [u8]) {
    let rc = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    assert_eq!(rc, 0, "BCryptGenRandom failed");
}

pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED);
    }
    let mut code = 0;
    let ok = unsafe { GetExitCodeProcess(h, &mut code) } != 0;
    unsafe { CloseHandle(h) };
    !ok || code == STILL_ACTIVE
}

// TOKEN_USER followed by its SID; 128 bytes hold the largest SID (68 B) plus the header.
fn token_user(process: Handle) -> io::Result<[u64; 16]> {
    let mut tok = std::ptr::null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut tok) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = [0u64; 16];
    let mut len = 0;
    let ok = unsafe {
        GetTokenInformation(
            tok,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut len,
        )
    };
    let err = io::Error::last_os_error();
    unsafe { CloseHandle(tok) };
    if ok == 0 {
        return Err(err);
    }
    Ok(buf)
}

fn sid(user: &mut [u64; 16]) -> *mut c_void {
    unsafe { *user.as_ptr().cast::<*mut c_void>() }
}

// The process owning the other end of a loopback connection, from the TCP table (there is no SO_PEERCRED on Windows).
pub(crate) fn peer_pid(s: &TcpStream) -> io::Result<u32> {
    let (SocketAddr::V4(peer), SocketAddr::V4(local)) = (s.peer_addr()?, s.local_addr()?) else {
        return Err(io::Error::other("not an IPv4 loopback connection"));
    };
    let want = [
        u32::from_ne_bytes(peer.ip().octets()),
        u32::from(peer.port().to_be()),
        u32::from_ne_bytes(local.ip().octets()),
        u32::from(local.port().to_be()),
    ];
    let mut size = 0u32;
    loop {
        let mut buf = vec![0u32; (size as usize).div_ceil(4).max(1)];
        let mut have = (buf.len() * 4) as u32;
        let rc = unsafe {
            GetExtendedTcpTable(
                buf.as_mut_ptr().cast(),
                &mut have,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        if rc == ERROR_INSUFFICIENT_BUFFER {
            size = have;
            continue;
        }
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc as i32));
        }
        // MIB_TCPROW_OWNER_PID: state, local addr, local port, remote addr, remote port, pid
        return buf[1..]
            .as_chunks::<6>()
            .0
            .iter()
            .take(buf[0] as usize)
            .find(|r| r[1..5] == want)
            .map(|r| r[5])
            .ok_or_else(|| io::Error::other("peer not in the TCP table"));
    }
}

pub fn peer_is_us(s: &TcpStream) -> io::Result<bool> {
    let pid = peer_pid(s)?;
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return Err(io::Error::last_os_error());
    }
    let them = token_user(h);
    unsafe { CloseHandle(h) };
    let (mut them, mut us) = (them?, token_user(unsafe { GetCurrentProcess() })?);
    Ok(unsafe { EqualSid(sid(&mut them), sid(&mut us)) } != 0)
}

// The default value of HKCU\<subkey>, read as UTF-16 so a non-ASCII profile path survives (reg.exe prints in the OEM code page).
pub fn hkcu_default(subkey: &str) -> Option<String> {
    let key: Vec<u16> = subkey.encode_utf16().chain([0]).collect();
    let mut len = 0u32;
    let get = |data: *mut c_void, len: &mut u32| unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER as Handle,
            key.as_ptr(),
            std::ptr::null(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            data,
            len,
        )
    };
    if get(std::ptr::null_mut(), &mut len) != 0 {
        return None;
    }
    let mut buf = vec![0u16; (len as usize).div_ceil(2)];
    let mut have = (buf.len() * 2) as u32;
    if get(buf.as_mut_ptr().cast(), &mut have) != 0 {
        return None;
    }
    buf.truncate(have as usize / 2);
    while buf.last() == Some(&0) {
        buf.pop();
    }
    String::from_utf16(&buf).ok()
}
