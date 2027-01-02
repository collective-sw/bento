//! The browser panel, which takes the side pane's place: a thin browser, with
//! terminals in tabs beside its pages. Links in the app open here, and an
//! agent given Bento's browser works a tab of its own in it. Each window has
//! its own tabs.

mod agent;
#[cfg(any(test, target_os = "macos"))]
mod cookies;
mod fixtures;
pub mod import;
mod view;
mod web_view;

use std::time::{Duration, Instant};

use rune::{El, NativeView, PopupEntry, PopupItem, PopupMenu, TextEdit, Tx};
use rune_kit::Kit;
use rune_kit::shell::PaneState;

use crate::state::State;
use crate::terminal::{Beside, Seen, Terminal};
use crate::theme::Tokens;
pub use agent::start;
use bento_client::BrowserRequest;
pub use fixtures::SCENES;
use web_view::{Shown, WebView};

/// How often the panel looks at its pages, which change on their own.
const LOOK_LOADING: f64 = 0.1;
const LOOK_IDLE: f64 = 0.5;
/// A conversation's tab nobody worked for this long goes when an agent next needs one. Its sign ins stay.
const IDLE_TAB: Duration = Duration::from_secs(60 * 60);

/// One window's tabs. The pane is open or shut; its tabs live on either way.
pub struct Browser {
    pub pane: PaneState,
    tabs: Vec<Tab>,
    active: usize,
    address: TextEdit,
    next_tab: u64,
    /// The new tab button's menu is open.
    choosing: bool,
    /// Files the pages pointed at, which the person has not been told of.
    files: Vec<String>,
}

struct Tab {
    id: String,
    /// An agent worked it, or its terminal rang, and the person has not looked since.
    unseen: bool,
    kind: Kind,
}

enum Kind {
    Page(Page),
    Terminal(Box<Terminal>),
}

struct Page {
    /// The conversation whose agent works this page.
    session: Option<String>,
    /// The tab whose page opened this one.
    opener: Option<String>,
    worked: Instant,
    /// What the agent is told next about this tab.
    note: Option<String>,
    web: WebView,
    slot: NativeView,
    shown: Shown,
}

impl Tab {
    fn page(&self) -> Option<&Page> {
        match &self.kind {
            Kind::Page(page) => Some(page),
            Kind::Terminal(_) => None,
        }
    }

    fn page_mut(&mut self) -> Option<&mut Page> {
        match &mut self.kind {
            Kind::Page(page) => Some(page),
            Kind::Terminal(_) => None,
        }
    }

    fn terminal(&self) -> Option<&Terminal> {
        match &self.kind {
            Kind::Terminal(terminal) => Some(terminal),
            Kind::Page(_) => None,
        }
    }

    fn terminal_mut(&mut self) -> Option<&mut Terminal> {
        match &mut self.kind {
            Kind::Terminal(terminal) => Some(terminal),
            Kind::Page(_) => None,
        }
    }

    /// Whose agent works it.
    fn session(&self) -> Option<&str> {
        self.page()?.session.as_deref()
    }
}

impl Default for Browser {
    fn default() -> Browser {
        let mut pane = PaneState::new(620.0).range(360.0, 1200.0);
        pane.set_open(false);
        Browser { pane, tabs: Vec::new(), active: 0, address: TextEdit::new(""), next_tab: 0, choosing: false, files: Vec::new() }
    }
}

/// What the app holds once for every window.
pub struct Host {
    /// Whether this computer can draw web pages in the app.
    pub supported: bool,
    /// The person wants links in their default browser, not here.
    pub links_outside: bool,
    requests: Option<bento_client::StreamHandle>,
    pub import: import::Import,
    /// The last file a page pointed at, for its notice.
    file: Option<String>,
}

impl Default for Host {
    fn default() -> Host {
        Host { supported: cfg!(target_os = "macos"), links_outside: false, requests: None, import: Default::default(), file: None }
    }
}

