//! The servers added from other computers, on the Server page, and adding one.

use rune::{El, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Field, IconButton, IconButtonVariant, Kit, SegmentedControl, TextInput};

use super::{Confirm, Pending, note, panel, title_row};
use crate::heartbeat::Beat;
use crate::icons;
use crate::machines::{AddForm, DEFAULT_PORT, EditForm, Machine, Status, Via};
use crate::metal;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

const INSTALL: &str = "curl -fsSL https://usebento.ai/install.sh | sh";
const SETUP: &str = "bento remote setup";
const ROTATE: &str = "bento remote token --rotate";
const SERVE: &str = "bento serve --remote --host 0.0.0.0";
const GUIDE: &str = "https://github.com/collective-sw/bento/blob/main/docs/remote-machines.md";

fn form(s: &mut State) -> &mut AddForm {
    s.machines.form.get_or_insert_with(AddForm::new)
}

fn edited(s: &mut State) -> &mut EditForm {
    s.machines.edit.get_or_insert_with(EditForm::default)
}

fn status_color(status: &Status, t: &Tokens) -> rune::color::Color {
    match status {
        Status::Connected => t.succeeded,
        Status::Connecting => t.running,
        Status::Unreachable { .. } => t.failed,
        Status::TokenRefused | Status::NoToken => t.gated,
    }
}

fn beat(status: &Status) -> Beat {
    match status {
        Status::Connected => Beat::Beating,
        Status::Connecting => Beat::Searching,
        _ => Beat::Flat,
    }
}

fn dot(c: rune::color::Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(c)
}

fn tile(glyph: &'static rune::Icon, t: &Tokens) -> El {
    col().size(34.0, 34.0).radius(8.0).fill(t.raised).border(1.0, t.line).center().child(rune::icon(glyph, 18.0).color(t.dim))
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB free", bytes as f64 / 1e9)
}

fn fact(name: &str, value: El, t: &Tokens) -> El {
    row().w_full().gap(12.0).items_start().child(label(name.to_owned(), 12.0, 400.0, t.faint).w(84.0)).child(value.grow(1.0).shrink())
}

fn open(s: &mut State, _: &mut Tx) {
    s.machines.form = Some(AddForm::new());
}

pub fn add_key(s: &State, t: &Tokens) -> Option<El> {
    (s.settings.beta && s.machines.form.is_none()).then(|| icons::key(&icons::PLUS, "Add a server", metal::KEY, t, Some(open)).key("machines-add-open"))
}

/// The servers added here, and adding one, for the Server page.
pub fn servers(s: &State, t: &Tokens, k: &Kit) -> El {
    let m = &s.machines;
    let mut out = col().w_full().gap(14.0);
    if let Some(f) = &m.form {
        out = out.child(add_form(f, t, k));
    } else if m.list.is_empty() {
        out = out.child(note("Add a server to run agents on your own VM or another computer. They keep going when this Mac sleeps.", t));
    }
    for machine in &m.list {
        out = out.child(match m.edit.as_ref().filter(|f| f.machine == machine.id) {
            Some(f) => edit_form(machine, f, t, k),
            None => machine_panel(s, machine, t, k),
        });
    }
    out
}

