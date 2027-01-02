//! The Server section of Settings: the Bento server on this computer, whether this
//! app is connected to it, and the servers added from other computers.

use std::time::Duration;

use bento_client::Health;
use rune::color::Color;
use rune::{El, Tx, col, row};
use rune_kit::Kit;

use super::local;
use super::{Load, Section, heading, line, note, panel, title_row};
use crate::data;
use crate::heartbeat::Beat;
use crate::icons;
use crate::machines::CHECK_EVERY;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label, mono};

#[derive(Default)]
pub struct Server {
    pub health: Load<Health>,
    checking: bool,
    pub next_check: f64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Standing {
    Checking,
    Connected,
    NotConnected,
}

pub fn apply(s: &mut State, result: Result<Health, String>) {
    s.settings.server.checking = false;
    s.settings.server.health = result.into();
}

pub fn enter(s: &mut State) {
    load(s);
}

pub fn load(s: &mut State) {
    s.settings.server.health = Load::Loading;
    check(s);
}

fn check(s: &mut State) {
    s.settings.server.checking = s.conn.spawn(|c| super::Msg::ServerHealth(c.health().map_err(data::err)));
    if !s.settings.server.checking {
        s.settings.server.health = Load::Failed("Not connected to a Bento server.".into());
    }
}

/// While the page shows, the heartbeat follows a health check, as an added server's does.
pub fn poll(s: &mut State, now: f64, tx: &mut Tx) {
    if s.screen != Screen::Settings || s.settings.section != Section::Server || s.conn.base_url().is_none() {
        return;
    }
    let p = &mut s.settings.server;
    if now >= p.next_check {
        p.next_check = now + CHECK_EVERY;
        if !p.checking {
            check(s);
        }
    }
    tx.wake_after(Duration::from_secs_f64((s.settings.server.next_check - now).max(0.5)));
}

/// Connected means the app has a server address and the server answered its health check.
pub fn standing(s: &State) -> Standing {
    if s.conn.base_url().is_none() || s.phase != crate::state::Phase::Ready {
        return Standing::NotConnected;
    }
    match &s.settings.server.health {
        Load::Loading => Standing::Checking,
        Load::Ready(h) if h.ok => Standing::Connected,
        _ => Standing::NotConnected,
    }
}

fn status_line(text: &str, color: Color, t: &Tokens) -> El {
    row()
        .gap(7.0)
        .center_y()
        .child(rune::el().size(7.0, 7.0).radius(4.0).fill(color))
        .child(label(text.to_owned(), 12.5, 450.0, t.text))
}

fn fact(name: &str, value: El, key: &str, t: &Tokens) -> El {
    row()
        .key(key.to_owned())
        .w_full()
        .gap(12.0)
        .child(label(name.to_owned(), 12.5, 450.0, t.dim).w(150.0))
        .child(value.shrink().grow(1.0))
}

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let p = &s.settings.server;
    let url = s.conn.base_url().map(str::to_owned);
    let standing = standing(s);
    let elsewhere = local::attached().is_some();
    let title = if elsewhere { "Server started elsewhere" } else { "Server on this computer" };
    let (standing_text, standing_color) = match standing {
        Standing::Checking => ("Checking…", t.gated),
        Standing::Connected => ("Connected", t.succeeded),
        Standing::NotConnected => ("Not connected", t.failed),
    };
    let beat = match standing {
        Standing::Checking => Beat::Searching,
        Standing::Connected => Beat::Beating,
        Standing::NotConnected => Beat::Flat,
    };
    let badge = row()
        .key("server-standing")
        .gap(7.0)
        .center_y()
        .child(crate::heartbeat::trace(beat, standing_color, standing_text, t.still).key("server-heartbeat"))
        .child(rune::el().w(4.0))
        .child(rune::el().size(7.0, 7.0).radius(4.0).fill(standing_color))
        .child(label(standing_text, 12.0, 500.0, t.dim));
    let summary = match (elsewhere, standing) {
        (false, Standing::Connected) => "This app runs the Bento server on this computer and is connected to it.".to_owned(),
        (false, Standing::Checking) => "This app runs the Bento server on this computer. Checking the connection.".to_owned(),
        (false, Standing::NotConnected) => "This app is not connected to the Bento server on this computer.".to_owned(),
        (true, Standing::Connected) => format!(
            "This app is connected to the Bento server at {}, which was started outside the app.",
            url.as_deref().unwrap_or("its address")
        ),
        (true, Standing::Checking) => "This app was started against a Bento server elsewhere. Checking the connection.".to_owned(),
        (true, Standing::NotConnected) => "This app is not connected to the Bento server it was started against.".to_owned(),
    };
    let app_standing = match standing {
        Standing::Checking => status_line("Checking the connection", t.gated, t),
        Standing::Connected => status_line("Connected to the Bento server", t.succeeded, t),
        Standing::NotConnected => status_line("Not connected to the Bento server", t.failed, t),
    };
    let refresh = icons::button(&icons::RETRY, "Check again")
        .on_press(|s: &mut State, _: &mut Tx| load(s))
        .build(k)
        .key("server-refresh");
    let head = row()
        .w_full()
        .center_y()
        .gap(12.0)
        .child(heading("Server", "Where Bento and your agents run.", t).shrink().grow(1.0))
        .child(refresh)
        .children(super::machines::add_key(s, t));
    let mut panel = panel("server-local", t)
        .child(title_row(title, Some(badge), t))
        .child(note(summary, t).key("server-summary"))
        .child(line(t))
        .child(fact(
            "Computer",
            label(if elsewhere { "Started outside this app" } else { "This computer" }.to_owned(), 12.5, 450.0, t.text),
            "server-computer",
            t,
        ))
        .child(fact(
            "Address",
            mono(url.unwrap_or_else(|| "Not connected".into()), 12.0, t.text).wrap().selectable(true),
            "server-address",
            t,
        ))
        .child(fact("Native app", app_standing, "server-app-connection", t));
    match &p.health {
        Load::Failed(e) => {
            panel = panel.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("server-error"));
        }
        Load::Ready(h) if !h.ok => {
            panel = panel.child(label("The Bento server says it is not healthy.", 12.5, 450.0, t.failed).wrap().key("server-error"));
        }
        _ => {}
    }
    let mut out = col().w_full().gap(14.0).child(head).child(panel);
    if s.settings.beta {
        out = out.child(super::machines::servers(s, t, k));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Phase;

    #[test]
    fn standing_reflects_the_client_and_the_health_check() {
        let mut s = State::new();
        assert_eq!(standing(&s), Standing::NotConnected);
        s.phase = Phase::Ready;
        s.conn.client = Some(bento_client::Client::new("http://127.0.0.1:4400").unwrap());
        assert_eq!(standing(&s), Standing::Checking);
        s.settings.server.health = Load::Ready(bento_client::Health { ok: true, mode: bento_client::Mode::Local, driver: None, sandbox: None, build: None });
        assert_eq!(standing(&s), Standing::Connected);
        s.settings.server.health = Load::Failed("gone".into());
        assert_eq!(standing(&s), Standing::NotConnected);
    }

    #[test]
    fn adding_a_server_starts_from_the_page_and_only_with_beta_on() {
        let runtime = |beta: bool| {
            let mut s = State::new();
            crate::pages::settings::fixtures::servers_none(&mut s);
            s.settings.beta = beta;
            let see = |s: &State, _: &mut rune::Cx<State>| {
                let t = crate::theme::tokens("bento", true, &[]);
                view(s, &t, &crate::theme::kit(&t))
            };
            let mut rt = rune::Runtime::new(s, see, (640.0, 900.0), rune::Env::new(true, 1.0));
            rt.frame(0.0);
            rt.frame(0.016);
            rt
        };
        assert!(runtime(false).find("machines-add-open").is_none());
        let mut rt = runtime(true);
        assert!(rt.find("machines-add").is_none());
        let (x, y) = rt.find("machines-add-open").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.1);
        rt.frame(0.2);
        assert!(rt.state.machines.form.is_some());
        assert!(rt.find("machines-add").is_some() && rt.find("machines-add-open").is_none());
    }

    #[test]
    fn the_pencil_turns_a_servers_card_into_its_settings_and_back() {
        let mut s = State::new();
        crate::pages::settings::fixtures::servers(&mut s);
        let see = |s: &State, _: &mut rune::Cx<State>| {
            let t = crate::theme::tokens("bento", true, &[]);
            view(s, &t, &crate::theme::kit(&t))
        };
        let mut rt = rune::Runtime::new(s, see, (640.0, 1400.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.016);
        for (i, key) in ["machine-edit-gpu", "machine-edit-cancel"].into_iter().enumerate() {
            let (x, y) = rt.find(key).unwrap();
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(0.1 + i as f64);
            rt.frame(0.2 + i as f64);
            let editing = i == 0;
            assert_eq!(rt.state.machines.edit.is_some(), editing);
            assert_eq!(rt.find("machine-edit-target").is_some(), editing);
            assert_eq!(rt.find("machine-edit-gpu").is_none(), editing);
            assert!(rt.find("machine-edit-devbox").is_some(), "the other cards stay");
        }
    }
}
