//! The screen as rows for `rune::grid`: the plain cells of a row in one line of
//! text, cells another font draws on their own, and box drawing as shapes. A
//! row that did not change is handed back as it was, which keeps its layout.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;
use std::rc::Rc;

use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::Term;
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::vte::ansi::{Color as Ansi, NamedColor};
use rune::{Color, GridRow, LineCap, Shape, Span, TextStyle};

use super::colors::Colors;
use super::draw;

/// How every row is drawn. Rows are made again when it changes.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Look {
    pub colors: Colors,
    pub style: TextStyle,
    /// A cell's width and height in points, on whole device pixels.
    pub cell: [f32; 2],
    pub scale: f32,
}

#[derive(Default)]
pub struct Rows {
    look: Option<Look>,
    made: HashMap<u64, Rc<GridRow>>,
}

impl Rows {
    /// The rows on screen, top to bottom.
    pub fn of<T: EventListener>(&mut self, term: &Term<T>, look: Look) -> Vec<Rc<GridRow>> {
        if self.look != Some(look) {
            self.made.clear();
            self.look = Some(look);
        }
        let top = -(term.grid().display_offset() as i32);
        let selection = term.selection.as_ref().and_then(|s| s.to_range(term));
        let mut kept = HashMap::new();
        let rows = (0..term.screen_lines() as i32)
            .map(|n| {
                let line = Line(top + n);
                let cells = &term.grid()[line][..];
                let chosen = selection.map_or(0..0, |range| selected(cells.len(), |col| range.contains(Point::new(line, Column(col)))));
                let id = identity(cells, &chosen, term);
                let row = kept.get(&id).cloned().or_else(|| self.made.remove(&id)).unwrap_or_else(|| Rc::new(row(cells, chosen, term, &look)));
                kept.insert(id, row.clone());
                row
            })
            .collect();
        self.made = kept;
        rows
    }
}

/// The selected columns of a row, which are always next to each other.
fn selected(cols: usize, is: impl Fn(usize) -> bool) -> Range<usize> {
    let Some(start) = (0..cols).find(|c| is(*c)) else { return 0..0 };
    start..(start..cols).find(|c| !is(*c)).unwrap_or(cols)
}

fn identity<T: EventListener>(cells: &[Cell], chosen: &Range<usize>, term: &Term<T>) -> u64 {
    let mut id = DefaultHasher::new();
    chosen.hash(&mut id);
    for cell in cells {
        (cell.c, cell.flags, cell.zerowidth()).hash(&mut id);
        for color in [Some(cell.fg), Some(cell.bg), cell.underline_color()].into_iter().flatten() {
            match color {
                Ansi::Named(name) => (0, name as usize, 0, 0).hash(&mut id),
                Ansi::Indexed(n) => (1, usize::from(n), 0, 0).hash(&mut id),
                Ansi::Spec(rgb) => (2, usize::from(rgb.r), rgb.g, rgb.b).hash(&mut id),
            }
            if let Some(rgb) = redefined(color, term) {
                rgb.hash(&mut id);
            }
        }
    }
    id.finish()
}

/// What a program made of a named or numbered colour, which changes rows whose cells did not.
fn redefined<T: EventListener>(color: Ansi, term: &Term<T>) -> Option<[u8; 3]> {
    let n = match color {
        Ansi::Named(name) => name as usize,
        Ansi::Indexed(n) => usize::from(n),
        Ansi::Spec(_) => return None,
    };
    term.colors()[n].map(|rgb| [rgb.r, rgb.g, rgb.b])
}

/// A cell's ink, and its background when it has one of its own.
fn inks<T: EventListener>(cell: &Cell, term: &Term<T>, colors: &Colors) -> (Color, Option<Color>) {
    let (ink, page) = (colors.resolve(cell.fg, term.colors()), colors.resolve(cell.bg, term.colors()));
    let bare = cell.bg == Ansi::Named(NamedColor::Background) && term.colors()[NamedColor::Background as usize].is_none();
    let (ink, page) = if cell.flags.contains(Flags::INVERSE) { (page, Some(ink)) } else { (ink, (!bare).then_some(page)) };
    (if cell.flags.contains(Flags::DIM) { ink.alpha(ink.a * 0.6) } else { ink }, page)
}

