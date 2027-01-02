//! What a key, a paste or the mouse sends to the program, as xterm does.

use alacritty_terminal::term::TermMode;
use rune::{Key, KeyEvent, KeyPlatform, Mods};

/// What a key pressed on the screen does.
#[derive(PartialEq, Debug)]
pub enum Does {
    Send(Vec<u8>),
    Copy,
    Paste,
    SelectAll,
    Clear,
    Scroll(Scrolls),
    /// The app's own shortcut, or nothing.
    Nothing,
}

#[derive(PartialEq, Debug)]
pub enum Scrolls {
    PageUp,
    PageDown,
    Top,
    Bottom,
}

pub fn pressed(ev: &KeyEvent, mode: TermMode, platform: KeyPlatform) -> Does {
    let m = ev.mods;
    let mac = platform == KeyPlatform::Mac;
    if m.shift && !m.alt && !m.ctrl && !m.cmd && !mode.contains(TermMode::ALT_SCREEN) {
        let to = match ev.key {
            Key::PageUp => Some(Scrolls::PageUp),
            Key::PageDown => Some(Scrolls::PageDown),
            Key::Home => Some(Scrolls::Top),
            Key::End => Some(Scrolls::Bottom),
            _ => None,
        };
        if let Some(to) = to {
            return Does::Scroll(to);
        }
    }
    if mac && m.cmd {
        return with_command(ev);
    }
    if !mac && m.ctrl && m.shift {
        return match ev.key {
            Key::Command('c') => Does::Copy,
            Key::Command('v') => Does::Paste,
            Key::Command('a') => Does::SelectAll,
            Key::Command('k') => Does::Clear,
            Key::Command(_) => Does::Nothing,
            _ => bytes(ev, mode, mac).map_or(Does::Nothing, Does::Send),
        };
    }
    if !mac && m.shift && ev.key == Key::Insert {
        return Does::Paste;
    }
    // The app's pages and settings, which no program in a terminal can be sent.
    if !mac && m.ctrl && (m.alt && matches!(ev.key, Key::Command(_)) || matches!(ev.key, Key::Command('0'..='9' | ','))) {
        return Does::Nothing;
    }
    bytes(ev, mode, mac).map_or(Does::Nothing, Does::Send)
}

/// ⌘ and a key on a Mac: the edits a Mac's text fields have, as the shell's own keys for them.
fn with_command(ev: &KeyEvent) -> Does {
    if ev.mods.shift || ev.mods.alt || ev.mods.ctrl {
        return Does::Nothing;
    }
    match ev.key {
        Key::Command('c') => Does::Copy,
        Key::Command('v') => Does::Paste,
        Key::Command('a') => Does::SelectAll,
        Key::Command('k') => Does::Clear,
        Key::Left => Does::Send(vec![0x01]),
        Key::Right => Does::Send(vec![0x05]),
        Key::Backspace => Does::Send(vec![0x15]),
        _ => Does::Nothing,
    }
}

fn bytes(ev: &KeyEvent, mode: TermMode, mac: bool) -> Option<Vec<u8>> {
    let m = ev.mods;
    let escaped = |bytes: &[u8]| if m.alt { [b"\x1b", bytes].concat() } else { bytes.to_vec() };
    Some(match &ev.key {
        // Agents and shells that take more than one line read this as a new one.
        Key::Enter if m.shift => b"\x1b\r".to_vec(),
        Key::Enter => escaped(b"\r"),
        Key::Backspace => escaped(if m.ctrl { b"\x08" } else { b"\x7f" }),
        Key::Tab if m.shift => b"\x1b[Z".to_vec(),
        Key::Tab => escaped(b"\t"),
        Key::Escape => escaped(b"\x1b"),
        // A Mac's word by word keys, which its shells know under these names.
        Key::Left if mac && m.alt => b"\x1bb".to_vec(),
        Key::Right if mac && m.alt => b"\x1bf".to_vec(),
        Key::Up => cursor('A', m, mode),
        Key::Down => cursor('B', m, mode),
        Key::Right => cursor('C', m, mode),
        Key::Left => cursor('D', m, mode),
        Key::Home => cursor('H', m, mode),
        Key::End => cursor('F', m, mode),
        Key::Insert => tilde(2, m),
        Key::Delete => tilde(3, m),
        Key::PageUp => tilde(5, m),
        Key::PageDown => tilde(6, m),
        Key::Function(n) => function(*n, m)?,
        Key::Command(c) => escaped(&[control(*c)?]),
        Key::Text(text) => {
            let mut chars = text.chars();
            match (chars.next()?, chars.next()) {
                (c, None) if m.ctrl && !m.alt => control(c).map_or_else(|| text.clone().into_bytes(), |b| vec![b]),
                // Option types its own characters on a Mac. Ctrl and Alt together are AltGr elsewhere.
                _ if m.alt && !m.ctrl && !mac => escaped(text.as_bytes()),
                _ => text.clone().into_bytes(),
            }
        }
        _ => return None,
    })
}

