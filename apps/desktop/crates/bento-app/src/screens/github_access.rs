//! A server with no GitHub token: saving one on it, and finishing by hand the
//! pull requests it could only push.

use bento_client::{GITHUB_TOKEN, PushedBranch};
use rune::{El, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, IconButton, IconButtonVariant, Kit, TextInput};

use crate::icons;
use crate::machines::Msg;
use crate::metal;
use crate::pages::settings::{self, Section};
use crate::screens::parts::key;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label};

/// GitHub's page for a new token, with the two permissions Bento needs filled in.
const NEW_TOKEN: &str = "https://github.com/settings/personal-access-tokens/new?name=Bento&contents=write&pull_requests=write";

pub const FINISH: &str = "Pushed. Finish the pull request on GitHub.";

/// A token being typed for one server.
pub struct Form {
    pub machine: String,
    pub token: TextEdit,
    pub revealed: bool,
    pub busy: bool,
    pub error: Option<String>,
}

impl Form {
    pub fn new(machine: &str) -> Form {
        let mut token = TextEdit::new("");
        token.focused = true;
        Form { machine: machine.to_owned(), token, revealed: false, busy: false, error: None }
    }
}

fn form(s: &mut State) -> &mut Form {
    s.machines.github.get_or_insert_with(|| Form::new(""))
}

pub(crate) fn save(s: &mut State) {
    let Some(f) = s.machines.github.as_mut().filter(|f| !f.busy) else { return };
    let (machine, token) = (f.machine.clone(), f.token.text.trim().to_owned());
    if token.is_empty() {
        return;
    }
    f.busy = true;
    f.error = None;
    let client = s.machines.client(&machine);
    let asked = machine.clone();
    if !s.conn.spawn_on(client, move |c| {
        let result = c.save_secret(GITHUB_TOKEN, &token).map(drop).map_err(crate::data::err);
        crate::data::Msg::Machines(Msg::GithubSaved { id: asked, result })
    }) {
        let name = s.machines.name(&machine).to_owned();
        let f = form(s);
        f.busy = false;
        f.error = Some(format!("{name} is not connected."));
    }
}

pub fn saved(s: &mut State, id: &str, result: Result<(), String>) {
    match result {
        Ok(()) => {
            s.machines.github = None;
            set_connected(s, id, true);
            let told = format!("Connected GitHub on {}.", s.machines.name(id));
            s.toast(told);
        }
        Err(e) => {
            if let Some(f) = s.machines.github.as_mut().filter(|f| f.machine == id) {
                f.busy = false;
                f.error = Some(e);
            }
        }
    }
}

/// Forgets the token saved on a server. One from its environment is not Bento's to remove.
pub fn disconnect(s: &mut State, id: &str) {
    let (client, id) = (s.machines.client(id), id.to_owned());
    s.conn.spawn_on(client, move |c| {
        let result = c.list_secrets().and_then(|l| match l.secrets.iter().find(|x| x.name == GITHUB_TOKEN) {
            Some(x) => c.delete_secret(&x.id).map(|()| true),
            None => Ok(false),
        });
        crate::data::Msg::Machines(Msg::GithubRemoved { id, result: result.map_err(crate::data::err) })
    });
}

pub fn removed(s: &mut State, id: &str, result: Result<bool, String>) {
    match result {
        Ok(true) => set_connected(s, id, false),
        Ok(false) => {
            let told = format!("{} gets its token from the GITHUB_TOKEN variable. Remove it there.", s.machines.name(id));
            s.toast(told);
        }
        Err(e) => s.toast(e),
    }
}

fn set_connected(s: &mut State, id: &str, connected: bool) {
    if let Some(i) = s.machines.info.get_mut(id) {
        i.can_publish = Some(connected);
    }
}

fn connect(s: &mut State, machine: Option<&str>) {
    match machine {
        Some(m) => {
            s.machines.github = Some(Form::new(m));
            settings::show_section(s, Section::Server);
        }
        None => settings::show_section(s, Section::Github),
    }
    crate::pages::show(s, Screen::Settings);
}

