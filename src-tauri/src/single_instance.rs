//! One Dispatcher at a time.
//!
//! Two running at once looked like one app misbehaving. Two development builds
//! share a terminal daemon and a saved workspace, so each overwrote the other's
//! tab layout; and whichever started last took the web port's Tailscale
//! mapping, so a phone mirrored a window nobody was looking at -- or, once
//! that one quit, nothing at all.
//!
//! The first Dispatcher holds an exclusive lock on a file next to the
//! diagnostic log for as long as it lives. The lock belongs to the process, so
//! it goes when the process does, however it ends: there is no stale lock to
//! clean up after a crash. A second Dispatcher finds the lock taken, says so,
//! and exits. Development and release builds count as the same app here: they
//! keep separate workspaces, but they compete for the same web port.
//!
//! The terminal daemon is the same binary but never comes through here, and it
//! does not inherit the lock (see the test), so it can outlive the app without
//! making the next launch think one is still running.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const LOCK_FILE: &str = "dispatcher-instance.lock";
/// Who holds the lock. A file of its own because on Windows a locked file
/// cannot be read through another handle.
const HOLDER_FILE: &str = "dispatcher-instance.json";
/// How long a taken lock is given to come free. `tauri dev` starts the rebuilt
/// app as it stops the old one, and a Dispatcher that is on its way out is not
/// one that is running.
const LEAVING_GRACE: Duration = Duration::from_millis(1500);
const RETRY_EVERY: Duration = Duration::from_millis(100);

/// Held for the life of the process. Dropping it lets another Dispatcher start.
pub struct InstanceLock {
    _file: File,
}

/// What is known about the Dispatcher that is already running. Any of it can
/// be missing: the holder may be a build that wrote less, or have died between
/// taking the lock and saying who it was.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct RunningInstance {
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub debug_build: Option<bool>,
    pub started_unix_ms: Option<u128>,
}

pub enum Claim {
    Ours(InstanceLock),
    Taken(RunningInstance),
    /// The lock could not be tried at all. Not a reason to refuse to start.
    Unavailable(String),
}

fn unix_millis_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

impl RunningInstance {
    fn this_process() -> Self {
        Self {
            pid: Some(std::process::id()),
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            debug_build: Some(cfg!(debug_assertions)),
            started_unix_ms: Some(unix_millis_now()),
        }
    }

    fn to_json(&self) -> String {
        serde_json::json!({
            "pid": self.pid,
            "version": self.version,
            "debugBuild": self.debug_build,
            "startedUnixMs": self.started_unix_ms.map(|ms| ms.to_string()),
        })
        .to_string()
    }

    /// Reads the holder file, and equally a run marker
    /// (`dispatcher-running-<pid>.json`), which has the same fields.
    pub fn from_json(text: &str) -> Self {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
            return Self::default();
        };
        Self {
            pid: value
                .get("pid")
                .and_then(|pid| pid.as_u64())
                .and_then(|pid| u32::try_from(pid).ok()),
            version: value
                .get("version")
                .and_then(|version| version.as_str())
                .map(str::to_string),
            debug_build: value.get("debugBuild").and_then(|debug| debug.as_bool()),
            started_unix_ms: value
                .get("startedUnixMs")
                .and_then(|started| started.as_str())
                .and_then(|started| started.parse().ok()),
        }
    }
}

fn try_claim(dir: &Path) -> Claim {
    if let Err(err) = std::fs::create_dir_all(dir) {
        return Claim::Unavailable(format!("cannot create {}: {}", dir.display(), err));
    }
    let lock_path = dir.join(LOCK_FILE);
    let file = match OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
    {
        Ok(file) => file,
        Err(err) => {
            return Claim::Unavailable(format!("cannot open {}: {}", lock_path.display(), err))
        }
    };

    match file.try_lock() {
        Ok(()) => Claim::Ours(InstanceLock { _file: file }),
        Err(TryLockError::WouldBlock) => Claim::Taken(
            std::fs::read_to_string(dir.join(HOLDER_FILE))
                .map(|text| RunningInstance::from_json(&text))
                .unwrap_or_default(),
        ),
        Err(TryLockError::Error(err)) => {
            Claim::Unavailable(format!("cannot lock {}: {}", lock_path.display(), err))
        }
    }
}

