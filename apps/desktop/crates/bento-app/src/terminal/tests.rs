use std::time::{Duration, Instant};

use super::*;

const SIZE: Size = Size { cols: 60, lines: 12, cell: [8, 18] };

fn running(s: &State, folder: &str) -> Terminal {
    let mut terminal = Terminal::new("tab-1", Beside::default(), Host::Here);
    terminal.folder = Folder::Known(Some(folder.to_owned()));
    terminal.size = Some(SIZE);
    terminal.start(&s.conn.bus);
    assert_eq!(terminal.failure, None);
    terminal
}

fn on_screen(terminal: &Terminal) -> String {
    let term = terminal.shell.as_ref().unwrap().term.lock();
    term.bounds_to_string(Point::new(term.topmost_line(), Column(0)), Point::new(term.bottommost_line(), term.last_column()))
}

fn wait(terminal: &mut Terminal, mut done: impl FnMut(&Terminal, Seen) -> bool) {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let seen = terminal.poll(&mut Tx::default());
        if done(terminal, seen) {
            return;
        }
        assert!(Instant::now() < until, "the screen says: {}", on_screen(terminal));
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_shell_runs_in_its_folder_and_leaving_it_closes_the_tab() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().canonicalize().unwrap();
    let mut terminal = running(&State::new(), path.to_str().unwrap());
    assert_eq!(terminal.name(), path.file_name().unwrap().to_str().unwrap());
    terminal.type_in(b"printf '<%s|%s>' \"$(pwd)\" \"$TERM_PROGRAM\"; printf '\\033]0;busy\\007'\r".to_vec());
    let said = format!("<{}|Bento>", path.display());
    wait(&mut terminal, |t, _| on_screen(t).replace('\n', "").contains(&said));
    wait(&mut terminal, |t, _| t.title.is_some());
    terminal.type_in(b"exit 3\r".to_vec());
    terminal.shell.as_mut().unwrap().long_ago();
    wait(&mut terminal, |_, seen| seen == Seen::Over);
}

#[test]
fn closing_a_terminal_ends_the_program_in_front_of_it() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("pid");
    let mut terminal = running(&State::new(), folder.path().to_str().unwrap());
    terminal.type_in(b"sh -c 'echo $$ > pid; exec sleep 300'\r".to_vec());
    wait(&mut terminal, |_, _| std::fs::read_to_string(&file).is_ok_and(|p| p.ends_with('\n')));
    let pid: i32 = std::fs::read_to_string(&file).unwrap().trim().parse().unwrap();
    drop(terminal);
    let until = Instant::now() + Duration::from_secs(10);
    // SAFETY: signal 0 only asks whether the process is there.
    while unsafe { libc::kill(pid, 0) } == 0 {
        assert!(Instant::now() < until, "sleep outlived its terminal");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_connection_that_failed_keeps_its_words_on_screen() {
    let mut terminal = running(&State::new(), "/");
    terminal.shell.as_mut().unwrap().over_ssh("vm");
    terminal.type_in(b"exit 255\r".to_vec());
    wait(&mut terminal, |t, _| t.failure.is_some());
    assert_eq!(terminal.failure.as_deref(), Some("The connection to vm ended."));
}

#[test]
fn a_drag_selects_and_typing_lets_go_of_it() {
    let mut terminal = running(&State::new(), "/");
    terminal.area = Some([600.0, 300.0]);
    terminal.type_in(b"PS1=; clear; printf 'one two\\n'\r".to_vec());
    // macOS's clear leaves the scrollback, which this reads too.
    wait(&mut terminal, |t, _| on_screen(t).lines().any(|l| l.starts_with("one two")));
    let [w, h] = view::cell(1.0);
    let line = (0..SIZE.lines).find(|n| {
        let term = terminal.shell.as_ref().unwrap().term.lock();
        term.grid()[Point::new(alacritty_terminal::index::Line(i32::from(*n)), Column(0))].c == 'o'
    });
    let y = PAD + (f32::from(line.unwrap()) + 0.5) * h;
    terminal.press(PAD + 4.2 * w, y, 1, Mods::NONE);
    terminal.drag_to(PAD + 6.8 * w, y, Mods::NONE);
    assert_eq!(terminal.selected().as_deref(), Some("two"));
    terminal.press(PAD + 1.0 * w, y, 2, Mods::NONE);
    assert_eq!(terminal.selected().as_deref(), Some("one"), "a double click takes the word");
    terminal.type_in(b" ".to_vec());
    assert_eq!(terminal.selected(), None);
}

#[test]
fn a_shells_title_is_cut_to_its_folder_and_a_programs_is_kept() {
    for (title, name) in [("dan@mac: ~/code/bento", "bento"), ("dan@mac:~", "~"), ("vim: a@b.rs", "vim: a@b.rs"), ("nvim src/main.rs", "nvim src/main.rs"), ("dan@mac: /", "dan@mac: /")] {
        assert_eq!(short_title(title), name);
    }
}

#[test]
fn an_empty_paste_does_not_hold_up_what_is_typed_next() {
    let mut terminal = running(&State::new(), "/");
    terminal.type_in(Vec::new());
    terminal.type_in(b"echo $((40 + 2))\r".to_vec());
    wait(&mut terminal, |t, _| on_screen(t).contains("42"));
}

/// Runs `stty raw` and prints what the program is sent, `count` bytes of it, with ESC as `^[`.
fn listen(terminal: &mut Terminal, asks: &str, count: usize) {
    let line = format!("stty raw -echo; printf '{asks}ready'; head -c {count} | cat -v; stty sane; echo; echo over\r");
    terminal.type_in(line.into_bytes());
}

#[test]
fn a_program_gets_its_answers_in_the_order_it_asked() {
    let mut terminal = running(&State::new(), "/");
    terminal.look.set(Some(view::look(1.0, &crate::theme::tokens("", true, &[]))));
    listen(&mut terminal, r"\033]11;?\033\\\033[c", 30);
    wait(&mut terminal, |t, _| on_screen(t).contains("\nover"));
    let said = on_screen(&terminal).replace('\n', "");
    let (color, attributes) = (said.find("^[]11;rgb:").expect(&said), said.find("^[[?6").expect(&said));
    assert!(color < attributes, "{said}");
}

#[test]
fn a_program_hears_when_its_tab_or_its_window_is_left() {
    let mut terminal = running(&State::new(), "/");
    listen(&mut terminal, r"\033[?1004h", 12);
    wait(&mut terminal, |t, _| t.mode().contains(TermMode::FOCUS_IN_OUT));
    terminal.focus_changed(true);
    terminal.window_changed(true);
    terminal.window_changed(false);
    terminal.window_changed(false);
    terminal.window_changed(true);
    terminal.focus_changed(false);
    terminal.window_changed(false);
    wait(&mut terminal, |t, _| on_screen(t).contains("^[[I^[[O^[[I^[[O"));
}
