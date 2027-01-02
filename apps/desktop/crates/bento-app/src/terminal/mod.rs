//! A terminal tab in the browser's panel: a shell in the folder of the
//! conversation beside it, on the computer that conversation is on.

mod colors;
mod draw;
pub mod fixtures;
mod keys;
mod link;
mod rows;
mod shell;
mod view;

use std::cell::{Cell, RefCell};

use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::{TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::{ClearMode, Handler};
use rune::{Ime, KeyEvent, Mods, Tx};

use crate::data::Bus;
use crate::machines::Kind;
use crate::state::{Screen, State};
use keys::{Does, Mouse, Scrolls};
use rows::{Look, Rows};
use shell::{Host, News, Shell, Size};

pub use view::screen;

/// Between the panel's edge and the first cell.
const PAD: f32 = 12.0;

/// What a terminal was opened beside, which says where its shell starts.
#[derive(Clone, PartialEq, Debug, Default)]
pub struct Beside {
    pub session: Option<String>,
    project: Option<String>,
    machine: Option<String>,
}

impl Beside {
    /// The conversation on screen: the thread in the side pane when one is open, else the page's own.
    pub fn now(s: &State) -> Beside {
        let (session, machine) = match s.screen {
            Screen::Board => (s.selected.clone(), s.selected_machine.clone()),
            Screen::Project if s.chat.drawer.is_some() => (s.chat.drawer.clone(), s.chat.machine.clone()),
            Screen::Sessions | Screen::Project => crate::pages::sessions::showing(s).open.as_ref().map(|o| (Some(o.session.clone()), o.machine.clone())).unwrap_or_default(),
            _ => Default::default(),
        };
        let machine = machine.filter(|_| session.is_some());
        Beside { session, project: s.project.clone(), machine }
    }
}

enum Folder {
    Asked,
    /// None is the person's home.
    Known(Option<String>),
}

/// What came of looking at a terminal once.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Seen {
    Same,
    Changed,
    Rang,
    /// The person left the shell.
    Over,
}

pub struct Terminal {
    pub beside: Beside,
    /// Its element, which has the keyboard while the person types in it. One per tab, so that
    /// a tab shown in another's place is laid out and focused on its own.
    screen: String,
    /// The id of its tab.
    tab: String,
    host: Host,
    folder: Folder,
    shell: Option<Shell>,
    /// What the program calls itself.
    title: Option<String>,
    /// Why there is no shell, or why it ended, in words.
    failure: Option<String>,
    /// The screen's width and height in points, once it was laid out.
    area: Option<[f32; 2]>,
    scale: f32,
    size: Option<Size>,
    look: Cell<Option<Look>>,
    rows: RefCell<Rows>,
    focused: bool,
    /// The person is in another window or app.
    away: bool,
    /// Takes the keyboard when it is next on screen.
    wants_focus: bool,
    /// What an input method is composing, and its caret in bytes.
    composing: Option<(String, Option<usize>)>,
    /// The wheel's turn that did not fill a line yet.
    wheel: f32,
    /// The program follows this press, not the selection.
    pressed_program: bool,
    mouse_at: Option<[usize; 2]>,
    /// The link under the pointer, while ⌘ or Ctrl is held.
    link: Option<link::Link>,
}

pub struct Msg {
    pub tab: String,
    folder: Option<String>,
}

pub fn apply(s: &mut State, m: Msg) {
    let bus = s.conn.bus.clone();
    if let Some(terminal) = s.browser.terminal(&m.tab) {
        terminal.folder = Folder::Known(m.folder);
        terminal.start(&bus);
    }
}

impl Terminal {
    /// A terminal beside what is on screen. Its shell starts once the folder and the screen's size are known.
    pub fn beside(s: &State, tab: &str) -> Terminal {
        let beside = Beside::now(s);
        let (host, failure) = host(s, beside.machine.as_deref());
        let mut terminal = Terminal::new(tab, beside, host);
        terminal.failure = failure;
        terminal.folder = terminal.ask_folder(s, tab);
        terminal
    }

    fn new(tab: &str, beside: Beside, host: Host) -> Terminal {
        Terminal {
            beside,
            screen: format!("terminal-screen-{tab}"),
            tab: tab.to_owned(),
            host,
            folder: Folder::Asked,
            shell: None,
            title: None,
            failure: None,
            area: None,
            scale: 1.0,
            size: None,
            look: Cell::new(None),
            rows: RefCell::default(),
            focused: false,
            away: false,
            wants_focus: true,
            composing: None,
            wheel: 0.0,
            pressed_program: false,
            mouse_at: None,
            link: None,
        }
    }

