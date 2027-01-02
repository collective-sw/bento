//! The panel drawn: tabs, and under them a page with its address bar or a terminal.

use rune::{El, Tx, col, el, row};
use rune_kit::shell::{TabItem, TabItemStatus, TabOrientation, TabStrip};
use rune_kit::{ControlSize, IconButtonVariant, Kit, Menu, MenuItem, Placement, TextInput};

use super::{Browser, Kind, Page, Tab, go, open_outside};
use crate::icons;
use crate::metal;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label};

/// What the pane's width leaves the tabs, past its padding and the new tab button.
const BESIDE_TABS: f32 = 60.0;

pub fn globe(s: &State, t: &Tokens, k: &Kit) -> El {
    let on = super::in_front(s, |tab| tab.page().is_some());
    let button = icons::button(&icons::GLOBE, if on { "Close the browser" } else { "Open the browser" })
        .pressed(on)
        .on_press(super::toggle)
        .build(k)
        .key("browser-toggle");
    dotted(button, s.browser.agent_waiting_to_be_seen().then_some("An agent is using it"), t)
}

pub fn terminal(s: &State, t: &Tokens, k: &Kit) -> El {
    let on = super::in_front(s, |tab| tab.terminal().is_some());
    let button = icons::button(&icons::TERMINAL, if on { "Close the terminal" } else { "Open a terminal" })
        .pressed(on)
        .on_press(super::toggle_terminal)
        .build(k)
        .key("terminal-toggle");
    let rang = !s.browser.is_open() && s.browser.tabs.iter().any(|tab| tab.unseen && tab.terminal().is_some());
    dotted(button, rang.then_some("A terminal rang"), t)
}

/// A button with a dot on it while there is something to see behind it.
fn dotted(button: El, why: Option<&'static str>, t: &Tokens) -> El {
    let Some(why) = why else { return button };
    let dot = el().size(7.0, 7.0).radius(3.5).fill(t.running).pin(None, Some(4.0), Some(4.0), None).a11y_hidden();
    el().child(button.description(why)).child(dot)
}

pub fn panel(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let b = &s.browser;
    let line = || el().w_full().h(1.0).fill(t.line);
    let out = col().key("browser").role("region").w_full().h_full().child(tabs(s, k, layer));
    match b.tab().map(|tab| &tab.kind) {
        Some(Kind::Page(_)) | None => {
            let page = b.tab().and_then(|tab| page(tab, s.browsing.links_outside, t));
            out.label("Browser").child(bar(b, k)).child(line()).children(page.map(|p| p.grow(1.0).min_h(0.0).w_full()))
        }
        Some(Kind::Terminal(terminal)) => out.label("Terminal").child(line()).child(crate::terminal::screen(terminal, t, k).grow(1.0).min_h(0.0)),
    }
}

fn tabs(s: &State, k: &Kit, layer: &mut Vec<El>) -> El {
    let b = &s.browser;
    let items = b.tabs.iter().map(|tab| {
        let (icon, busy) = match &tab.kind {
            Kind::Page(page) => (if page.session.is_some() { &icons::POINTER } else { &icons::GLOBE }, page.shown.loading),
            Kind::Terminal(_) => (&icons::TERMINAL, false),
        };
        let status = busy.then_some(TabItemStatus::Busy).or(tab.unseen.then_some(TabItemStatus::Unread));
        TabItem::new(tab.id.as_str(), name(tab)).icon(icon).status(status)
    });
    let strip = TabStrip::new("browser-tabs", TabOrientation::Horizontal)
        .tabs(items)
        .active(b.tab().map(|tab| tab.id.as_str()))
        .viewport_width(Some(b.pane.width() - BESIDE_TABS))
        .close_icon(&icons::CLOSE)
        .trailing_action(new_tab(s, k, layer))
        .on_select(|s: &mut State, id: &str, _: &mut Tx| s.browser.show_tab(id))
        .on_close(|s: &mut State, id: &str, _: &mut Tx| s.browser.close_tab(id))
        .build(k);
    crate::theme::pane_head(row().px(10.0).child(strip))
}