/// The control character Ctrl makes of `c`.
fn control(c: char) -> Option<u8> {
    Some(match c.to_ascii_lowercase() {
        c @ ('\0'..='\x1f') => c as u8,
        c @ 'a'..='z' => c as u8 - b'a' + 1,
        ' ' | '@' | '2' => 0,
        '[' | '3' => 0x1b,
        '\\' | '4' => 0x1c,
        ']' | '5' => 0x1d,
        '^' | '6' => 0x1e,
        '_' | '/' | '-' | '7' => 0x1f,
        '?' | '8' => 0x7f,
        _ => return None,
    })
}

/// xterm's number for the modifiers held, 1 for none.
fn held(m: Mods) -> u8 {
    1 + u8::from(m.shift) + 2 * u8::from(m.alt) + 4 * u8::from(m.ctrl)
}

fn cursor(last: char, m: Mods, mode: TermMode) -> Vec<u8> {
    match held(m) {
        1 if mode.contains(TermMode::APP_CURSOR) => format!("\x1bO{last}"),
        1 => format!("\x1b[{last}"),
        held => format!("\x1b[1;{held}{last}"),
    }
    .into_bytes()
}

fn tilde(code: u8, m: Mods) -> Vec<u8> {
    match held(m) {
        1 => format!("\x1b[{code}~"),
        held => format!("\x1b[{code};{held}~"),
    }
    .into_bytes()
}

fn function(n: u8, m: Mods) -> Option<Vec<u8>> {
    const CODES: [u8; 8] = [15, 17, 18, 19, 20, 21, 23, 24];
    Some(match n {
        1..=4 => {
            let last = char::from(b'P' + n - 1);
            match held(m) {
                1 => format!("\x1bO{last}"),
                held => format!("\x1b[1;{held}{last}"),
            }
            .into_bytes()
        }
        5..=12 => tilde(CODES[usize::from(n) - 5], m),
        _ => return None,
    })
}