    fn ask_folder(&self, s: &State, tab: &str) -> Folder {
        let (tab, session, project) = (tab.to_owned(), self.beside.session.clone(), self.beside.project.clone());
        let client = crate::placement::client_for(s, self.beside.machine.as_deref());
        // A server from before the folder route knows none, and the shell opens at home.
        let asked = s.conn.spawn_on(client, move |c| {
            let folder = match session {
                Some(session) => c.session_folder(&session).ok().flatten(),
                None => c.list_projects().ok().and_then(|all| all.into_iter().find(|p| Some(&p.id) == project.as_ref())?.local_path),
            };
            Msg { tab, folder }
        });
        if asked { Folder::Asked } else { Folder::Known(None) }
    }

    fn start(&mut self, bus: &Bus) {
        let (Folder::Known(folder), Some(size), None, None) = (&self.folder, self.size, &self.shell, &self.failure) else { return };
        match Shell::start(&self.host, folder.as_deref(), size, bus) {
            Ok(shell) => self.shell = Some(shell),
            Err(why) => self.failure = Some(format!("The shell did not start: {why}")),
        }
    }

    fn start_again(&mut self, bus: &Bus) {
        (self.shell, self.failure, self.title) = (None, None, None);
        self.wants_focus = true;
        self.start(bus);
    }

    /// What its tab says: the program's own title, else the folder it opened in.
    pub fn name(&self) -> String {
        let folder = match &self.folder {
            Folder::Known(Some(path)) => last_part(path),
            _ => None,
        };
        self.title.as_deref().map(short_title).or(folder).unwrap_or("Terminal").to_owned()
    }

    pub fn take_keyboard(&mut self) {
        self.wants_focus = true;
    }

    pub fn leave_keyboard(&mut self) {
        self.wants_focus = false;
    }

    pub fn has_keyboard(&self) -> bool {
        self.focused || self.wants_focus
    }

