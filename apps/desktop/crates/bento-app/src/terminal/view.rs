//! The terminal drawn: its rows, the cursor, and what an input method is composing.

use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Point};
use alacritty_terminal::term::{RenderableCursor, point_to_viewport};
use alacritty_terminal::vte::ansi::CursorShape;
use rune::{Cursor, Drag, El, ImePurpose, KeyEvent, LineCap, Phase, PointerEvent, PopupItem, PopupMenu, Shape, TextStyle, Tx, WheelEvent, col, el, row, text};
use rune_kit::Kit;

use super::colors::Colors;
use super::link::Link;
use super::rows::Look;
use super::{PAD, Terminal, paste};
use crate::icons;
use crate::state::State;
use crate::theme::{Tokens, label};

const SIZE: f32 = 13.0;
const LINE: f32 = 1.35;
const THUMB: f32 = 5.0;
/// Shorter than this a thumb is hard to see.
const LEAST_THUMB: f32 = 24.0;

fn face() -> TextStyle {
    let mut style = TextStyle::new(SIZE, 400.0).mono();
    // A ligature would take more cells than its characters have.
    style.features = "'calt' 0, 'liga' 0";
    style
}

fn advance() -> f32 {
    rune::text::advance("MMMMMMMMMM", face()) / 10.0
}

/// A cell's width and height in points, each a whole number of the display's pixels.
pub fn cell(scale: f32) -> [f32; 2] {
    let whole = |points: f32| (points * scale).round().max(1.0) / scale;
    [whole(advance()), whole(SIZE * LINE)]
}

pub(super) fn look(scale: f32, t: &Tokens) -> Look {
    let cell = cell(scale);
    Look { colors: Colors::of(t), style: face().lh(cell[1]).tracking(cell[0] - advance()), cell, scale }
}

/// The terminal's tab: its screen, and why it ended under it.
pub fn screen(terminal: &Terminal, t: &Tokens, k: &Kit) -> El {
    let look = look(terminal.scale, t);
    terminal.look.set(Some(look));
    let out = col().w_full().h_full();
    match (&terminal.failure, &terminal.shell) {
        (Some(why), None) => out.child(no_shell(why, t)),
        (Some(why), Some(_)) => out.child(cells(terminal, &look, t)).child(ended(why, t, k)),
        (None, _) => out.child(cells(terminal, &look, t)),
    }
}

fn cells(terminal: &Terminal, look: &Look, t: &Tokens) -> El {
    let tab = terminal.tab.clone();
    let area = el()
        .key(terminal.screen.as_str())
        .label("Terminal")
        .focusable(true)
        .no_focus_ring()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .clip_soft(0.0)
        .cursor(if terminal.link.is_some() { Cursor::Pointer } else { Cursor::Text })
        .on_layout_tx(|s: &mut State, [_, _, w, h], tx| {
            s.enter_window(tx);
            let (bus, scale) = (s.conn.bus.clone(), tx.scale());
            on(s, |terminal| terminal.laid_out([w, h], scale, &bus));
        })
        .on_focus_change(move |s: &mut State, focused, _| {
            // By its tab, since another one is already in front when this loses the keyboard to it.
            if let Some(terminal) = s.browser.terminal(&tab) {
                terminal.focus_changed(focused);
            }
        })
        .on_key(|s: &mut State, ev: &KeyEvent, tx: &mut Tx| s.browser.front_terminal().is_some_and(|terminal| !crate::shortcuts::for_the_app(ev, tx) && terminal.key(ev, tx)))
        .on_drag(dragged)
        .on_secondary_press_local(menu)
        .on_pointer_move_local(|s: &mut State, at: PointerEvent, tx| {
            let mods = tx.mods();
            if !s.browser.front_terminal().is_some_and(|terminal| terminal.hover(at.x, at.y, mods)) {
                tx.live_only();
            }
        })
        .on_wheel(|s: &mut State, wheel: WheelEvent, _| {
            on(s, |terminal| terminal.turn_wheel(wheel.x, wheel.y, wheel.dy, wheel.mods));
            true
        });
    let Some(shell) = &terminal.shell else { return area };
    let term = shell.term.lock();
    let rows = terminal.rows.borrow_mut().of(&term, *look);
    let [w, h] = look.cell;
    let back = term.grid().display_offset();
    let on_screen = |point: Point| point_to_viewport(back, point).filter(|p| p.line < term.screen_lines());
    let grid = rune::grid(term.columns() as u16, w, h, rows).key("terminal-grid").absolute(PAD, PAD);
    let content = term.renderable_content();
    let ended = terminal.failure.is_some();
    let cursor = on_screen(content.cursor.point).filter(|_| !ended).map(|at| [PAD + at.column.0 as f32 * w, PAD + at.line as f32 * h]);
    area.child(grid)
        .children(terminal.link.as_ref().map(|link| underline(link, back, term.columns(), look)))
        .children(cursor.filter(|_| terminal.composing.is_none()).and_then(|at| caret(&content.cursor, at, terminal.focused && !terminal.away, look)))
        .children(cursor.filter(|_| terminal.focused).map(|at| composing(terminal, at, look)))
        .children(thumb(back, term.history_size(), term.screen_lines(), terminal.area, t))
}