pub enum Msg {
    Asked(BrowserRequest),
    Import(import::Msg),
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Asked(request) => agent::asked(s, request),
        Msg::Import(m) => import::apply(s, m),
    }
}

impl Browser {
    pub fn is_open(&self) -> bool {
        self.pane.is_open()
    }

    fn tab(&self) -> Option<&Tab> {
        self.tabs.get(self.active)
    }

    /// The page in front, when it is not a terminal.
    fn page(&self) -> Option<&Page> {
        self.tab()?.page()
    }

    /// The terminal in front.
    pub fn front_terminal(&mut self) -> Option<&mut Terminal> {
        self.tabs.get_mut(self.active)?.terminal_mut()
    }

    pub fn terminal(&mut self, id: &str) -> Option<&mut Terminal> {
        self.tabs.iter_mut().find(|t| t.id == id)?.terminal_mut()
    }

    /// Opens or closes the new tab menu. Closed, it hands the keyboard back to the terminal in front.
    fn choose(&mut self, open: bool) {
        self.choosing = open;
        if !open && let Some(terminal) = self.front_terminal() {
            terminal.take_keyboard();
        }
    }

    fn new_id(&mut self) -> String {
        self.next_tab += 1;
        format!("tab-{}", self.next_tab)
    }

    /// Adds a page's tab, without showing it.
    fn add(&mut self, web: WebView, session: Option<String>) -> usize {
        let id = self.new_id();
        let page = Page { session, opener: None, worked: Instant::now(), note: None, web, slot: NativeView::new(), shown: Shown::default() };
        self.tabs.push(Tab { id, unseen: false, kind: Kind::Page(page) });
        self.tabs.len() - 1
    }

    fn add_terminal(&mut self, id: String, terminal: Terminal) -> usize {
        self.tabs.push(Tab { id, unseen: false, kind: Kind::Terminal(Box::new(terminal)) });
        self.tabs.len() - 1
    }

    fn show(&mut self, index: usize) {
        self.active = index;
        let Some(tab) = self.tabs.get_mut(index) else { return };
        tab.unseen = false;
        match &mut tab.kind {
            Kind::Page(page) => {
                page.shown = page.web.shown();
                self.address = TextEdit::new(&page.shown.url);
                // An agent's tab opens blank for a moment, while the person may be typing in the composer.
                self.address.focused = page.session.is_none() && page.shown.url.is_empty();
            }
            Kind::Terminal(terminal) => {
                self.address.focused = false;
                terminal.take_keyboard();
            }
        }
    }

    fn set_open(&mut self, open: bool) {
        self.pane.set_open(open);
        if open {
            if self.tabs.is_empty() {
                self.add(WebView::new(), None);
            }
            self.show(self.active.min(self.tabs.len() - 1));
        }
    }

    fn new_tab(&mut self) {
        let index = self.add(WebView::new(), None);
        self.show(index);
    }

    fn show_tab(&mut self, id: &str) {
        if let Some(index) = self.position(id) {
            self.show(index);
        }
    }

    fn close_tab(&mut self, id: &str) {
        let Some(index) = self.position(id) else { return };
        let closed = self.tabs.remove(index);
        if self.tabs.is_empty() {
            self.active = 0;
            self.pane.set_open(false);
        } else if index < self.active {
            self.active -= 1;
        } else if index == self.active {
            let opener = closed.page().and_then(|p| self.position(p.opener.as_deref()?));
            self.show(opener.unwrap_or(index.min(self.tabs.len() - 1)));
        }
    }

    /// Closes the tab of a shell that ended by itself. What is shown next takes the keyboard only
    /// if the shell had it, since the person may be typing in the composer.
    fn shell_ended(&mut self, id: &str) {
        let in_front = self.tab().is_some_and(|t| t.id == id);
        let had_keyboard = self.terminal(id).is_some_and(|t| t.has_keyboard());
        self.close_tab(id);
        if in_front && !had_keyboard {
            self.address.focused = false;
            if let Some(terminal) = self.front_terminal() {
                terminal.leave_keyboard();
            }
        }
    }