    pub fn poll(&mut self, tx: &mut Tx) -> Seen {
        let Some(shell) = &self.shell else { return Seen::Same };
        if !shell.take_changed() {
            return Seen::Same;
        }
        let mut seen = Seen::Changed;
        for news in shell.take_news() {
            match news {
                News::Title(title) => self.title = title.map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()),
                News::Copy(text) => tx.copy(text),
                News::Color(index, answer) => {
                    let color = self.look.get().map(|look| look.colors.numbered(index, shell.term.lock().colors()));
                    shell.answer(color.map(|c| answer(colors::answer(c))).unwrap_or_default());
                }
                News::Reply(text) => shell.answer(text),
                News::Bell => seen = Seen::Rang,
                News::Ended(_) if self.failure.is_some() => {}
                News::Ended(code) => match shell.failure(code) {
                    Some(why) => self.failure = Some(why),
                    None => return Seen::Over,
                },
            }
        }
        seen
    }

    /// Follows the window while it is the tab on screen: the display's scale and the keyboard.
    pub fn on_screen(&mut self, tx: &mut Tx, bus: &Bus) {
        if tx.scale() != self.scale && let Some(area) = self.area {
            self.laid_out(area, tx.scale(), bus);
        }
        if self.area.is_some() && std::mem::take(&mut self.wants_focus) {
            tx.focus(&self.screen, false);
        }
    }

    fn laid_out(&mut self, area: [f32; 2], scale: f32, bus: &Bus) {
        (self.area, self.scale) = (Some(area), scale);
        let [w, h] = view::cell(scale);
        let fits = |room: f32, cell: f32| ((room - 2.0 * PAD) / cell).floor();
        let (cols, lines) = (fits(area[0], w), fits(area[1], h));
        // A pane on its way in or out is too small to hold a shell's prompt.
        if cols < 2.0 || lines < 1.0 {
            return;
        }
        let size = Size { cols: cols as u16, lines: lines as u16, cell: [(w * scale) as u16, (h * scale) as u16] };
        if self.size.replace(size) != Some(size) && let Some(shell) = &self.shell {
            shell.resize(size);
        }
        self.start(bus);
    }

    fn mode(&self) -> TermMode {
        self.shell.as_ref().map_or(TermMode::NONE, |shell| *shell.term.lock().mode())
    }

    /// Sends what the person typed, and shows the line they typed it on.
    fn type_in(&mut self, bytes: Vec<u8>) {
        if let Some(shell) = &self.shell {
            let mut term = shell.term.lock();
            term.selection = None;
            term.scroll_display(Scroll::Bottom);
            drop(term);
            shell.write(bytes);
        }
    }

    fn key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        match keys::pressed(ev, self.mode(), tx.key_platform()) {
            Does::Send(bytes) => self.type_in(bytes),
            Does::Copy => self.copy(tx),
            Does::Paste => paste(tx),
            Does::SelectAll => self.select_all(),
            Does::Clear => self.clear(),
            Does::Scroll(to) => self.scroll(match to {
                Scrolls::PageUp => Scroll::PageUp,
                Scrolls::PageDown => Scroll::PageDown,
                Scrolls::Top => Scroll::Top,
                Scrolls::Bottom => Scroll::Bottom,
            }),
            Does::Nothing => return false,
        }
        true
    }

    fn ime(&mut self, ime: &Ime) {
        match ime {
            Ime::Preedit(text, caret, _) => self.composing = (!text.is_empty()).then(|| (text.clone(), caret.map(|(start, _)| start))),
            Ime::Commit(text) => {
                self.composing = None;
                self.type_in(text.clone().into_bytes());
            }
            Ime::Disabled => self.composing = None,
            Ime::Select(_) | Ime::Enabled => {}
        }
    }

    fn selected(&self) -> Option<String> {
        self.shell.as_ref()?.term.lock().selection_to_string().filter(|t| !t.is_empty())
    }

    fn copy(&self, tx: &mut Tx) {
        if let Some(text) = self.selected() {
            tx.copy(text);
        }
    }

    fn select_all(&mut self) {
        if let Some(shell) = &self.shell {
            let mut term = shell.term.lock();
            let mut all = Selection::new(SelectionType::Lines, Point::new(term.topmost_line(), Column(0)), Side::Left);
            all.update(Point::new(term.bottommost_line(), term.last_column()), Side::Right);
            term.selection = Some(all);
        }
    }

    /// Clears the screen and what scrolled off it. The program draws its prompt again.
    fn clear(&mut self) {
        if let Some(shell) = &self.shell {
            let mut term = shell.term.lock();
            if term.mode().contains(TermMode::ALT_SCREEN) {
                return;
            }
            term.selection = None;
            term.clear_screen(ClearMode::Saved);
            drop(term);
            shell.write(*b"\x0c");
        }
    }

    fn scroll(&mut self, by: Scroll) {
        if let Some(shell) = &self.shell {
            shell.term.lock().scroll_display(by);
        }
    }

    /// The cell of the screen at a point of the element, and the half of it.
    fn cell_at(&self, x: f32, y: f32) -> ([usize; 2], Side) {
        let [w, h] = view::cell(self.scale);
        let size = self.size.unwrap_or(Size { cols: 1, lines: 1, cell: [1, 1] });
        let col = (x - PAD) / w;
        let clamp = |n: f32, count: u16| (n.max(0.0) as usize).min(usize::from(count) - 1);
        let side = if col < 0.0 || (col.fract() < 0.5 && col < f32::from(size.cols)) { Side::Left } else { Side::Right };
        ([clamp(col, size.cols), clamp((y - PAD) / h, size.lines)], side)
    }

    /// Tells the program of the mouse, when it asked to hear of it. Shift keeps the mouse for selecting.
    fn tell_mouse(&mut self, what: Mouse, at: [usize; 2], mods: Mods) -> bool {
        if mods.shift {
            return false;
        }
        let Some(bytes) = keys::mouse(what, at, mods, self.mode()) else { return false };
        // Only a new cell is news to it.
        let moving = matches!(what, Mouse::Move | Mouse::Drag);
        if self.mouse_at.replace(at) != Some(at) || !moving {
            self.shell.as_ref().inspect(|shell| shell.write(bytes));
        }
        true
    }

    fn press(&mut self, x: f32, y: f32, clicks: u32, mods: Mods) {
        let (at, side) = self.cell_at(x, y);
        self.pressed_program = self.tell_mouse(Mouse::Down, at, mods);
        if self.pressed_program {
            return;
        }
        let Some(shell) = &self.shell else { return };
        let mut term = shell.term.lock();
        let point = viewport_to_point(term.grid().display_offset(), Point::new(at[1], Column(at[0])));
        match &mut term.selection {
            Some(selection) if mods.shift => selection.update(point, side),
            selection => {
                let by = match clicks {
                    0 | 1 => SelectionType::Simple,
                    2 => SelectionType::Semantic,
                    _ => SelectionType::Lines,
                };
                *selection = Some(Selection::new(by, point, side));
            }
        }
    }

    fn drag_to(&mut self, x: f32, y: f32, mods: Mods) {
        let (at, side) = self.cell_at(x, y);
        if self.pressed_program {
            self.tell_mouse(Mouse::Drag, at, mods);
            return;
        }
        let (Some(shell), Some([_, height])) = (&self.shell, self.area) else { return };
        let mut term = shell.term.lock();
        if y < 0.0 || y > height {
            term.scroll_display(Scroll::Delta(if y < 0.0 { 1 } else { -1 }));
        }
        let point = viewport_to_point(term.grid().display_offset(), Point::new(at[1], Column(at[0])));
        if let Some(selection) = &mut term.selection {
            selection.update(point, side);
        }
    }

    fn release(&mut self, x: f32, y: f32, mods: Mods) {
        if std::mem::take(&mut self.pressed_program) {
            self.tell_mouse(Mouse::Up, self.cell_at(x, y).0, mods);
        }
    }

    /// Turns the wheel by `dy` points: for the program when it follows the mouse, as arrow keys in
    /// one that fills the screen, and otherwise through what scrolled off.
    fn turn_wheel(&mut self, x: f32, y: f32, dy: f32, mods: Mods) {
        self.wheel += dy / view::cell(self.scale)[1];
        let lines = self.wheel.trunc() as i32;
        self.wheel -= lines as f32;
        if lines == 0 {
            return;
        }
        let (at, mode) = (self.cell_at(x, y).0, self.mode());
        let what = if lines > 0 { Mouse::WheelUp } else { Mouse::WheelDown };
        if self.tell_mouse(what, at, mods) {
            for _ in 1..lines.abs() {
                self.tell_mouse(what, at, mods);
            }
        } else if mode.contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL) {
            let arrow: &[u8] = match (lines > 0, mode.contains(TermMode::APP_CURSOR)) {
                (true, true) => b"\x1bOA",
                (true, false) => b"\x1b[A",
                (false, true) => b"\x1bOB",
                (false, false) => b"\x1b[B",
            };
            self.shell.as_ref().inspect(|shell| shell.write(arrow.repeat(lines.unsigned_abs() as usize)));
        } else {
            self.scroll(Scroll::Delta(lines));
        }
    }

    fn link_at(&self, x: f32, y: f32) -> Option<link::Link> {
        let ([col, line], _) = self.cell_at(x, y);
        let term = self.shell.as_ref()?.term.lock();
        link::at(&term, viewport_to_point(term.grid().display_offset(), Point::new(line, Column(col))))
    }

    /// Follows the pointer. True when what is drawn changed.
    fn hover(&mut self, x: f32, y: f32, mods: Mods) -> bool {
        self.tell_mouse(Mouse::Move, self.cell_at(x, y).0, mods);
        let link = if mods.cmd { self.link_at(x, y) } else { None };
        let changed = link != self.link;
        self.link = link;
        changed
    }

    fn focus_changed(&mut self, focused: bool) {
        self.focused = focused;
        self.composing = None;
        if !self.away {
            self.tell_focus(focused);
        }
    }

    /// The window came to the front or left it, which an element's own focus does not follow.
    pub fn window_changed(&mut self, in_front: bool) {
        let was_away = std::mem::replace(&mut self.away, !in_front);
        if self.focused && was_away == in_front {
            self.tell_focus(in_front);
        }
    }

    fn tell_focus(&self, focused: bool) {
        if self.mode().contains(TermMode::FOCUS_IN_OUT)
            && let Some(shell) = &self.shell
        {
            shell.write(*if focused { b"\x1b[I" } else { b"\x1b[O" });
        }
    }
}