/// Take the lock in `dir`, giving a holder `grace` to finish exiting.
/// `also_running` reports a Dispatcher that is running without the lock.
pub fn claim_in(
    dir: &Path,
    grace: Duration,
    also_running: impl Fn() -> Option<RunningInstance>,
) -> Claim {
    let deadline = Instant::now() + grace;
    loop {
        let claim = match try_claim(dir) {
            Claim::Ours(lock) => match also_running() {
                // Dropping the lock here, so the one that is running is not
                // locked out of a lock it never knew to take.
                Some(other) => {
                    drop(lock);
                    Claim::Taken(other)
                }
                None => {
                    // Best effort: without it a refusal just has fewer details.
                    let _ = std::fs::write(
                        dir.join(HOLDER_FILE),
                        RunningInstance::this_process().to_json(),
                    );
                    return Claim::Ours(lock);
                }
            },
            other => other,
        };
        if !matches!(claim, Claim::Taken(_)) || Instant::now() >= deadline {
            return claim;
        }
        std::thread::sleep(RETRY_EVERY);
    }
}

/// Whether a process with this command line is a Dispatcher app -- this same
/// program, and not its terminal daemon.
fn is_dispatcher_app(argv: &[String], our_program: &str) -> bool {
    let Some(program) = argv.first() else {
        return false;
    };
    let name = Path::new(program)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    !our_program.is_empty()
        && name == our_program
        && !argv.iter().any(|arg| arg == crate::daemon::DAEMON_ARG)
}

/// A Dispatcher that is running without the lock: one started from a build
/// older than the lock. Found by its run marker, and confirmed by what the
/// process with that id actually is, since ids are reused.
fn running_without_the_lock() -> Option<RunningInstance> {
    let our_program = std::env::current_exe().ok().and_then(|exe| {
        exe.file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
    })?;
    crate::run_diagnostics::other_live_run_markers()
        .into_iter()
        .find_map(|(pid, details)| {
            let argv = crate::process_argv::process_argv(pid as i32)?;
            is_dispatcher_app(&argv, &our_program).then(|| {
                let mut running = RunningInstance::from_json(&details);
                running.pid = Some(pid);
                running
            })
        })
}

fn lock_dir() -> Option<PathBuf> {
    crate::debug_log::debug_log_path()
        .parent()
        .map(Path::to_path_buf)
}

pub fn claim() -> Claim {
    match lock_dir() {
        Some(dir) => claim_in(&dir, LEAVING_GRACE, running_without_the_lock),
        None => Claim::Unavailable("no diagnostics directory".to_string()),
    }
}

fn describe_age(elapsed_ms: u128) -> String {
    let minutes = elapsed_ms / 60_000;
    let plural = |count: u128, unit: &str| {
        format!("{} {}{} ago", count, unit, if count == 1 { "" } else { "s" })
    };
    match minutes {
        0 => "less than a minute ago".to_string(),
        1..=59 => plural(minutes, "minute"),
        60..=1439 => plural(minutes / 60, "hour"),
        _ => plural(minutes / 1440, "day"),
    }
}

pub const REFUSAL_TITLE: &str = "Dispatcher is already running";

/// What the person who tried to open a second Dispatcher is told.
pub fn refusal_message(running: &RunningInstance, now_unix_ms: u128) -> String {
    let mut details = Vec::new();
    match running.debug_build {
        Some(true) => details.push("a development build".to_string()),
        Some(false) => details.push("the installed app".to_string()),
        None => {}
    }
    if let Some(version) = &running.version {
        details.push(format!("version {}", version));
    }
    if let Some(started) = running.started_unix_ms {
        details.push(format!(
            "started {}",
            describe_age(now_unix_ms.saturating_sub(started))
        ));
    }
    if let Some(pid) = running.pid {
        details.push(format!("process {}", pid));
    }
    let details = if details.is_empty() {
        String::new()
    } else {
        format!(" ({})", details.join(", "))
    };
    format!(
        "Sorry, only one Dispatcher can run at a time, and one is already open{}. \
         Switch to that one, or quit it and then open Dispatcher again.",
        details
    )
}

#[cfg(target_os = "macos")]
#[allow(unexpected_cfgs)]
mod native {
    use objc::runtime::{Object, BOOL, YES};
    use objc::{class, msg_send, sel, sel_impl};
    use std::ffi::CString;

    /// `NSApplicationActivationPolicyAccessory`: able to show a window, with
    /// no second Dispatcher icon in the Dock while it does.
    const ACTIVATION_POLICY_ACCESSORY: i64 = 1;
    /// `NSApplicationActivateIgnoringOtherApps`.
    const ACTIVATE_IGNORING_OTHER_APPS: u64 = 1 << 1;