fn on(s: &mut State, act: impl FnOnce(&mut Terminal)) {
    if let Some(terminal) = s.browser.front_terminal() {
        act(terminal);
    }
}

fn dragged(s: &mut State, drag: &mut Drag, tx: &mut Tx) {
    let mods = tx.mods();
    let Some(terminal) = s.browser.front_terminal() else { return };
    match drag.phase {
        Phase::Down => {
            tx.focus(&terminal.screen, false);
            if let Some(link) = terminal.link_at(drag.x, drag.y).filter(|_| mods.cmd) {
                crate::browser::open_link(s, tx, &link.url);
            } else {
                terminal.press(drag.x, drag.y, drag.clicks, mods);
            }
        }
        Phase::Move => terminal.drag_to(drag.x, drag.y, mods),
        Phase::Up => terminal.release(drag.x, drag.y, mods),
    }
}

fn menu(s: &mut State, at: PointerEvent, tx: &mut Tx) {
    let Some(terminal) = s.browser.front_terminal() else { return };
    let link = terminal.link_at(at.x, at.y).map(|l| l.url);
    let mut menu = PopupMenu::new();
    if link.is_some() {
        menu = menu.item(PopupItem::new("open-link", "Open Link")).item(PopupItem::new("copy-link", "Copy Link")).separator();
    }
    menu = menu
        .item(PopupItem::new("copy", "Copy").enabled(terminal.selected().is_some()))
        .item(PopupItem::new("paste", "Paste"))
        .item(PopupItem::new("select-all", "Select All"))
        .separator()
        .item(PopupItem::new("clear", "Clear"));
    tx.popup_menu(menu, at.window(), move |s: &mut State, picked, tx| {
        s.enter_window(tx);
        match (picked, &link) {
            (Some("open-link"), Some(url)) => return crate::browser::open_link(s, tx, url),
            (Some("copy-link"), Some(url)) => tx.copy(url.clone()),
            (Some("copy"), _) => on(s, |terminal| terminal.copy(tx)),
            (Some("paste"), _) => paste(tx),
            (Some("select-all"), _) => on(s, Terminal::select_all),
            (Some("clear"), _) => on(s, Terminal::clear),
            _ => {}
        }
        on(s, |terminal| tx.focus(&terminal.screen, false));
    });
}

fn caret(cursor: &RenderableCursor, [x, y]: [f32; 2], focused: bool, look: &Look) -> Option<El> {
    let [w, h] = look.cell;
    let ink = look.colors.cursor;
    let shape = match cursor.shape {
        CursorShape::Hidden => return None,
        _ if !focused => outline(w, h, ink.alpha(0.55)),
        CursorShape::HollowBlock => outline(w, h, ink),
        CursorShape::Block => Shape::new().rect([0.0, 0.0, w, h], ink.alpha(0.5)),
        CursorShape::Beam => Shape::new().rect([0.0, 0.0, 2.0, h], ink),
        CursorShape::Underline => Shape::new().rect([0.0, h - 2.0, w, 2.0], ink),
    };
    Some(el().key("terminal-cursor").a11y_hidden().inert().absolute(x, y).size(w, h).instant_changes().shape(shape))
}