fn machine_panel(s: &State, machine: &Machine, t: &Tokens, k: &Kit) -> El {
    let m = &s.machines;
    let status = m.status_of(&machine.id);
    let id = machine.id.clone();
    let retry = icons::button(&icons::RETRY, "Reconnect")
        .disabled(*status == Status::Connecting)
        .on_press(move |s: &mut State| crate::machines::retry(s, &id))
        .build(k)
        .key(format!("machine-retry-{}", machine.id));
    let id = machine.id.clone();
    let edit = icons::button(&icons::EDIT, "Edit server")
        .on_press(move |s: &mut State| crate::machines::edit(s, &id))
        .build(k)
        .key(format!("machine-edit-{}", machine.id));
    let (id, name) = (machine.id.clone(), machine.name.clone());
    let remove = icons::button(&icons::REMOVE, "Remove server")
        .on_press(move |s: &mut State| {
            s.settings.confirm = Some(Confirm {
                title: format!("Remove {name}?"),
                description: "This Mac forgets the server and its access token. Bento keeps running there, with its sessions, until you stop it.".into(),
                label: "Remove",
                danger: true,
                action: Pending::RemoveMachine(id.clone()),
            })
        })
        .build(k)
        .key(format!("machine-remove-{}", machine.id));
    let line = row()
        .gap(6.0)
        .center_y()
        .child(dot(status_color(status, t)))
        .child(label(if *status == Status::Connected { "Connected".to_owned() } else { short(status) }, 12.0, 450.0, t.dim))
        .child(label("·", 12.0, 400.0, t.faint))
        .child(mono(machine.address(), 11.5, t.faint).truncate().shrink());
    let head = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(tile(&icons::SERVER, t))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(3.0).child(label(machine.name.clone(), 13.5, 600.0, t.text).truncate()).child(line))
        .child(crate::heartbeat::trace(beat(status), status_color(status, t), &status.sentence(), t.still).key(format!("machine-heartbeat-{}", machine.id)))
        .child(retry)
        .child(edit)
        .child(remove);
    let mut p = panel(&format!("machine-{}", machine.id), t).child(head);
    if *status != Status::Connected && *status != Status::Connecting {
        p = p.child(label(status.sentence(), 12.5, 450.0, status_color(status, t)).wrap().selectable(true).key(format!("machine-problem-{}", machine.id)));
    }
    if let Some(info) = m.info.get(&machine.id) {
        let mut facts = col().w_full().gap(8.0).pt(2.0);
        let host = [info.hostname.as_str(), info.platform.as_str(), info.arch.as_str()].iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join(" · ");
        facts = facts.child(fact("Host", label(host, 12.5, 400.0, t.text).wrap(), t));
        let mut bento = col().gap(3.0).child(label(info.version.clone().unwrap_or_else(|| "Unknown".into()), 12.5, 400.0, t.text));
        if let Some(n) = m.version_note(&machine.id) {
            bento = bento.child(label(n, 12.0, 450.0, t.gated).wrap().key(format!("machine-version-{}", machine.id)));
        }
        if let Some(mig) = info.migrations.as_ref().filter(|m| m.applied < m.known) {
            bento = bento.child(label(format!("{} of {} database migrations applied.", mig.applied, mig.known), 12.0, 450.0, t.gated).wrap());
        }
        facts = facts.child(fact("Bento", bento, t));
        let ready = info.ready_agents();
        let agents = if ready.is_empty() { "None signed in yet. Sign in to claude or codex there, then reconnect.".to_owned() } else { ready.join(", ") };
        facts = facts.child(fact("Agents", label(agents, 12.5, 400.0, if ready.is_empty() { t.faint } else { t.text }).wrap(), t));
        if let Some(github) = crate::screens::github_access::fact(s, &machine.id, t, k) {
            facts = facts.child(fact("GitHub", github, t).center_y());
        }
        let sandbox = match info.sandbox_driver.as_str() {
            "docker" => "Docker",
            "local-process" => "Local process",
            other => other,
        };
        let mut disk = sandbox.to_owned();
        if let Some(free) = info.data_dir_free_bytes {
            disk = format!("{sandbox} · {}", gigabytes(free));
        }
        facts = facts.child(fact("Sandbox", label(disk, 12.5, 400.0, t.text), t));
        p = p.child(super::line(t)).child(facts);
    }
    p
}

/// The status line's word; the full sentence goes under it.
fn short(status: &Status) -> String {
    match status {
        Status::Connected => "Connected",
        Status::Connecting => "Connecting",
        Status::Unreachable { retrying: true, .. } => "Unreachable, retrying",
        Status::Unreachable { .. } => "Needs attention",
        Status::TokenRefused => "Token refused",
        Status::NoToken => "No token",
    }
    .to_owned()
}

type Pick = fn(&mut State) -> &mut TextEdit;
type Act = fn(&mut State);

fn input(edit: &TextEdit, name: &str, placeholder: &str, pick: Pick, submit: Act, key: &str, k: &Kit) -> El {
    TextInput::new(edit)
        .label(name)
        .placeholder(placeholder)
        .width(None)
        .spellcheck(false)
        .on_edit(pick)
        .on_submit(move |s: &mut State, _: &mut Tx| submit(s))
        .build(k)
        .key(key.to_owned())
}