/// The GitHub fact on a server's card. None for a server too old to say.
pub fn fact(s: &State, id: &str, t: &Tokens, k: &Kit) -> Option<El> {
    let connected = s.machines.info.get(id)?.can_publish?;
    if let Some(f) = s.machines.github.as_ref().filter(|f| f.machine == id) {
        return Some(field(f, t, k));
    }
    let machine = id.to_owned();
    let (word, action) = if connected {
        let remove = icons::button(&icons::REMOVE, "Disconnect GitHub").on_press(move |s: &mut State| settings::confirm_github_disconnect(s, &machine));
        ("Connected", remove.build(k).key(format!("machine-github-remove-{id}")))
    } else {
        let add = icons::button(&icons::PLUS, "Connect GitHub").on_press(move |s: &mut State| s.machines.github = Some(Form::new(&machine)));
        ("Not connected", add.build(k).key(format!("machine-github-add-{id}")))
    };
    let color = if connected { t.text } else { t.faint };
    Some(row().w_full().h(18.0).gap(6.0).center_y().child(label(word, 12.5, 400.0, color)).child(action))
}

fn field(f: &Form, t: &Tokens, k: &Kit) -> El {
    let eye = IconButton::new(if f.revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if f.revealed { "Hide the token" } else { "Show the token" })
        .on_press(|s: &mut State| form(s).revealed ^= true)
        .build(k)
        .key("machine-github-reveal");
    let input = TextInput::new(&f.token)
        .label("GitHub token")
        .placeholder("github_pat_…")
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(f.revealed)
        .trailing(eye)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form(s).token)
        .on_submit(|s: &mut State, _: &mut Tx| save(s))
        .build(k)
        .key("machine-github-input");
    let create = icons::button(&icons::OPEN, "Create a token on GitHub")
        .on_press(|s: &mut State, tx: &mut Tx| crate::browser::open_outside(s, tx, NEW_TOKEN))
        .build(k)
        .key("machine-github-create");
    let cancel = icons::button(&icons::CLOSE, "Cancel").disabled(f.busy).on_press(|s: &mut State| s.machines.github = None).build(k).key("machine-github-cancel");
    let ready = !f.busy && !f.token.text.trim().is_empty();
    let mut c = col().w_full().gap(6.0).child(
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(col().grow(1.0).shrink().child(input))
            .child(create)
            .child(cancel)
            .child(key("Save", metal::KEY, t, ready.then_some(|s: &mut State, _: &mut Tx| save(s))).key("machine-github-save")),
    );
    if let Some(e) = &f.error {
        c = c.child(label(e.clone(), 12.0, 450.0, t.failed).wrap().selectable(true).key("machine-github-error"));
    }
    c
}

/// Opens GitHub's page for the pull request of a branch already pushed.
pub fn finish(p: &PushedBranch, key: String, k: &Kit) -> El {
    let url = p.url.clone();
    Button::new("Finish on GitHub").variant(ButtonVariant::Neutral).on_press(move |s: &mut State, tx: &mut Tx| crate::browser::open_link(s, tx, &url)).build(k).key(key)
}

pub fn finish_row(p: &PushedBranch, key: String, t: &Tokens, k: &Kit) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(label(p.name.clone(), 12.5, 500.0, t.text).truncate().shrink())
        .child(label("Pushed", 11.5, 400.0, t.faint))
        .child(spacer())
        .child(finish(p, key, k))
}

/// Under a branch a server could only push: the way to let Bento open the next pull request.
pub fn connect_line(s: &State, machine: Option<&str>, t: &Tokens, k: &Kit) -> El {
    let name = machine.map_or("This Mac", |m| s.machines.name(m));
    let id = machine.map(str::to_owned);
    let add = Button::new("Connect").variant(ButtonVariant::Ghost).on_press(move |s: &mut State| connect(s, id.as_deref())).build(k).key("github-finish-connect");
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(label(format!("GitHub isn't connected on {name}"), 12.0, 400.0, t.dim).truncate().shrink())
        .child(spacer())
        .child(add)
}