    unsafe fn ns_string(text: &str) -> *mut Object {
        let text = CString::new(text.replace('\0', "")).unwrap_or_default();
        msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()]
    }

    /// A modal alert; returns when it is dismissed. Must be on the main
    /// thread, which at startup it is.
    pub fn show_alert(title: &str, message: &str) {
        unsafe {
            let pool: *mut Object = msg_send![class!(NSAutoreleasePool), new];
            let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
            let _: BOOL = msg_send![app, setActivationPolicy: ACTIVATION_POLICY_ACCESSORY];
            let _: () = msg_send![app, activateIgnoringOtherApps: YES];
            let alert: *mut Object = msg_send![class!(NSAlert), new];
            let _: () = msg_send![alert, setMessageText: ns_string(title)];
            let _: () = msg_send![alert, setInformativeText: ns_string(message)];
            let _: i64 = msg_send![alert, runModal];
            let _: () = msg_send![pool, drain];
        }
    }

    /// Bring the Dispatcher that is running to the front.
    pub fn bring_forward(pid: u32) {
        unsafe {
            let running: *mut Object = msg_send![
                class!(NSRunningApplication),
                runningApplicationWithProcessIdentifier: pid as i32
            ];
            if !running.is_null() {
                let _: BOOL = msg_send![running, activateWithOptions: ACTIVATE_IGNORING_OTHER_APPS];
            }
        }
    }
}