/// The plus, which asks what to open where there is a choice.
fn new_tab(s: &State, k: &Kit, layer: &mut Vec<El>) -> El {
    let button = |name: &str| icons::button(&icons::PLUS, name).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small);
    if !s.browsing.supported {
        return button("New terminal").on_press(super::new_terminal).build(k).key("browser-new-tab");
    }
    let open = s.browser.choosing;
    let trigger = button("New tab").pressed(open).on_press(move |s: &mut State| s.browser.choosing = !open).build(k).key("browser-new-tab");
    let item = |name: &str, icon, act: fn(&mut State)| {
        MenuItem::new(name).key(name).icon(icon).on_select_tx(move |s: &mut State, _: &mut Tx| {
            s.browser.choosing = false;
            act(s);
        })
    };
    Menu::new("browser-new-tab-menu")
        .label("New tab")
        .trigger(trigger)
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .min_width(180.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open)
        .on_close(|s: &mut State| s.browser.choosing = false)
        .item(item("Terminal", &icons::TERMINAL, super::new_terminal))
        .item(item("Browser", &icons::GLOBE, |s| s.browser.new_tab()))
        .build(k, layer)
}

fn name(tab: &Tab) -> String {
    let shown = match &tab.kind {
        Kind::Page(page) => &page.shown,
        Kind::Terminal(terminal) => return terminal.name(),
    };
    if !shown.title.is_empty() {
        return shown.title.clone();
    }
    url::Url::parse(&shown.url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_else(|| "New tab".into())
}

fn bar(b: &Browser, k: &Kit) -> El {
    let shown = b.page().map(|page| page.shown.clone()).unwrap_or_default();
    let button = |glyph, name: &str, on: bool, act: fn(&Page)| {
        let press = move |s: &mut State| {
            if let Some(page) = s.browser.page() {
                act(page);
            }
        };
        icons::button(glyph, name).disabled(!on).on_press(press).build(k).key(format!("browser-{}", name.to_lowercase()))
    };
    let reload = if shown.loading { button(&icons::CLOSE, "Stop", true, |page| page.web.stop()) } else { button(&icons::RETRY, "Reload", !shown.url.is_empty(), |page| page.web.reload()) };
    let address = TextInput::new(&b.address)
        .label("Address")
        .placeholder("Search or type an address")
        .width(None)
        .spellcheck(false)
        .on_edit(|s: &mut State| &mut s.browser.address)
        .on_submit(|s: &mut State, _: &mut Tx| go(s))
        .build(k)
        .key("browser-address");
    let url = shown.url.clone();
    let outside = icons::button(&icons::OPEN, "Open in your own browser")
        .disabled(url.is_empty())
        .on_press(move |s: &mut State, tx: &mut Tx| open_outside(s, tx, &url))
        .build(k)
        .key("browser-outside");
    row()
        .w_full()
        .px(10.0)
        .pb(8.0)
        .gap(2.0)
        .center_y()
        .child(button(&icons::BACK, "Back", shown.can_back, |page| page.web.back()))
        .child(button(&icons::FORWARD, "Forward", shown.can_forward, |page| page.web.forward()))
        .child(reload)
        .child(col().grow(1.0).shrink().min_w(0.0).px(4.0).child(address))
        .child(outside)
}

fn page(tab: &Tab, links_outside: bool, t: &Tokens) -> Option<El> {
    let page = tab.page()?;
    let shown = &page.shown;
    let words = |title: &str, more: &str| {
        col()
            .center()
            .gap(8.0)
            .px(32.0)
            .child(rune::icon(&icons::GLOBE, 26.0).color(t.faint))
            .child(label(title.to_owned(), 15.0, 600.0, t.text))
            .child(label(more.to_owned(), 13.0, 400.0, t.dim).wrap().align(rune::Align::Center).max_w(340.0))
    };
    if let Some(why) = &shown.failure {
        let retry = |s: &mut State, _: &mut Tx| {
            if let Some(page) = s.browser.page() {
                page.web.reload();
            }
        };
        return Some(words("This page did not open", why).key("browser-failure").child(row().pt(6.0).child(key("Try again", metal::KEY, t, Some(retry)))));
    }
    if shown.url.is_empty() && !shown.loading {
        let more = if links_outside { "Agents you let use it work in a tab of their own." } else { "Links you click open here, and agents you let use it work in a tab of their own." };
        return Some(words("Bento's browser", more).key("browser-blank"));
    }
    // Under the canvas, so notices and menus still draw over the page. White is what a page with no color of its own sits on.
    Some(el().key(format!("browser-page-{}", tab.id)).fill(rune::Color::WHITE).native_view_under(&page.slot))
}