fn secret(edit: &TextEdit, name: &str, placeholder: &str, (revealed, reveal): (bool, Act), pick: Pick, submit: Act, key: &str, k: &Kit) -> El {
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { "Hide" } else { "Show" })
        .on_press(reveal)
        .build(k)
        .key(format!("{key}-reveal"));
    TextInput::new(edit)
        .label(name)
        .placeholder(placeholder)
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .on_edit(pick)
        .on_submit(move |s: &mut State, _: &mut Tx| submit(s))
        .build(k)
        .key(key.to_owned())
}

fn command(text: &str, key: &str, t: &Tokens, k: &Kit) -> El {
    let copied = text.to_owned();
    let copy = icons::button(&icons::COPY, "Copy the command")
        .on_press(move |s: &mut State, tx: &mut Tx| {
            tx.copy(copied.clone());
            s.toast("Copied the command.");
        })
        .build(k)
        .key(format!("machines-copy-{key}"));
    row()
        .key(format!("machines-command-{key}"))
        .w_full()
        .pl(12.0)
        .pr(4.0)
        .py(3.0)
        .gap(8.0)
        .center_y()
        .child(mono("$", 12.5, t.faint))
        .child(mono(text.to_owned(), 12.5, t.text).selectable(true).grow(1.0).shrink())
        .child(copy)
}

fn commands(start: (&str, &str), t: &Tokens, k: &Kit) -> El {
    col()
        .w_full()
        .radius(8.0)
        .fill(t.raised)
        .border(1.0, t.line)
        .child(command(INSTALL, "install", t, k))
        .child(super::line(t))
        .child(command(start.0, start.1, t, k))
}

/// A numbered step: its title, then what it holds, set in under it.
fn stage(n: u32, title: &str, body: El, t: &Tokens) -> El {
    row()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(col().size(20.0, 20.0).radius(10.0).border(1.0, t.line).center().child(label(n.to_string(), 11.0, 600.0, t.dim)))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(10.0).child(label(title.to_owned(), 13.0, 550.0, t.text).wrap().pt(1.0)).child(body))
}

fn address_row(name: &str, address: El, port: El, k: &Kit) -> El {
    row()
        .w_full()
        .gap(10.0)
        .items_end()
        .child(Field::new().label(name.to_owned()).control(address).build(k).grow(1.0).shrink())
        .child(Field::new().label("Port").control(port).build(k).w(90.0))
}

/// A server's settings, in place of its card while they are changed.
fn edit_form(machine: &Machine, f: &EditForm, t: &Tokens, k: &Kit) -> El {
    let save: Act = crate::machines::save_edit;
    let via = SegmentedControl::new(&["SSH", "Network"], Some(if f.via == Via::Ssh { 0 } else { 1 }))
        .label("Connect through")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| {
            let f = edited(s);
            f.via = if i == 0 { Via::Ssh } else { Via::Direct };
            f.error = None;
        })
        .build(k)
        .key("machine-edit-via");
    let close = icons::button(&icons::CLOSE, "Cancel").on_press(|s: &mut State| s.machines.edit = None).build(k).key("machine-edit-cancel");
    let port = input(&f.port, "Port", &DEFAULT_PORT.to_string(), |s| &mut edited(s).port, save, "machine-edit-port", k);
    let address = match f.via {
        Via::Ssh => address_row("SSH address", input(&f.target, "SSH address", "you@devbox", |s| &mut edited(s).target, save, "machine-edit-target", k), port, k),
        Via::Direct => address_row("Address", input(&f.host, "Address", "192.168.1.20", |s| &mut edited(s).host, save, "machine-edit-host", k), port, k),
    };
    let reveal = (f.revealed, (|s| edited(s).revealed ^= true) as Act);
    let keep = if f.needs_token { "bnt_…" } else { "Leave empty to keep the saved token" };
    let token = secret(&f.token, "Access token", keep, reveal, |s| &mut edited(s).token, save, "machine-edit-token", k);
    let name = input(&f.name, "Name", "Optional. Defaults to the host name", |s| &mut edited(s).name, save, "machine-edit-name", k);

    let mut p = panel(&format!("machine-{}", machine.id), t)
        .child(title_row(&format!("Edit {}", machine.name), Some(row().gap(8.0).center_y().child(via).child(close)), t))
        .child(address);
    if f.via == Via::Direct {
        p = p.child(note("Not encrypted, so use it only on your own network or a VPN such as Tailscale.", t));
    }
    p = p.child(Field::new().label("Access token").control(token).build(k));
    if f.needs_token {
        p = p
            .child(note("This server needs a new token. Run this on it and paste the token it prints.", t))
            .child(col().w_full().radius(8.0).fill(t.raised).border(1.0, t.line).child(command(ROTATE, "rotate", t, k)));
    }
    p = p.child(Field::new().label("Name").control(name).build(k));
    if let Some(e) = &f.error {
        p = p.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("machine-edit-error"));
    }
    let press = f.ready().then_some(move |s: &mut State, _: &mut Tx| save(s));
    p.child(row().w_full().child(spacer()).child(icons::key(&icons::CHECK, "Save", metal::KEY, t, press).key("machine-edit-save")))
}