/// Say that a Dispatcher is already running, show the one that is, and exit.
pub fn refuse_to_start(running: &RunningInstance) -> ! {
    let message = refusal_message(running, unix_millis_now());
    let _ = crate::debug_log::append_debug_log(&format!(
        "[backend:startup] not starting: another Dispatcher is already running pid={} version={} debug_build={} this_pid={}",
        running.pid.map_or("unknown".to_string(), |pid| pid.to_string()),
        running.version.as_deref().unwrap_or("unknown"),
        running
            .debug_build
            .map_or("unknown".to_string(), |debug| debug.to_string()),
        std::process::id()
    ));
    eprintln!("{}. {}", REFUSAL_TITLE, message);

    #[cfg(target_os = "macos")]
    {
        // Launched from the Dock or Finder there is no terminal to read the
        // line above in.
        native::show_alert(REFUSAL_TITLE, &message);
        if let Some(pid) = running.pid {
            native::bring_forward(pid);
        }
    }

    std::process::exit(1);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dispatcher-instance-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn nobody_else() -> Option<RunningInstance> {
        None
    }

    fn claim_now(dir: &Path) -> Claim {
        claim_in(dir, Duration::ZERO, nobody_else)
    }

    /// For a lock that should be free. Other tests start programs while these
    /// run, and for the instant between a fork and its exec the new process
    /// holds a copy of every open file, this lock included.
    fn claim_once_free(dir: &Path) -> Claim {
        claim_in(dir, Duration::from_secs(3), nobody_else)
    }

    #[test]
    fn the_first_dispatcher_takes_the_lock_and_says_who_it_is() {
        let dir = scratch_dir();

        let claim = claim_now(&dir);

        assert!(matches!(claim, Claim::Ours(_)));
        let holder =
            RunningInstance::from_json(&std::fs::read_to_string(dir.join(HOLDER_FILE)).unwrap());
        assert_eq!(holder.pid, Some(std::process::id()));
        assert_eq!(holder.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert_eq!(holder.debug_build, Some(cfg!(debug_assertions)));
        assert!(holder.started_unix_ms.is_some());
    }

    #[test]
    fn a_second_dispatcher_is_told_who_is_already_running() {
        let dir = scratch_dir();
        let _first = claim_now(&dir);

        match claim_now(&dir) {
            Claim::Taken(running) => assert_eq!(running.pid, Some(std::process::id())),
            _ => panic!("the second claim should find the lock taken"),
        }
    }

    #[test]
    fn the_lock_is_free_again_once_its_holder_is_gone() {
        let dir = scratch_dir();
        let first = claim_now(&dir);
        assert!(matches!(claim_now(&dir), Claim::Taken(_)));

        drop(first);

        assert!(matches!(claim_once_free(&dir), Claim::Ours(_)));
    }

    #[test]
    fn a_holder_that_is_on_its_way_out_is_waited_for() {
        let dir = scratch_dir();
        let first = claim_now(&dir);
        let leaving = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(first);
        });

        let claim = claim_in(&dir, Duration::from_secs(5), nobody_else);

        leaving.join().unwrap();
        assert!(matches!(claim, Claim::Ours(_)));
    }

    #[test]
    fn a_holder_that_stays_is_not_waited_for_past_the_grace() {
        let dir = scratch_dir();
        let _first = claim_now(&dir);
        let asked_at = Instant::now();

        let claim = claim_in(&dir, Duration::from_millis(300), nobody_else);

        assert!(matches!(claim, Claim::Taken(_)));
        assert!(asked_at.elapsed() >= Duration::from_millis(300));
        assert!(asked_at.elapsed() < Duration::from_secs(3));
    }

    /// The terminal daemon is started by the app and outlives it. If it kept
    /// the lock open, no Dispatcher could start again until it too was gone.
    #[cfg(unix)]
    #[test]
    fn a_program_the_holder_started_does_not_keep_the_lock() {
        let dir = scratch_dir();
        let first = claim_now(&dir);
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();

        drop(first);
        let claim = claim_once_free(&dir);

        let _ = child.kill();
        let _ = child.wait();
        assert!(matches!(claim, Claim::Ours(_)));
    }

    #[test]
    fn a_dispatcher_running_without_the_lock_still_counts() {
        let dir = scratch_dir();
        let older = RunningInstance {
            pid: Some(4242),
            version: Some("0.3.223".to_string()),
            debug_build: Some(true),
            started_unix_ms: None,
        };

        let claim = claim_in(&dir, Duration::ZERO, || Some(older.clone()));

        match claim {
            Claim::Taken(running) => assert_eq!(running, older),
            _ => panic!("a Dispatcher without the lock should still be in the way"),
        }
        // Nothing was kept: not the lock, so the older one is not locked out
        // later, and no claim to be the one that is running.
        assert!(!dir.join(HOLDER_FILE).exists());
        assert!(matches!(claim_once_free(&dir), Claim::Ours(_)));
    }

    #[test]
    fn a_lock_that_cannot_be_tried_does_not_look_taken() {
        let dir = scratch_dir();
        let in_the_way = dir.join("a-file");
        std::fs::write(&in_the_way, "").unwrap();

        // A directory cannot be made underneath a file.
        assert!(matches!(claim_now(&in_the_way.join("logs")), Claim::Unavailable(_)));
    }

    #[test]
    fn tells_an_app_from_its_daemon_and_from_other_programs() {
        let argv = |args: &[&str]| args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();

        assert!(is_dispatcher_app(&argv(&["target/debug/Dispatcher"]), "Dispatcher"));
        assert!(is_dispatcher_app(
            &argv(&["/Applications/Dispatcher.app/Contents/MacOS/Dispatcher"]),
            "Dispatcher"
        ));
        assert!(!is_dispatcher_app(
            &argv(&["/x/target/debug/Dispatcher", crate::daemon::DAEMON_ARG]),
            "Dispatcher"
        ));
        assert!(!is_dispatcher_app(&argv(&["/bin/zsh", "-l"]), "Dispatcher"));
        assert!(!is_dispatcher_app(&argv(&[]), "Dispatcher"));
        assert!(!is_dispatcher_app(&argv(&["Dispatcher"]), ""));
    }

    #[test]
    fn reads_a_run_marker_as_well_as_its_own_holder_file() {
        let marker = r#"{"pid":16265,"startedUnixMs":"1797961370000","version":"0.3.223","debugBuild":true}"#;

        assert_eq!(
            RunningInstance::from_json(marker),
            RunningInstance {
                pid: Some(16265),
                version: Some("0.3.223".to_string()),
                debug_build: Some(true),
                started_unix_ms: Some(1_797_961_370_000),
            }
        );
        assert_eq!(RunningInstance::from_json("not json"), RunningInstance::default());
    }

    #[test]
    fn the_refusal_says_which_dispatcher_is_running() {
        let running = RunningInstance {
            pid: Some(16265),
            version: Some("0.3.223".to_string()),
            debug_build: Some(true),
            started_unix_ms: Some(1_000_000),
        };

        assert_eq!(
            refusal_message(&running, 1_000_000 + 11 * 3_600_000 + 5 * 60_000),
            "Sorry, only one Dispatcher can run at a time, and one is already open \
             (a development build, version 0.3.223, started 11 hours ago, process 16265). \
             Switch to that one, or quit it and then open Dispatcher again."
        );
    }

    #[test]
    fn the_refusal_still_reads_well_when_nothing_is_known() {
        assert_eq!(
            refusal_message(&RunningInstance::default(), 0),
            "Sorry, only one Dispatcher can run at a time, and one is already open. \
             Switch to that one, or quit it and then open Dispatcher again."
        );
        assert!(refusal_message(
            &RunningInstance {
                debug_build: Some(false),
                ..RunningInstance::default()
            },
            0
        )
        .contains("(the installed app)"));
    }

    #[test]
    fn describes_how_long_ago_in_whole_units() {
        assert_eq!(describe_age(20_000), "less than a minute ago");
        assert_eq!(describe_age(60_000), "1 minute ago");
        assert_eq!(describe_age(59 * 60_000), "59 minutes ago");
        assert_eq!(describe_age(60 * 60_000), "1 hour ago");
        assert_eq!(describe_age(23 * 3_600_000), "23 hours ago");
        assert_eq!(describe_age(47 * 3_600_000), "1 day ago");
        assert_eq!(describe_age(4 * 86_400_000), "4 days ago");
    }
}