    /// Tells the terminals that their window came to the front or left it.
    pub fn window_changed(&mut self, in_front: bool) {
        for terminal in self.tabs.iter_mut().filter_map(Tab::terminal_mut) {
            terminal.window_changed(in_front);
        }
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.tabs.iter().position(|t| t.id == id)
    }

    fn on_screen(&self, index: usize) -> bool {
        self.is_open() && self.active == index
    }

    /// Takes in what the pages did on their own: windows they opened or closed, and files they pointed at.
    fn catch_up(&mut self) -> bool {
        let (mut opened, mut closed, mut files) = (Vec::new(), Vec::new(), Vec::new());
        for (n, tab) in self.tabs.iter().enumerate() {
            let Some(page) = tab.page() else { continue };
            opened.extend(page.web.take_opened().into_iter().map(|web| (web, page.session.clone(), tab.id.clone(), n == self.active)));
            if page.web.take_closed() {
                closed.push(tab.id.clone());
            }
            files.extend(page.web.take_file().map(|url| (tab.id.clone(), url)));
        }
        let changed = !(opened.is_empty() && closed.is_empty() && files.is_empty());
        for (web, session, opener, in_front) in opened {
            let agents = session.is_some();
            let index = self.add(web, session);
            if let Some(page) = self.tabs[index].page_mut() {
                page.opener = Some(opener);
            }
            // A tab the person is not looking at does not take their place.
            if in_front && self.is_open() {
                self.show(index);
            } else {
                self.tabs[index].unseen = agents;
            }
        }
        for (id, url) in files {
            self.point_at_file(&id, url);
        }
        for id in closed {
            self.close_tab(&id);
        }
        changed
    }

    fn point_at_file(&mut self, id: &str, url: String) {
        let Some(index) = self.position(id) else { return };
        let Some(page) = self.tabs[index].page() else { return };
        let at = page.web.shown().url;
        // A window opened only for the file has nothing to show.
        let told = match page.opener.as_deref().and_then(|o| self.position(o)) {
            Some(opener) if at.is_empty() || at == url => {
                let opener = self.tabs[opener].id.clone();
                self.close_tab(id);
                self.position(&opener)
            }
            _ => Some(index),
        };
        if let Some(page) = told.and_then(|n| self.tabs.get_mut(n)?.page_mut())
            && page.session.is_some()
        {
            page.note = Some(format!("That is a file to download, which this browser does not do: {url}"));
        }
        if !self.files.contains(&url) {
            self.files.push(url);
        }
    }

    /// Lets go of conversations' tabs that no agent has worked for a while.
    fn drop_idle(&mut self) {
        let front = self.tab().map(|t| t.id.clone());
        let idle = |t: &Tab| t.page().is_some_and(|p| p.session.is_some() && p.worked.elapsed() >= IDLE_TAB);
        self.tabs.retain(|t| !idle(t) || Some(&t.id) == front.as_ref());
        self.active = front.and_then(|id| self.position(&id)).unwrap_or(0);
    }

    /// Opens an address in a tab of the person's: the blank one in front, or a new one.
    fn open(&mut self, url: &str) {
        if !self.page().is_some_and(|p| p.session.is_none() && p.web.shown().url.is_empty()) {
            let index = self.add(WebView::new(), None);
            self.active = index;
        }
        if let Some(page) = self.page() {
            page.web.load(url);
        }
        self.set_open(true);
    }

    fn agent_waiting_to_be_seen(&self) -> bool {
        !self.is_open() && self.tabs.iter().any(|t| t.unseen && t.page().is_some())
    }

    /// Brings the tab in front that `is` picks: the one there already, else the newest. False when there is none.
    fn bring(&mut self, is: impl Fn(&Tab) -> bool) -> bool {
        let found = if self.tab().is_some_and(&is) { Some(self.active) } else { self.tabs.iter().rposition(is) };
        self.active = found.unwrap_or(self.active);
        found.is_some()
    }
}

