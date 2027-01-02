//! The terminal's colours: the sixteen programs name, chosen to read on a dark
//! or a light theme, and the theme's own ink, page and cursor.

use alacritty_terminal::term::color::Colors as Set;
use alacritty_terminal::vte::ansi::{Color as Ansi, NamedColor, Rgb};
use rune::Color;

use crate::theme::Tokens;

// GitHub's terminal palettes (Primer, MIT License).
const DARK: [u32; 16] = [
    0x484f58, 0xff7b72, 0x3fb950, 0xd29922, 0x58a6ff, 0xbc8cff, 0x39c5cf, 0xb1bac4, 0x6e7681, 0xffa198, 0x56d364, 0xe3b341, 0x79c0ff, 0xd2a8ff, 0x56d4dd, 0xffffff,
];
const LIGHT: [u32; 16] = [
    0x24292f, 0xcf222e, 0x116329, 0x7d4e00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781, 0x57606a, 0xa40e26, 0x1a7f37, 0x633c01, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f,
];

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Colors {
    pub ink: Color,
    pub page: Color,
    pub cursor: Color,
    pub selected: Color,
    named: &'static [u32; 16],
}

impl Colors {
    pub fn of(t: &Tokens) -> Colors {
        let dark = t.text.luminance() > t.panel.luminance();
        Colors { ink: t.text, page: t.panel, cursor: t.text, selected: t.focus.alpha(0.32), named: if dark { &DARK } else { &LIGHT } }
    }

    /// `color` as a program asked for it, unless the program redefined it (`set`).
    pub fn resolve(&self, color: Ansi, set: &Set) -> Color {
        match color {
            Ansi::Spec(rgb) => opaque(rgb),
            Ansi::Indexed(n) => self.numbered(usize::from(n), set),
            Ansi::Named(name) => self.numbered(name as usize, set),
        }
    }

    pub fn numbered(&self, n: usize, set: &Set) -> Color {
        if let Some(rgb) = set[n] {
            return opaque(rgb);
        }
        const INK: usize = NamedColor::Foreground as usize;
        const PAGE: usize = NamedColor::Background as usize;
        const CURSOR: usize = NamedColor::Cursor as usize;
        const DIM: usize = NamedColor::DimBlack as usize;
        const DIM_LAST: usize = NamedColor::DimWhite as usize;
        match n {
            0..=15 => Color::srgb(self.named[n]),
            16..=231 => {
                let level = |i: usize| if i == 0 { 0 } else { (55 + 40 * i) as u8 };
                let n = n - 16;
                Color::srgb_u8(level(n / 36), level(n / 6 % 6), level(n % 6))
            }
            232..=255 => {
                let grey = (8 + 10 * (n - 232)) as u8;
                Color::srgb_u8(grey, grey, grey)
            }
            PAGE => self.page,
            CURSOR => self.cursor,
            DIM..=DIM_LAST => Color::srgb(self.named[n - DIM]).alpha(0.66),
            INK => self.ink,
            _ => self.ink,
        }
    }
}

fn opaque(rgb: Rgb) -> Color {
    Color::srgb_u8(rgb.r, rgb.g, rgb.b)
}

/// A colour as a program that asked for it reads it.
pub fn answer(color: Color) -> Rgb {
    let hex = u32::from_str_radix(color.hex().trim_start_matches('#').get(..6).unwrap_or("000000"), 16).unwrap_or(0);
    Rgb { r: (hex >> 16) as u8, g: (hex >> 8) as u8, b: hex as u8 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_numbered_colours_are_the_ones_every_terminal_has() {
        let c = Colors::of(&crate::theme::tokens("", true, &[]));
        let at = |n| answer(c.numbered(n, &Set::default()));
        assert_eq!(at(16), Rgb { r: 0, g: 0, b: 0 });
        assert_eq!(at(196), Rgb { r: 255, g: 0, b: 0 });
        assert_eq!(at(231), Rgb { r: 255, g: 255, b: 255 });
        assert_eq!(at(232), Rgb { r: 8, g: 8, b: 8 });
        assert_eq!(c.resolve(Ansi::Named(NamedColor::Background), &Set::default()), c.page);
    }
}