fn add_form(f: &AddForm, t: &Tokens, k: &Kit) -> El {
    let via = SegmentedControl::new(&["SSH", "Connection string"], Some(if f.via == Via::Ssh { 0 } else { 1 }))
        .label("Connect through")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| {
            let f = form(s);
            f.via = if i == 0 { Via::Ssh } else { Via::Direct };
            f.error = None;
        })
        .build(k)
        .key("machines-via");
    let guide = icons::button(&icons::BOOK, "Open the setup guide")
        .on_press(|s: &mut State, tx: &mut Tx| crate::browser::open_link(s, tx, GUIDE))
        .build(k)
        .key("machines-guide");
    let close = icons::button(&icons::CLOSE, "Cancel").on_press(|s: &mut State| s.machines.form = None).build(k).key("machines-add-cancel");
    let mut p = panel("machines-add", t).child(title_row("Add a server", Some(row().gap(8.0).center_y().child(via).child(guide).child(close)), t));
    let add: Act = crate::machines::add;
    let reveal = (f.revealed, (|s| form(s).revealed ^= true) as Act);
    let name = input(&f.name, "Name", "Optional. Defaults to the host name", |s| &mut form(s).name, add, "machines-name", k);
    let needs = "Sign in to your agents there too, such as claude or codex.";
    match f.via {
        Via::Ssh => {
            let target = input(&f.target, "SSH address", "you@devbox", |s| &mut form(s).target, add, "machines-target", k);
            let port = input(&f.port, "Port", &DEFAULT_PORT.to_string(), |s| &mut form(s).port, add, "machines-port", k);
            let token = secret(&f.token, "Access token", "bnt_…", reveal, |s| &mut form(s).token, add, "machines-token", k);
            p = p
                .child(stage(1, "Run on the server", col().w_full().gap(8.0).child(commands((SETUP, "setup"), t, k)).child(note(needs, t)), t))
                .child(el().h(2.0))
                .child(stage(
                    2,
                    "Connect with the token it prints",
                    col()
                        .w_full()
                        .gap(12.0)
                        .child(address_row("SSH address", target, port, k))
                        .child(Field::new().label("Access token").control(token).build(k))
                        .child(Field::new().label("Name").control(name).build(k)),
                    t,
                ));
        }
        Via::Direct => {
            let connection = secret(&f.connection, "Connection string", "bento://192.168.1.20:4400#bnt_…", reveal, |s| &mut form(s).connection, add, "machines-connection", k);
            p = p
                .child(stage(1, "Run on the server, and keep it running", col().w_full().gap(8.0).child(commands((SERVE, "serve"), t, k)).child(note(needs, t)), t))
                .child(el().h(2.0))
                .child(stage(
                    2,
                    "Paste the bento:// line it prints",
                    col()
                        .w_full()
                        .gap(12.0)
                        .child(Field::new().label("Connection string").control(connection).build(k))
                        .child(note("Not encrypted, so use it only on your own network or a VPN such as Tailscale.", t))
                        .child(Field::new().label("Name").control(name).build(k)),
                    t,
                ));
        }
    }
    if let Some(e) = &f.error {
        p = p.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("machines-error"));
    }
    let ready = match f.via {
        Via::Ssh => !f.target.text.trim().is_empty() && !f.token.text.trim().is_empty(),
        Via::Direct => !f.connection.text.trim().is_empty(),
    };
    p.child(row().w_full().gap(8.0).center_y().child(spacer()).child(icons::key(&icons::PLUS, "Add server", metal::KEY, t, ready.then_some(move |s: &mut State, _: &mut Tx| add(s))).key("machines-add-key")))
}