/// Whether the panel is what the side pane's place shows, with a tab in front that `is` picks.
fn in_front(s: &State, is: impl Fn(&Tab) -> bool) -> bool {
    s.browser.is_open() && !s.reader.is_open() && s.browser.tab().is_some_and(is)
}

/// The globe: shows a page, or closes the panel when one is in front.
pub fn toggle(s: &mut State) {
    if in_front(s, |t| t.page().is_some()) {
        return s.browser.set_open(false);
    }
    s.reader.close();
    if !s.browser.bring(|t| t.page().is_some()) {
        s.browser.new_tab();
    }
    s.browser.set_open(true);
    import::offer(s);
}

/// The terminal button: shows the terminal of the conversation on screen, opening one when it
/// has none, or closes the panel when a terminal is in front. Its programs run on.
pub fn toggle_terminal(s: &mut State) {
    if in_front(s, |t| t.terminal().is_some()) {
        return s.browser.set_open(false);
    }
    let beside = Beside::now(s);
    if !s.browser.bring(|t| t.terminal().is_some_and(|t| t.beside == beside)) {
        return new_terminal(s);
    }
    s.reader.close();
    s.browser.set_open(true);
}

/// Opens a terminal tab beside what is on screen.
pub fn new_terminal(s: &mut State) {
    let id = s.browser.new_id();
    let terminal = Terminal::beside(s, &id);
    s.reader.close();
    s.browser.active = s.browser.add_terminal(id, terminal);
    s.browser.set_open(true);
}

/// Shows the side pane the browser covers. True when it was covered.
pub fn uncover(s: &mut State) -> bool {
    let covered = s.covered();
    s.browser.pane.set_open(false);
    s.reader.close();
    covered
}

fn links_outside_file() -> std::path::PathBuf {
    crate::data::data_dir().join("mac-app").join("links-outside")
}

pub fn load(s: &mut State) {
    s.browsing.links_outside = links_outside_file().exists();
}

pub fn choose_links(s: &mut State, outside: bool) {
    s.browsing.links_outside = outside;
    crate::pages::settings::keep(s, links_outside_file(), outside.then_some("on"));
}

/// Opens a link inside Bento, or in the person's default browser when they chose that or Bento cannot draw pages.
pub fn open_link(s: &mut State, tx: &mut Tx, url: &str) {
    let url = if url.starts_with("www.") { format!("https://{url}") } else { url.to_owned() };
    if s.browsing.supported && !s.browsing.links_outside && is_web(&url) {
        s.reader.close();
        s.browser.open(&url);
        import::offer(s);
    } else {
        open_outside(s, tx, &url);
    }
}

/// For pages that need the person's own browser: sign ins and extensions.
pub fn open_outside(s: &mut State, tx: &mut Tx, url: &str) {
    if let Err(e) = tx.open_url(url) {
        s.toast(e.to_string());
    }
}

/// On a link's menu, in the app and in its pages.
const OPEN_OUTSIDE: &str = "Open Link in Default Browser";

/// Adds the default browser to the menu of every link inside `e`, where links would open in Bento.
pub fn link_menu(e: El) -> El {
    e.selection_menu(
        |s: &State, on, menu| {
            let here = s.browsing.supported && !s.browsing.links_outside;
            if here && on.link_url().is_some_and(is_web) { with_open_outside(menu) } else { menu }
        },
        |s: &mut State, picked, on, tx| {
            if let (OPEN_OUTSIDE, Some(url)) = (picked, on.link_url()) {
                open_outside(s, tx, url);
            }
        },
    )
}