/// Pasted text as the program should get it. A program that asked to be told of a paste gets it
/// between marks, which the text itself cannot end: not with the mark, nor with the Ctrl+C that
/// stops a shell reading it.
pub fn pasted(text: &str, mode: TermMode) -> Vec<u8> {
    if mode.contains(TermMode::BRACKETED_PASTE) {
        let text = text.replace(['\x1b', '\x03'], "").replace("\r\n", "\n").replace('\n', "\r");
        return format!("\x1b[200~{text}\x1b[201~").into_bytes();
    }
    text.replace("\r\n", "\r").replace('\n', "\r").into_bytes()
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mouse {
    Down,
    Drag,
    Up,
    /// Moving with no button held.
    Move,
    WheelUp,
    WheelDown,
}

/// The mouse at a cell, for a program that asked to hear of it. None when it did not ask.
pub fn mouse(what: Mouse, [col, line]: [usize; 2], m: Mods, mode: TermMode) -> Option<Vec<u8>> {
    let wanted = match what {
        Mouse::Move => TermMode::MOUSE_MOTION,
        Mouse::Drag => TermMode::MOUSE_MOTION | TermMode::MOUSE_DRAG,
        _ => TermMode::MOUSE_MODE,
    };
    if !mode.intersects(wanted) {
        return None;
    }
    let button = match what {
        Mouse::Down | Mouse::Up => 0,
        Mouse::Drag => 32,
        Mouse::Move => 35,
        Mouse::WheelUp => 64,
        Mouse::WheelDown => 65,
    } + 4 * u8::from(m.shift)
        + 8 * u8::from(m.alt)
        + 16 * u8::from(m.ctrl);
    if mode.contains(TermMode::SGR_MOUSE) {
        let last = if what == Mouse::Up { 'm' } else { 'M' };
        return Some(format!("\x1b[<{button};{};{}{last}", col + 1, line + 1).into_bytes());
    }
    let place = |n: usize| u8::try_from(n + 33).ok();
    let button = if what == Mouse::Up { button + 3 } else { button };
    Some(vec![0x1b, b'[', b'M', button + 32, place(col)?, place(line)?])
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINUX: KeyPlatform = KeyPlatform::Linux;
    const MAC: KeyPlatform = KeyPlatform::Mac;

    fn key(key: Key, mods: &str) -> KeyEvent {
        let on = |name| mods.contains(name);
        KeyEvent { key, mods: Mods { shift: on("shift"), cmd: on("cmd") || on("ctrl,"), alt: on("alt"), ctrl: on("ctrl"), logo: false } }
    }

    fn sent(k: Key, mods: &str, platform: KeyPlatform) -> String {
        match pressed(&key(k, mods), TermMode::NONE, platform) {
            Does::Send(bytes) => String::from_utf8(bytes).unwrap(),
            other => format!("{other:?}"),
        }
    }

    #[test]
    fn keys_reach_the_program_as_xterm_sends_them() {
        let text = |t: &str| Key::Text(t.into());
        assert_eq!(sent(text("é"), "", MAC), "é");
        assert_eq!(sent(text("c"), "ctrl", MAC), "\x03", "a Mac's Ctrl types");
        assert_eq!(sent(Key::Command('c'), "ctrl,", LINUX), "\x03", "and elsewhere it is the command key");
        assert_eq!(sent(text("å"), "alt", MAC), "å");
        assert_eq!(sent(text("b"), "alt", LINUX), "\x1bb");
        assert_eq!(sent(text("@"), "ctrl,alt", LINUX), "@", "AltGr");
        assert_eq!(sent(Key::Left, "alt", MAC), "\x1bb");
        assert_eq!(sent(Key::Left, "ctrl,", LINUX), "\x1b[1;5D");
        assert_eq!(sent(Key::Enter, "shift", MAC), "\x1b\r");
        assert_eq!(sent(Key::Tab, "shift", MAC), "\x1b[Z");
        assert_eq!(sent(Key::Function(1), "", MAC), "\x1bOP");
        assert_eq!(sent(Key::Function(5), "shift", MAC), "\x1b[15;2~");
        let up = pressed(&key(Key::Up, ""), TermMode::APP_CURSOR, MAC);
        assert_eq!(up, Does::Send(b"\x1bOA".to_vec()), "vim asks for these");
    }

    #[test]
    fn copy_paste_and_the_apps_shortcuts_are_not_sent() {
        let does = |k, mods, platform| pressed(&key(k, mods), TermMode::NONE, platform);
        assert_eq!(does(Key::Command('c'), "cmd", MAC), Does::Copy);
        assert_eq!(does(Key::Command('v'), "ctrl,shift", LINUX), Does::Paste);
        assert_eq!(does(Key::Command('n'), "cmd", MAC), Does::Nothing);
        assert_eq!(does(Key::Command('1'), "ctrl,", LINUX), Does::Nothing);
        assert_eq!(does(Key::Command('i'), "ctrl,alt", LINUX), Does::Nothing);
        assert_eq!(does(Key::PageUp, "shift", LINUX), Does::Scroll(Scrolls::PageUp));
        assert_eq!(pressed(&key(Key::PageUp, "shift"), TermMode::ALT_SCREEN, LINUX), Does::Send(b"\x1b[5;2~".to_vec()));
    }

    #[test]
    fn a_paste_cannot_end_its_own_marks() {
        assert_eq!(pasted("a\r\nb\n", TermMode::NONE), b"a\rb\r");
        assert_eq!(pasted("a\x1b[201~\x03\nrm", TermMode::BRACKETED_PASTE), b"\x1b[200~a[201~\rrm\x1b[201~");
    }

    #[test]
    fn the_mouse_is_told_only_to_a_program_that_asked() {
        let clicks = TermMode::MOUSE_REPORT_CLICK;
        assert_eq!(mouse(Mouse::Down, [0, 0], Mods::NONE, TermMode::NONE), None);
        assert_eq!(mouse(Mouse::Drag, [0, 0], Mods::NONE, clicks), None);
        assert_eq!(mouse(Mouse::Up, [2, 4], Mods::NONE, clicks | TermMode::SGR_MOUSE), Some(b"\x1b[<0;3;5m".to_vec()));
        assert_eq!(mouse(Mouse::WheelUp, [2, 4], Mods::NONE, clicks), Some(b"\x1b[M`#%".to_vec()));
    }
}
