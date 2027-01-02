//! The program behind a terminal tab: a shell on this computer, or one over
//! SSH, on a pseudo terminal whose screen `alacritty_terminal` keeps. Its
//! output arrives on a thread of its own, and wakes the app once per frame.

use std::collections::HashMap;
use std::fs::File;
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use alacritty_terminal::event::{Event, EventListener, WindowSize};
use alacritty_terminal::event_loop::{EventLoop, EventLoopSender, Msg};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::sync::FairMutex;
use alacritty_terminal::term::{Config, Osc52, Term};
use alacritty_terminal::tty;
use alacritty_terminal::vte::ansi::{Processor, Rgb, StdSyncHandler};

use crate::data::Bus;

const SCROLLBACK: usize = 10_000;
/// A shell that fails this soon never got going, so its words stay up to be read.
const STARTING: Duration = Duration::from_secs(2);
/// What ssh itself exits with when it could not connect or lost the connection.
const SSH_FAILED: i32 = 255;

/// The screen's size in cells, and a cell's in pixels.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Size {
    pub cols: u16,
    pub lines: u16,
    pub cell: [u16; 2],
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.screen_lines()
    }

    fn screen_lines(&self) -> usize {
        usize::from(self.lines)
    }

    fn columns(&self) -> usize {
        usize::from(self.cols)
    }
}

impl From<Size> for WindowSize {
    fn from(s: Size) -> WindowSize {
        WindowSize { num_lines: s.lines, num_cols: s.cols, cell_width: s.cell[0], cell_height: s.cell[1] }
    }
}

/// Where a shell runs: this computer, or what the person types after `ssh`.
#[derive(Clone, PartialEq, Debug)]
pub enum Host {
    Here,
    Ssh(String),
}

/// What a program says that its screen does not hold.
pub enum News {
    Title(Option<String>),
    Copy(String),
    /// A question only the theme can answer.
    Color(usize, Arc<dyn Fn(Rgb) -> String + Sync + Send>),
    /// An answer that waits its turn behind a colour's.
    Reply(String),
    Bell,
    Ended(Option<i32>),
}

/// Carries the terminal's events from its thread to the app.
#[derive(Clone)]
pub struct Events {
    news: Sender<News>,
    /// Something came since the app last looked, and it was woken for it.
    changed: Arc<AtomicBool>,
    bus: Bus,
    /// Answers the program's questions without waiting for a frame.
    input: Arc<OnceLock<EventLoopSender>>,
    /// Answers the app still has to send. Later ones wait behind them, since a program reads
    /// its answers in the order it asked.
    owed: Arc<AtomicUsize>,
}

impl Events {
    fn wake(&self) {
        if !self.changed.swap(true, Ordering::AcqRel) {
            self.bus.wake();
        }
    }

    fn tell(&self, news: News) {
        let _ = self.news.send(news);
        self.wake();
    }

    fn owe(&self, news: News) {
        self.owed.fetch_add(1, Ordering::AcqRel);
        self.tell(news);
    }
}

impl EventListener for Events {
    fn send_event(&self, event: Event) {
        match event {
            Event::Wakeup => self.wake(),
            Event::Title(title) => self.tell(News::Title(Some(title))),
            Event::ResetTitle => self.tell(News::Title(None)),
            Event::ClipboardStore(_, text) => self.tell(News::Copy(text)),
            Event::ColorRequest(index, answer) => self.owe(News::Color(index, answer)),
            Event::Bell => self.tell(News::Bell),
            Event::ChildExit(status) => self.tell(News::Ended(status.code())),
            Event::Exit => self.tell(News::Ended(None)),
            Event::PtyWrite(text) if self.owed.load(Ordering::Acquire) > 0 => self.owe(News::Reply(text)),
            Event::PtyWrite(text) => {
                if let Some(input) = self.input.get() {
                    let _ = input.send(Msg::Input(text.into_bytes().into()));
                }
            }
            Event::TextAreaSizeRequest(_) | Event::ClipboardLoad(..) | Event::MouseCursorDirty | Event::CursorBlinkingChange => {}
        }
    }
}

pub struct Shell {
    pub term: Arc<FairMutex<Term<Events>>>,
    input: EventLoopSender,
    news: Receiver<News>,
    changed: Arc<AtomicBool>,
    owed: Arc<AtomicUsize>,
    master: Option<File>,
    host: Host,
    started: Instant,
}

impl Shell {
    pub fn start(host: &Host, folder: Option<&str>, size: Size, bus: &Bus) -> std::io::Result<Shell> {
        let (shell, io) = Shell::open(host, &options(host, folder), size, bus)?;
        io.spawn();
        Ok(shell)
    }

    /// A screen with `words` on it, for a scene. Nothing runs behind it.
    pub fn pretend(words: &str, size: Size, bus: &Bus) -> std::io::Result<Shell> {
        let idle = tty::Options { shell: Some(tty::Shell::new("cat".into(), Vec::new())), ..Default::default() };
        let (shell, _) = Shell::open(&Host::Here, &idle, size, bus)?;
        Processor::<StdSyncHandler>::new().advance(&mut *shell.term.lock(), words.as_bytes());
        Ok(shell)
    }