/// Right after Open Link, which stays first.
fn with_open_outside(menu: PopupMenu) -> PopupMenu {
    menu.entries().iter().cloned().fold(PopupMenu::new(), |out, entry| match entry {
        PopupEntry::Item(item) if item.id() == "open-link" => out.item(item).item(PopupItem::new(OPEN_OUTSIDE, OPEN_OUTSIDE)),
        PopupEntry::Item(item) => out.item(item),
        PopupEntry::Submenu { title, menu, enabled } => out.submenu_enabled(title, menu, enabled),
        _ => out.separator(),
    })
}

pub fn is_web(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

/// What the address field's text opens: an address as typed or completed, or a search.
fn address(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    if is_web(text) {
        return Some(text.to_owned());
    }
    let host = text.split(['/', '?', '#']).next().unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let local = name == "localhost" || name.starts_with("127.") || host.starts_with("[::1]");
    let dotted = name.contains('.') && !name.starts_with('.') && !name.ends_with('.');
    if !text.contains(char::is_whitespace) && (local || dotted) {
        let url = format!("{}://{text}", if local { "http" } else { "https" });
        if is_web(&url) {
            return Some(url);
        }
    }
    url::Url::parse_with_params("https://www.google.com/search", [("q", text)]).ok().map(String::from)
}

fn go(s: &mut State) {
    let Some(url) = address(&s.browser.address.text) else { return };
    if let Some(page) = s.browser.page() {
        page.web.load(&url);
        s.browser.address = TextEdit::new(&url);
    }
}

/// Brings what each page now is into the tabs, and opens the windows pages asked for as tabs.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    let mut changed = s.browser.catch_up();
    for url in std::mem::take(&mut s.browser.files) {
        say_file(s, &url);
    }
    changed |= poll_terminals(s, tx);
    let b = &mut s.browser;
    let open = b.is_open();
    let mut wait = None;
    for (n, tab) in b.tabs.iter_mut().enumerate() {
        let Kind::Page(page) = &mut tab.kind else { continue };
        let shown = page.web.shown();
        if n == b.active && open {
            page.web.attach(&page.slot);
            // A tab a page opened is blank at first, with the field focused and nothing typed in it yet.
            if shown.url != page.shown.url && (!b.address.focused || (page.shown.url.is_empty() && b.address.text.is_empty())) {
                b.address = TextEdit::new(&shown.url);
            }
        }
        changed |= shown != page.shown;
        page.shown = shown;
        let look = if page.shown.loading { LOOK_LOADING } else { LOOK_IDLE };
        wait = Some(wait.map_or(look, |w: f64| w.min(look)));
    }
    if open && let Some(wait) = wait {
        tx.wake_after(Duration::from_secs_f64(wait));
    }
    changed
}

/// Takes in what the terminals' programs did, and closes the tabs of shells the person left.
fn poll_terminals(s: &mut State, tx: &mut Tx) -> bool {
    let bus = s.conn.bus.clone();
    let here = s.window() == crate::state::window_id(tx.window_key());
    let b = &mut s.browser;
    let (open, mut changed, mut over) = (b.is_open(), false, Vec::new());
    for (n, tab) in b.tabs.iter_mut().enumerate() {
        let Kind::Terminal(terminal) = &mut tab.kind else { continue };
        let on_screen = open && n == b.active;
        if on_screen && here {
            terminal.on_screen(tx, &bus);
        }
        match terminal.poll(tx) {
            Seen::Same => continue,
            Seen::Changed => {}
            Seen::Rang => tab.unseen |= !on_screen,
            Seen::Over => over.push(tab.id.clone()),
        }
        changed = true;
    }
    for id in over {
        b.shell_ended(&id);
    }
    changed
}

fn say_file(s: &mut State, url: &str) {
    if !is_web(url) {
        return s.toast("Bento's browser cannot download files.");
    }
    s.browsing.file = Some(url.to_owned());
    s.toast_with("Bento's browser cannot download files.", "Download in your browser", |s, tx| {
        if let Some(url) = s.browsing.file.take() {
            open_outside(s, tx, &url);
        }
    });
}