fn outline(w: f32, h: f32, ink: rune::Color) -> Shape {
    Shape::new().stroke_with(vec![[0.5, 0.5], [w - 0.5, 0.5], [w - 0.5, h - 0.5], [0.5, h - 0.5]], true, 1.0, LineCap::Butt, ink)
}

/// Where an input method opens, with the words it has so far over the cells from the cursor on.
fn composing(terminal: &Terminal, [x, y]: [f32; 2], look: &Look) -> El {
    let [w, h] = look.cell;
    let place = el().key("terminal-ime").absolute(x, y).size(w, h).a11y_hidden().inert().ime_cursor().ime_purpose(ImePurpose::Terminal);
    let Some((words, at)) = &terminal.composing else { return place };
    let before = at.and_then(|n| words.get(..n)).unwrap_or(words);
    let marks = Shape::new()
        .rect([0.0, h - 1.5, rune::text::advance(words, look.style), 1.5], look.colors.ink)
        .rect([rune::text::advance(before, look.style), 0.0, 1.5, h], look.colors.cursor);
    place.child(text(words.clone()).font(look.style).color(look.colors.ink).absolute(0.0, 0.0).fill(look.colors.page).shape(marks))
}

fn underline(link: &Link, back: usize, cols: usize, look: &Look) -> El {
    let [w, h] = look.cell;
    let (start, end) = (*link.cells.start(), *link.cells.end());
    let shape = (start.line.0..=end.line.0).fold(Shape::new(), |shape, line| {
        let from = if line == start.line.0 { start.column } else { Column(0) };
        let to = if line == end.line.0 { end.column.0 + 1 } else { cols };
        let y = (line + back as i32) as f32 * h + h - 1.5;
        shape.rect([from.0 as f32 * w, y, (to - from.0) as f32 * w, 1.0], look.colors.ink)
    });
    el().key("terminal-link").a11y_hidden().inert().absolute(PAD, PAD).size(cols as f32 * w, 1.0).shape(shape)
}

/// Where the screen is in what scrolled off, while it is not at the end.
fn thumb(back: usize, history: usize, lines: usize, area: Option<[f32; 2]>, t: &Tokens) -> Option<El> {
    let [_, height] = area.filter(|_| back > 0)?;
    let all = (history + lines) as f32;
    let tall = (height * lines as f32 / all).max(LEAST_THUMB);
    let top = (height - tall) * (history - back) as f32 / history as f32;
    Some(el().key("terminal-thumb").a11y_hidden().inert().size(THUMB, tall).radius(THUMB / 2.0).fill(t.faint.alpha(0.6)).pin(None, Some(top), Some(3.0), None))
}

fn no_shell(why: &str, t: &Tokens) -> El {
    col()
        .key("terminal-failure")
        .grow(1.0)
        .w_full()
        .center()
        .gap(8.0)
        .px(32.0)
        .child(rune::icon(&icons::TERMINAL, 26.0).color(t.faint))
        .child(label("No terminal here".to_owned(), 15.0, 600.0, t.text))
        .child(label(why.to_owned(), 13.0, 400.0, t.dim).wrap().align(rune::Align::Center).max_w(340.0))
}

fn ended(why: &str, t: &Tokens, k: &Kit) -> El {
    let again = icons::button(&icons::RETRY, "Start the shell again")
        .on_press(|s: &mut State| {
            let bus = s.conn.bus.clone();
            on(s, |terminal| terminal.start_again(&bus));
        })
        .build(k)
        .key("terminal-again");
    row()
        .key("terminal-ended")
        .w_full()
        .px(PAD)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .child(el().w_full().h(1.0).fill(t.line).absolute(0.0, 0.0))
        .child(label(why.to_owned(), 13.0, 450.0, t.dim).wrap().grow(1.0).shrink())
        .child(again)
}