fn last_part(path: &str) -> Option<&str> {
    path.trim_end_matches('/').rsplit('/').next().filter(|n| !n.is_empty())
}

/// The folder alone out of `user@host: /a/long/path`, which many shells set as their title.
fn short_title(title: &str) -> &str {
    let path = title.split_once(':').filter(|(who, _)| who.contains('@') && !who.contains(' ')).map(|(_, path)| path.trim_start());
    path.filter(|p| p.starts_with(['/', '~'])).and_then(last_part).unwrap_or(title)
}

/// The computer a machine's terminal runs on, or why it cannot.
fn host(s: &State, machine: Option<&str>) -> (Host, Option<String>) {
    let Some(id) = machine else { return (Host::Here, None) };
    match s.machines.list.iter().find(|m| m.id == id).map(|m| (&m.kind, &m.name)) {
        Some((Kind::Ssh { target, .. }, _)) => (Host::Ssh(target.clone()), None),
        Some((Kind::Direct { .. }, name)) => (Host::Here, Some(format!("{name} was added by its address, which reaches Bento there but no shell. Add it over SSH to open terminals on it."))),
        None => (Host::Here, Some("The server this conversation is on was removed.".into())),
    }
}

/// Puts the clipboard into the terminal in front.
fn paste(tx: &mut Tx) {
    let window = tx.window_key().map(str::to_owned);
    tx.read_clipboard(move |s: &mut State, content, _| {
        s.enter(crate::state::window_id(window.as_deref()));
        if let Some(terminal) = s.browser.front_terminal() {
            let bytes = keys::pasted(content.text(), terminal.mode());
            terminal.type_in(bytes);
        }
    });
}

/// An input method's words, for the terminal that has the keyboard.
pub fn on_ime(s: &mut State, ime: &Ime, tx: &mut Tx) -> bool {
    s.enter(crate::state::window_id(tx.window_key()));
    let Some(terminal) = s.browser.front_terminal().filter(|t| t.focused) else { return false };
    terminal.ime(ime);
    true
}

#[cfg(test)]
mod tests;