    fn open(host: &Host, options: &tty::Options, size: Size, bus: &Bus) -> std::io::Result<(Shell, EventLoop<tty::Pty, Events>)> {
        let pty = tty::new(options, size.into(), 0)?;
        let (news, heard) = channel();
        let changed = Arc::new(AtomicBool::new(false));
        let input = Arc::new(OnceLock::new());
        let owed = Arc::new(AtomicUsize::new(0));
        let events = Events { news, changed: changed.clone(), bus: bus.clone(), input: input.clone(), owed: owed.clone() };
        let config = Config { scrolling_history: SCROLLBACK, osc52: Osc52::OnlyCopy, ..Config::default() };
        let term = Arc::new(FairMutex::new(Term::new(config, &size, events.clone())));
        let master = pty.file().try_clone().ok();
        let io = EventLoop::new(term.clone(), events, pty, true, false)?;
        let _ = input.set(io.channel());
        let shell = Shell { term, input: io.channel(), news: heard, changed, owed, master, host: host.clone(), started: Instant::now() };
        Ok((shell, io))
    }

    pub fn write(&self, bytes: impl Into<Vec<u8>>) {
        let bytes = bytes.into();
        // The event loop waits forever on an empty write, and everything typed later waits behind it.
        if !bytes.is_empty() {
            let _ = self.input.send(Msg::Input(bytes.into()));
        }
    }

    /// Sends what the app owed the program: the answer to a `News::Color` or a `News::Reply`.
    pub fn answer(&self, text: String) {
        self.write(text);
        self.owed.fetch_sub(1, Ordering::AcqRel);
    }

    pub fn resize(&self, size: Size) {
        self.term.lock().resize(size);
        let _ = self.input.send(Msg::Resize(size.into()));
    }

    /// Whether the screen or anything else changed since the last call.
    pub fn take_changed(&self) -> bool {
        self.changed.swap(false, Ordering::AcqRel)
    }

    pub fn take_news(&self) -> Vec<News> {
        self.news.try_iter().collect()
    }

    /// Why an ended shell's tab should stay, in words. None for one the person left.
    pub fn failure(&self, code: Option<i32>) -> Option<String> {
        match (&self.host, code?) {
            (_, 0) => None,
            (Host::Ssh(target), SSH_FAILED) => Some(format!("The connection to {target} ended.")),
            (_, code) if self.started.elapsed() < STARTING => Some(format!("The shell ended with code {code} as it started.")),
            _ => None,
        }
    }
}

#[cfg(test)]
impl Shell {
    /// As if it had been running for a while.
    pub fn long_ago(&mut self) {
        self.started = self.started.checked_sub(STARTING * 2).unwrap_or(self.started);
    }

    pub fn over_ssh(&mut self, target: &str) {
        self.host = Host::Ssh(target.to_owned());
    }
}

impl Drop for Shell {
    /// Ends the shell and the program in front of it, as closing a terminal window does.
    fn drop(&mut self) {
        if let Some(master) = &self.master {
            // SAFETY: plain calls on a descriptor this holds open. A group of 0 or 1 is never a program's here.
            unsafe {
                let group = libc::tcgetpgrp(master.as_raw_fd());
                if group > 1 {
                    libc::killpg(group, libc::SIGHUP);
                }
            }
        }
        let _ = self.input.send(Msg::Shutdown);
    }
}

fn options(host: &Host, folder: Option<&str>) -> tty::Options {
    let mut env: HashMap<String, String> =
        [("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("TERM_PROGRAM", "Bento"), ("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"))]
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .into();
    // An app opened from Finder has no language set, and programs then print no accents.
    if cfg!(target_os = "macos") && ["LANG", "LC_ALL", "LC_CTYPE"].iter().all(|name| std::env::var_os(name).is_none()) {
        env.insert("LANG".into(), "en_US.UTF-8".into());
    }
    let home = crate::shell_env::home();
    let (shell, working_directory) = match host {
        Host::Here => (login_shell(), folder.map(Into::into).filter(|f: &std::path::PathBuf| f.is_dir()).or(home)),
        Host::Ssh(target) => {
            env.insert("PATH".into(), crate::shell_env::path().to_owned());
            (Some(tty::Shell::new("ssh".into(), ssh_args(target, folder))), home)
        }
    };
    tty::Options { shell, working_directory, drain_on_exit: true, env }
}

/// The person's shell as a login shell on macOS, where their PATH is set only for one.
/// Elsewhere None, which is their shell as it is.
fn login_shell() -> Option<tty::Shell> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    Some(tty::Shell::new(shell, vec!["-l".into()]))
}

/// A shell on the other machine, in `folder` when it is there. Unlike the tunnel's ssh this
/// one may ask for a password, since the person is there to answer.
fn ssh_args(target: &str, folder: Option<&str>) -> Vec<String> {
    let (host, port) = crate::tunnel::split_target(target);
    let mut args: Vec<String> = ["-tt", "-o", "ServerAliveInterval=15", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new"].map(String::from).into();
    if let Some(port) = port {
        args.extend(["-p".into(), port.to_string()]);
    }
    let enter = folder.map(|f| format!("cd {} 2>/dev/null; ", quoted(f))).unwrap_or_default();
    args.extend(["--".into(), host.to_owned(), format!("{enter}exec \"$SHELL\" -l")]);
    args
}

fn quoted(path: &str) -> String {
    format!("'{}'", path.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shell_over_ssh_opens_in_the_folder_and_reads_no_name_as_an_option() {
        let args = ssh_args("dan@vm:2222", Some("/home/dan/it's here"));
        assert_eq!(args[args.len() - 5..], ["-p", "2222", "--", "dan@vm", r#"cd '/home/dan/it'\''s here' 2>/dev/null; exec "$SHELL" -l"#]);
        assert_eq!(ssh_args("vm", None).last().unwrap(), r#"exec "$SHELL" -l"#);
    }
}