/// Characters the mono font draws exactly one cell wide.
fn plain(cell: &Cell) -> bool {
    let c = cell.c;
    !cell.flags.contains(Flags::WIDE_CHAR) && cell.zerowidth().is_none() && (c.is_ascii_graphic() || c == ' ' || ('\u{a0}'..='\u{24f}').contains(&c))
}

fn row<T: EventListener>(cells: &[Cell], chosen: Range<usize>, term: &Term<T>, look: &Look) -> GridRow {
    let [w, h] = look.cell;
    let (mut line, mut spans): (String, Vec<Span>) = Default::default();
    let (mut fills, mut pinned): (Vec<(Range<usize>, Color)>, Vec<_>) = Default::default();
    let mut shape = Shape::new();
    for (col, cell) in cells.iter().enumerate() {
        let (ink, page) = inks(cell, term, &look.colors);
        if let Some(page) = page {
            match fills.last_mut() {
                Some((columns, color)) if columns.end == col && *color == page => columns.end = col + 1,
                _ => fills.push((col..col + 1, page)),
            }
        }
        let hidden = cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER | Flags::HIDDEN);
        let (x, wide) = (col as f32 * w, if cell.flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 });
        if !hidden {
            if cell.flags.contains(Flags::STRIKEOUT) {
                let y = (h * 0.52).round();
                shape = shape.segment([x, y], [x + f32::from(wide) * w, y], 1.0, LineCap::Butt, ink);
            }
            let lines = cell.flags & Flags::ALL_UNDERLINES;
            if !lines.is_empty() && lines != Flags::UNDERLINE {
                let color = cell.underline_color().map_or(ink, |c| look.colors.resolve(c, term.colors()));
                shape = draw::underline(shape, lines, x, f32::from(wide) * w, h, color);
            }
        }
        let drawn = hidden || draw::cell_art(&mut shape, cell.c, x, w, h, look.scale, ink);
        if !drawn && !plain(cell) {
            let text: String = std::iter::once(cell.c).chain(cell.zerowidth().into_iter().flatten().copied()).collect();
            pinned.push((col as u16, wide, text, styled(look.style, cell.flags), ink));
        }
        // The line keeps a space for every cell drawn another way.
        let start = line.len();
        line.push(if drawn || !plain(cell) { ' ' } else { cell.c });
        let span = span(start..line.len(), cell, ink, look, term);
        match spans.last_mut() {
            Some(last) if last.end as usize == start && Span { start: 0, end: 0, ..last.clone() } == (Span { start: 0, end: 0, ..span.clone() }) => last.end = line.len() as u32,
            _ => spans.push(span),
        }
    }
    let wraps = cells.last().is_some_and(|c| c.flags.contains(Flags::WRAPLINE));
    let mut row = GridRow::new(line, spans, look.style).wraps(wraps);
    for (columns, color) in fills {
        row = row.fill(columns.start as u16, columns.end as u16, color);
    }
    if !chosen.is_empty() {
        row = row.fill(chosen.start as u16, chosen.end as u16, look.colors.selected);
    }
    for (col, wide, text, style, ink) in pinned {
        row = row.cell(col, wide, text, style, ink);
    }
    row.shape(shape)
}

fn styled(mut style: TextStyle, flags: Flags) -> TextStyle {
    if flags.contains(Flags::BOLD) {
        style.weight = BOLD;
    }
    style.italic |= flags.contains(Flags::ITALIC);
    style
}

const BOLD: f32 = 700.0;

fn span<T: EventListener>(bytes: Range<usize>, cell: &Cell, ink: Color, look: &Look, term: &Term<T>) -> Span {
    let mut span = Span::new(bytes.start, bytes.end).color(ink);
    span.weight = cell.flags.contains(Flags::BOLD).then_some(BOLD);
    span.italic = cell.flags.contains(Flags::ITALIC);
    span.underline = cell.flags.contains(Flags::UNDERLINE).then(|| cell.underline_color().map_or(ink, |c| look.colors.resolve(c, term.colors())));
    span
}
