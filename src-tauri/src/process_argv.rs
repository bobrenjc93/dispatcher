//! The command line a running process was started with.
//!
//! Used to remember how a connection was made. The program in the foreground
//! of a terminal that is carrying `tmux -CC` is the `ssh` or `et` the user
//! typed, and its arguments are everything needed to make that connection
//! again after the machine restarts.
//!
//! The arguments come back one by one, not as a line. `ps -o args=` joins
//! them with spaces, and a joined line cannot tell `-c "smux -CC a"` from four
//! separate arguments, so a command rebuilt from it would not be the command
//! that was run.

/// The arguments `pid` was started with, or `None` when they cannot be read:
/// the process is gone, belongs to someone else, or this platform has no way
/// to ask.
pub fn process_argv(pid: i32) -> Option<Vec<String>> {
    if pid <= 0 {
        return None;
    }
    read_argv(pid).filter(|argv| !argv.is_empty())
}

#[cfg(target_os = "macos")]
fn read_argv(pid: i32) -> Option<Vec<String>> {
    // The kernel hands back the whole argument area and does not say how big
    // it is beforehand, so the buffer is the largest one it could ever need.
    let mut argmax: libc::c_int = 0;
    let mut argmax_size = std::mem::size_of::<libc::c_int>();
    let mut argmax_mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    let asked = unsafe {
        libc::sysctl(
            argmax_mib.as_mut_ptr(),
            argmax_mib.len() as libc::c_uint,
            &mut argmax as *mut libc::c_int as *mut libc::c_void,
            &mut argmax_size,
            std::ptr::null_mut(),
            0,
        )
    };
    if asked != 0 || argmax <= 0 {
        return None;
    }

    let mut buffer = vec![0u8; argmax as usize];
    let mut length = buffer.len();
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let read = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buffer.as_mut_ptr() as *mut libc::c_void,
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return None;
    }
    buffer.truncate(length);
    parse_procargs2(&buffer)
}

#[cfg(target_os = "linux")]
fn read_argv(pid: i32) -> Option<Vec<String>> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let mut parts: Vec<&[u8]> = raw.split(|byte| *byte == 0).collect();
    // Each argument ends in a NUL, so splitting leaves an empty piece after
    // the last one.
    if parts.last().is_some_and(|part| part.is_empty()) {
        parts.pop();
    }
    Some(
        parts
            .into_iter()
            .map(|part| String::from_utf8_lossy(part).into_owned())
            .collect(),
    )
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_argv(_pid: i32) -> Option<Vec<String>> {
    None
}

/// Pick the arguments out of what `KERN_PROCARGS2` returns: the argument
/// count, the path of the executable, padding, then each argument and after
/// them the environment, every string ending in a NUL.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_procargs2(buffer: &[u8]) -> Option<Vec<String>> {
    let count_bytes: [u8; 4] = buffer.get(..4)?.try_into().ok()?;
    let count = i32::from_ne_bytes(count_bytes);
    if count <= 0 {
        return None;
    }

    let mut rest = &buffer[4..];
    // The executable's path, then however many NULs pad it out.
    let path_end = rest.iter().position(|byte| *byte == 0)?;
    rest = &rest[path_end..];
    let padding_end = rest.iter().position(|byte| *byte != 0)?;
    rest = &rest[padding_end..];

    let mut argv = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let end = rest.iter().position(|byte| *byte == 0)?;
        argv.push(String::from_utf8_lossy(&rest[..end]).into_owned());
        rest = &rest[end + 1..];
    }
    Some(argv)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn procargs2(count: i32, path: &str, padding: usize, strings: &[&str]) -> Vec<u8> {
        let mut buffer = count.to_ne_bytes().to_vec();
        buffer.extend_from_slice(path.as_bytes());
        buffer.extend(std::iter::repeat(0u8).take(padding));
        for string in strings {
            buffer.extend_from_slice(string.as_bytes());
            buffer.push(0);
        }
        buffer
    }

    #[test]
    fn keeps_an_argument_with_spaces_in_it_as_one_argument() {
        let buffer = procargs2(
            4,
            "/usr/local/bin/et",
            7,
            &["et", "devbox:8080", "-c", "smux -CC a", "HOME=/Users/me", "TERM=xterm"],
        );
        assert_eq!(
            parse_procargs2(&buffer),
            Some(vec![
                "et".to_owned(),
                "devbox:8080".to_owned(),
                "-c".to_owned(),
                "smux -CC a".to_owned(),
            ])
        );
    }

    #[test]
    fn leaves_the_environment_out() {
        let buffer = procargs2(1, "/bin/zsh", 1, &["-zsh", "SECRET=1"]);
        assert_eq!(parse_procargs2(&buffer), Some(vec!["-zsh".to_owned()]));
    }

    #[test]
    fn gives_nothing_for_an_area_cut_short() {
        let mut buffer = procargs2(3, "/usr/bin/ssh", 4, &["ssh", "devbox"]);
        // The third argument the count promises is not there.
        assert_eq!(parse_procargs2(&buffer), None);
        buffer.truncate(2);
        assert_eq!(parse_procargs2(&buffer), None);
        assert_eq!(parse_procargs2(&[]), None);
    }

    #[test]
    fn gives_nothing_for_a_process_that_does_not_exist() {
        assert_eq!(process_argv(0), None);
        assert_eq!(process_argv(-1), None);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn reads_the_arguments_of_a_running_process() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30", "two words"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("start a child to read back");
        // The arguments are in place once the child has been exec'd; give it
        // a moment to get there.
        let mut argv = None;
        for _ in 0..100 {
            argv = process_argv(child.id() as i32);
            if argv.as_ref().is_some_and(|argv| argv.len() == 4) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(
            argv,
            Some(vec![
                "/bin/sh".to_owned(),
                "-c".to_owned(),
                "sleep 30".to_owned(),
                "two words".to_owned(),
            ])
        );
    }
}
