//! The web address under the pointer: one a program marked as a link, or one
//! written out on the screen.

use std::ops::RangeInclusive;

use alacritty_terminal::event::EventListener;
use alacritty_terminal::index::Point;
use alacritty_terminal::term::Term;
use alacritty_terminal::term::cell::Flags;

#[derive(Clone, PartialEq, Debug)]
pub struct Link {
    pub url: String,
    pub cells: RangeInclusive<Point>,
}

/// A line wrapped past this many cells is a program's output, not something to read for an address.
const MOST: usize = 4_000;

pub fn at<T: EventListener>(term: &Term<T>, point: Point) -> Option<Link> {
    let grid = term.grid();
    let (from, to) = (term.line_search_left(point), term.line_search_right(point));
    let cells: Vec<Point> = grid.iter_from(from).map(|c| c.point).take(MOST).take_while(|p| *p <= to).collect();
    let cells: Vec<Point> = std::iter::once(from).chain(cells).filter(|p| !grid[*p].flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)).collect();
    let here = cells.iter().position(|p| *p == point)?;
    if let Some(link) = grid[point].hyperlink() {
        let same = |p: &Point| grid[*p].hyperlink().as_ref() == Some(&link);
        let start = cells[..here].iter().rposition(|p| !same(p)).map_or(0, |n| n + 1);
        let end = cells[here..].iter().position(|p| !same(p)).map_or(cells.len(), |n| here + n) - 1;
        return crate::browser::is_web(link.uri()).then(|| Link { url: link.uri().to_owned(), cells: cells[start]..=cells[end] });
    }
    let text: Vec<char> = cells.iter().map(|p| grid[*p].c).collect();
    let found = address(&text, here)?;
    let url: String = text[found.clone()].iter().collect();
    crate::browser::is_web(&url).then(|| Link { url, cells: cells[*found.start()]..=cells[*found.end()] })
}

/// The address in `text` that the character at `here` is part of.
fn address(text: &[char], here: usize) -> Option<RangeInclusive<usize>> {
    let ends = |c: &char| c.is_whitespace() || c.is_control() || "<>\"'`{}|\\^│".contains(*c);
    let word = text[..here].iter().rposition(ends).map_or(0, |n| n + 1)..text[here..].iter().position(ends).map_or(text.len(), |n| here + n);
    let opens = |n: usize| ["https://", "http://"].iter().any(|scheme| text[n..word.end].iter().copied().zip(scheme.chars()).filter(|(a, b)| a == b).count() == scheme.len());
    let start = (word.start..word.end).filter(|n| opens(*n)).take_while(|n| *n <= here).last()?;
    let mut end = word.end;
    while let Some(last) = text[start..end].last() {
        let unopened = |open, close| *last == close && text[start..end].iter().filter(|c| **c == close).count() > text[start..end].iter().filter(|c| **c == open).count();
        if !(".,;:!?".contains(*last) || unopened('(', ')') || unopened('[', ']')) {
            break;
        }
        end -= 1;
    }
    (here < end).then(|| start..=end - 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_ends_where_a_reader_would_end_it() {
        let found = |text: &str, here: usize| {
            let text: Vec<char> = text.chars().collect();
            address(&text, here).map(|r| text[r].iter().collect::<String>())
        };
        let local = "  Local: http://localhost:5173/ ready";
        assert_eq!(found(local, 12).as_deref(), Some("http://localhost:5173/"));
        assert_eq!(found(local, 3), None);
        assert_eq!(found("see (https://a.test/x).", 10).as_deref(), Some("https://a.test/x"));
        assert_eq!(found("https://a.test/wiki/A_(b)", 3).as_deref(), Some("https://a.test/wiki/A_(b)"));
        assert_eq!(found("https://a.test/x.", 16), None, "the full stop is not part of it");
    }
}