/// The toolbar's buttons for the panel, each of which shows its kind of tab and dismisses it.
pub fn buttons(s: &State, t: &Tokens, k: &Kit) -> Vec<El> {
    let globe = s.browsing.supported.then(|| view::globe(s, t, k));
    std::iter::once(view::terminal(s, t, k)).chain(globe).collect()
}

pub fn panel(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    view::panel(s, t, k, layer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Screen;

    impl Browser {
        pub(in crate::browser) fn at(&self, n: usize) -> &Page {
            self.tabs[n].page().expect("a page")
        }

        fn at_mut(&mut self, n: usize) -> &mut Page {
            self.tabs[n].page_mut().expect("a page")
        }
    }

    #[test]
    fn the_address_field_opens_addresses_and_searches_words() {
        let at = |t: &str| address(t).unwrap_or_default();
        assert_eq!(at("https://a.test/x"), "https://a.test/x");
        assert_eq!(at("usebento.ai/docs"), "https://usebento.ai/docs");
        assert_eq!(at("localhost:3000"), "http://localhost:3000");
        assert_eq!(at("127.0.0.1:8080/a"), "http://127.0.0.1:8080/a");
        assert_eq!(at("rate limits & retries"), "https://www.google.com/search?q=rate+limits+%26+retries");
        assert!(at("file:///etc/passwd").starts_with("https://www.google.com/"), "never a file");
        assert!(at("javascript:alert(1)").starts_with("https://www.google.com/"));
        assert_eq!(address("  "), None);
    }

    #[test]
    fn a_link_takes_the_blank_tab_and_the_last_tab_closed_shuts_the_panel() {
        let mut b = Browser::default();
        b.set_open(true);
        b.open("https://a.test/");
        assert_eq!(b.tabs.len(), 1);
        b.open("https://b.test/");
        assert_eq!((b.tabs.len(), b.active, b.address.text.as_str()), (2, 1, "https://b.test/"));
        let first = b.tabs[0].id.clone();
        b.close_tab(&first);
        assert_eq!((b.active, b.address.text.as_str()), (0, "https://b.test/"));
        let last = b.tabs[0].id.clone();
        b.close_tab(&last);
        assert!(!b.is_open() && b.tabs.is_empty());
    }

    #[test]
    fn each_button_shows_its_kind_of_tab_and_closes_the_panel_from_it() {
        let mut s = State::new();
        s.browsing.supported = true;
        toggle(&mut s);
        toggle_terminal(&mut s);
        let kinds = |s: &State| s.browser.tabs.iter().map(|t| t.terminal().is_some()).collect::<Vec<_>>();
        assert_eq!((kinds(&s), s.browser.active, s.browser.is_open()), (vec![false, true], 1, true));
        toggle(&mut s);
        assert_eq!((s.browser.active, s.browser.is_open()), (0, true), "the globe goes back to the page");
        toggle(&mut s);
        assert!(!s.browser.is_open());
        toggle_terminal(&mut s);
        assert_eq!((kinds(&s).len(), s.browser.active, s.browser.is_open()), (2, 1, true), "the same terminal");
        toggle_terminal(&mut s);
        assert!(!s.browser.is_open());
    }

    #[test]
    fn a_shell_that_ends_by_itself_hands_the_keyboard_on_only_if_it_had_it() {
        for typing_in_it in [true, false] {
            let mut s = State::new();
            new_terminal(&mut s);
            new_terminal(&mut s);
            let b = &mut s.browser;
            let [first, second] = [0, 1].map(|n: usize| b.tabs[n].id.clone());
            b.terminal(&first).unwrap().leave_keyboard();
            if !typing_in_it {
                b.terminal(&second).unwrap().leave_keyboard();
            }
            b.shell_ended(&second);
            assert_eq!((b.tabs.len(), b.active), (1, 0));
            assert_eq!(b.terminal(&first).unwrap().has_keyboard(), typing_in_it);
        }
    }

    #[test]
    fn a_terminal_left_for_another_knows_it_lost_the_keyboard() {
        let mut state = State::new();
        new_terminal(&mut state);
        new_terminal(&mut state);
        let view = |s: &State, _: &mut rune::Cx<State>| {
            let t = crate::theme::tokens("", true, &[]);
            crate::terminal::screen(s.browser.tab().and_then(Tab::terminal).expect("a terminal"), &t, &crate::theme::kit(&t))
        };
        let mut rt = rune::Runtime::new(state, view, (600.0, 400.0), rune::Env::new(true, 1.0));
        for (n, front) in [1, 0, 1].into_iter().enumerate() {
            rt.state.browser.show(front);
            rt.state.browser.tabs.iter_mut().filter_map(Tab::terminal_mut).for_each(Terminal::leave_keyboard);
            rt.frame(n as f64);
            rt.pointer_down(300.0, 200.0);
            rt.pointer_up(300.0, 200.0);
            rt.frame(n as f64 + 0.5);
            let had = rt.state.browser.tabs.iter().map(|t| t.terminal().unwrap().has_keyboard()).collect::<Vec<_>>();
            assert_eq!(had, [front == 0, front == 1]);
        }
    }

    #[test]
    fn another_conversation_gets_a_terminal_of_its_own() {
        let mut s = State::new();
        s.screen = Screen::Board;
        s.selected = Some("one".into());
        toggle_terminal(&mut s);
        toggle_terminal(&mut s);
        s.selected = Some("two".into());
        toggle_terminal(&mut s);
        assert_eq!((s.browser.tabs.len(), s.browser.active), (2, 1));
        toggle_terminal(&mut s);
        s.selected = Some("one".into());
        toggle_terminal(&mut s);
        assert_eq!((s.browser.tabs.len(), s.browser.active), (2, 0));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_window_a_page_opens_is_a_tab_that_closes_back_to_it() {
        let mut b = Browser::default();
        b.open("https://a.test/");
        b.at(0).web.pretend_opened(WebView::new());
        assert!(b.catch_up());
        assert_eq!((b.tabs.len(), b.active), (2, 1));
        b.new_tab();
        b.show(1);
        b.at(1).web.pretend_closed();
        b.catch_up();
        assert_eq!((b.tabs.len(), b.active), (2, 0), "back to the page that opened it");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn an_agents_window_does_not_take_the_persons_place() {
        let mut b = Browser::default();
        b.open("https://a.test/");
        let agents = b.add(WebView::new(), Some("f".into()));
        b.at(agents).web.pretend_opened(WebView::new());
        b.catch_up();
        assert_eq!((b.tabs.len(), b.active), (3, 0));
        assert!(b.tabs[2].unseen && b.at(2).session.is_some());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_file_leaves_the_page_and_is_told_once() {
        let mut s = State::new();
        s.browser.open("https://a.test/");
        s.browser.at(0).web.pretend_file("https://a.test/x.zip");
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.browser.at(0).web.shown().url, "https://a.test/");
        assert_eq!(s.browser.at(0).web.shown().failure, None);
        assert_eq!(s.browsing.file.as_deref(), Some("https://a.test/x.zip"));
        assert_eq!(s.toasts.len(), 1);
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.toasts.len(), 1);
    }

    #[test]
    fn what_the_browser_covers_comes_out_when_it_is_pressed() {
        use crate::pages::swarms::{Selection, show};
        let mut s = State::new();
        for _ in 0..2 {
            s.browser.set_open(true);
            show(&mut s, Selection::Planner);
            assert!(!s.browser.is_open());
        }
        let (_, build) = crate::pages::scenes().find(|(name, _)| *name == "project/thread").unwrap();
        build(&mut s);
        let thread = s.chat.drawer.clone().unwrap();
        s.browser.set_open(true);
        crate::pages::project::open_thread(&mut s, &thread);
        assert!(!s.browser.is_open() && s.chat.drawer.as_deref() == Some(&thread), "the open thread is shown, not closed");
        s.browser.set_open(true);
        crate::pages::project::toggle_form(&mut s);
        assert!(!s.browser.is_open() && s.chat.form.is_some());
        s.browser.set_open(true);
        crate::pages::project::toggle_form(&mut s);
        assert!(!s.browser.is_open() && s.chat.form.is_some(), "covered settings are shown, not dropped");
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn a_tab_a_page_opened_shows_its_address_once_it_has_one() {
        let mut s = State::new();
        s.browser.set_open(true);
        s.browser.open("https://a.test/");
        s.browser.at(0).web.pretend_opened(WebView::new());
        poll(&mut s, &mut Tx::default());
        assert_eq!((s.browser.active, s.browser.address.text.as_str()), (1, ""));
        s.browser.at(1).web.load("https://b.test/");
        poll(&mut s, &mut Tx::default());
        assert_eq!((s.browser.address.text.as_str(), s.browser.address.focused), ("https://b.test/", false));

        s.browser.new_tab();
        s.browser.address.text = "half ty".into();
        s.browser.at(2).web.load("https://c.test/");
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.browser.address.text, "half ty", "what the person is typing stays");
    }

    #[test]
    fn an_idle_conversations_tab_goes_and_the_one_in_front_stays() {
        let Some(long_ago) = Instant::now().checked_sub(IDLE_TAB * 2) else { return };
        let mut b = Browser::default();
        for session in [None, Some("a"), Some("b"), Some("c")] {
            let n = b.add(WebView::new(), session.map(str::to_owned));
            b.at_mut(n).worked = if session == Some("c") { Instant::now() } else { long_ago };
        }
        b.active = 2;
        b.drop_idle();
        assert_eq!(b.tabs.iter().map(|t| t.session()).collect::<Vec<_>>(), [None, Some("b"), Some("c")]);
        assert_eq!(b.active, 1);
    }

    #[test]
    fn links_stay_in_the_app_only_where_it_can_draw_them() {
        let mut s = State::new();
        s.browsing.supported = true;
        open_link(&mut s, &mut Tx::default(), "www.a.test");
        assert_eq!(s.browser.address.text, "https://www.a.test");
        s.browser = Browser::default();
        open_link(&mut s, &mut Tx::default(), "mailto:someone@a.test");
        assert!(!s.browser.is_open());
        s.browsing.links_outside = true;
        open_link(&mut s, &mut Tx::default(), "https://a.test");
        assert!(!s.browser.is_open(), "the person chose their default browser");
        s.browsing.links_outside = false;
        s.browsing.supported = false;
        open_link(&mut s, &mut Tx::default(), "https://a.test");
        assert!(!s.browser.is_open());
    }

    #[test]
    fn a_links_menu_offers_the_default_browser_where_links_open_here() {
        let items = |outside: bool| {
            let mut state = State::new();
            state.browsing.supported = true;
            state.browsing.links_outside = outside;
            let view = |_: &State, _: &mut rune::Cx<State>| {
                let link = rune::Link::new(4..18, "https://a.test");
                link_menu(rune::col().child(rune::text("See https://a.test").link(link).on_link(|_: &mut State, _, _| {})))
            };
            let mut rt = rune::Runtime::new(state, view, (300.0, 100.0), rune::Env::new(true, 1.0));
            rt.frame(0.0);
            let (x, y) = rt.find("https://a.test").unwrap();
            rt.secondary_down(x, y);
            rt.secondary_up(x, y);
            rt.frame(0.0);
            let menu = rt.popup_menu().expect("a menu");
            menu.entries().iter().filter_map(|e| if let PopupEntry::Item(i) = e { Some(i.id().to_owned()) } else { None }).collect::<Vec<_>>()
        };
        assert_eq!(items(false), ["open-link", OPEN_OUTSIDE, "copy-link"]);
        assert_eq!(items(true), ["open-link", "copy-link"]);
    }
}
