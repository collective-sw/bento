//! Other computers running `bento serve --remote`, reached through an SSH
//! tunnel (the default) or a `bento://` connection string on a private
//! network. Each has its own client, health check and token; nothing here
//! starts until beta features are on.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;

use bento_client::{Client, MachineInfo, ProjectSession};
use rune::{TextEdit, Tx};
use serde::{Deserialize, Serialize};

use crate::data::{self, Msg as AppMsg};
use crate::keychain;
use crate::state::{Screen, State};
use crate::tunnel::{self, Tunnel};

/// What `bento remote setup` serves on unless told otherwise.
pub const DEFAULT_PORT: u16 = 4400;
pub const CHECK_EVERY: f64 = 15.0;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "via", rename_all = "camelCase")]
pub enum Kind {
    /// `target` is what the person types after `ssh`; `port` is Bento's on that machine.
    Ssh { target: String, port: u16 },
    Direct { host: String, port: u16 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub kind: Kind,
}

impl Machine {
    pub fn address(&self) -> String {
        match &self.kind {
            Kind::Ssh { target, port } if *port == DEFAULT_PORT => format!("ssh {target}"),
            Kind::Ssh { target, port } => format!("ssh {target}, port {port}"),
            Kind::Direct { host, port } => format!("http://{}:{port}", bracket(host)),
        }
    }
}

fn bracket(host: &str) -> String {
    if host.contains(':') { format!("[{host}]") } else { host.to_owned() }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Connecting,
    Connected,
    /// `retrying` is false when only the person can fix it.
    Unreachable { reason: String, retrying: bool },
    TokenRefused,
    NoToken,
}

impl Status {
    pub fn sentence(&self) -> String {
        match self {
            Status::Connecting => "Connecting.".into(),
            Status::Connected => "Connected.".into(),
            Status::Unreachable { reason, retrying: true } => format!("{reason} Trying again."),
            Status::Unreachable { reason, .. } => reason.clone(),
            Status::TokenRefused => "The server did not accept its access token. Run bento remote token --rotate there, then edit the server in Settings, Server and paste the new one.".into(),
            Status::NoToken => "No access token is saved for this server. Edit it in Settings, Server and paste one.".into(),
        }
    }
}

/// One of a machine's projects, as its Sessions list last read it.
#[derive(Clone, Debug)]
pub struct RemoteGroup {
    pub project_id: String,
    pub project: String,
    pub sessions: Vec<ProjectSession>,
}

struct Link {
    token: String,
    client: Option<Client>,
    #[allow(dead_code, reason = "held so its ssh process lives exactly as long as the link")]
    tunnel: Option<Tunnel>,
    /// Tunnel events and checks from an earlier link are dropped.
    generation: u64,
    checking: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Via {
    #[default]
    Ssh,
    Direct,
}

#[derive(Default)]
pub struct AddForm {
    pub via: Via,
    pub name: TextEdit,
    pub target: TextEdit,
    pub port: TextEdit,
    pub connection: TextEdit,
    pub token: TextEdit,
    pub revealed: bool,
    pub error: Option<String>,
}

impl AddForm {
    pub fn new() -> AddForm {
        let mut target = TextEdit::new("");
        target.focused = true;
        AddForm { target, port: TextEdit::new(DEFAULT_PORT.to_string()), ..AddForm::default() }
    }
}

/// A saved server's settings being changed. Its token is never filled in: an empty field keeps it.
#[derive(Default)]
pub struct EditForm {
    pub machine: String,
    pub via: Via,
    pub name: TextEdit,
    pub target: TextEdit,
    pub host: TextEdit,
    pub port: TextEdit,
    pub token: TextEdit,
    pub revealed: bool,
    /// The saved token is missing or was refused, so the form asks for a new one.
    pub needs_token: bool,
    pub error: Option<String>,
}

impl EditForm {
    pub fn new(m: &Machine, status: &Status) -> EditForm {
        let (via, target, host, port) = match &m.kind {
            Kind::Ssh { target, port } => (Via::Ssh, target.as_str(), "", port),
            Kind::Direct { host, port } => (Via::Direct, "", host.as_str(), port),
        };
        let mut f = EditForm {
            machine: m.id.clone(),
            via,
            name: TextEdit::new(m.name.as_str()),
            target: TextEdit::new(target),
            host: TextEdit::new(host),
            port: TextEdit::new(port.to_string()),
            needs_token: matches!(status, Status::TokenRefused | Status::NoToken),
            ..EditForm::default()
        };
        match via {
            _ if f.needs_token => f.token.focused = true,
            Via::Ssh => f.target.focused = true,
            Via::Direct => f.host.focused = true,
        }
        f
    }

    pub fn ready(&self) -> bool {
        let address = match self.via {
            Via::Ssh => &self.target,
            Via::Direct => &self.host,
        };
        let pasted = self.via == Via::Direct && address.text.contains('#');
        !address.text.trim().is_empty() && (!self.needs_token || pasted || !self.token.text.trim().is_empty())
    }
}

#[derive(Default)]
pub struct Machines {
    pub list: Vec<Machine>,
    pub status: HashMap<String, Status>,
    pub info: HashMap<String, MachineInfo>,
    pub sessions: HashMap<String, Vec<RemoteGroup>>,
    /// Each machine's projects with their repositories' keys, as last read.
    pub catalog: HashMap<String, Vec<crate::placement::Catalogued>>,
    /// This Mac's projects, the same way, to match them with the machines'.
    pub local: Vec<crate::placement::Catalogued>,
    /// Projects being put on a machine, by machine and this Mac's project.
    pub provisions: HashMap<(String, String), crate::placement::Provision>,
    /// The machine a new session starts on, by this Mac's project. Absent is this Mac.
    pub choice: HashMap<String, String>,
    links: HashMap<String, Link>,
    pub started: bool,
    /// This app's version, to say when a machine runs another.
    pub app_version: String,
    pub form: Option<AddForm>,
    pub edit: Option<EditForm>,
    /// The GitHub token being saved on a server.
    pub github: Option<crate::screens::github_access::Form>,
    next_check: f64,
    generation: u64,
}

impl Machines {
    pub fn client(&self, id: &str) -> Option<Client> {
        self.links.get(id).and_then(|l| l.client.clone())
    }

    pub fn name<'a>(&'a self, id: &'a str) -> &'a str {
        self.list.iter().find(|m| m.id == id).map_or(id, |m| m.name.as_str())
    }

    pub fn status_of(&self, id: &str) -> &Status {
        self.status.get(id).unwrap_or(&Status::Connecting)
    }

    pub fn has_sessions(&self) -> bool {
        self.sessions.values().any(|g| !g.is_empty())
    }

    /// The machine runs a different Bento from this app, in words; None when they match or either is unknown.
    pub fn version_note(&self, id: &str) -> Option<String> {
        let theirs = self.info.get(id)?.version.as_deref()?.trim_start_matches('v');
        let ours = self.app_version.trim_start_matches('v');
        (!ours.is_empty() && !theirs.is_empty() && ours != theirs).then(|| format!("Runs Bento {theirs}, and this app is {ours}. Update the older one."))
    }
}

pub enum Msg {
    Tunnel { id: String, generation: u64, event: tunnel::Event },
    Checked {
        id: String,
        generation: u64,
        result: Box<Result<MachineInfo, bento_client::Error>>,
        sessions: Option<Result<Vec<RemoteGroup>, String>>,
        projects: Option<Result<Vec<crate::placement::Catalogued>, String>>,
    },
    GithubSaved { id: String, result: Result<(), String> },
    GithubRemoved { id: String, result: Result<bool, String> },
}

fn file() -> PathBuf {
    data::data_dir().join("mac-app").join("machines.json")
}

fn load() -> Vec<Machine> {
    std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(list: &[Machine]) -> Result<(), String> {
    let path = file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

fn new_id() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("m-{:x}", nanos ^ u128::from(std::process::id()))
}

/// Beta turned on: read the saved machines and connect to each. Idempotent.
pub fn start(s: &mut State) {
    if s.machines.started {
        return;
    }
    s.machines.started = true;
    s.machines.app_version = crate::updater::app_version();
    s.machines.list = load();
    s.machines.choice = crate::placement::load_choice();
    crate::placement::refresh_local(s);
    for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
        connect(s, &id);
    }
}

/// Beta turned off, or the app is quitting: every tunnel closes.
pub fn stop(s: &mut State) {
    s.machines.links.clear();
    s.machines.status.clear();
    s.machines.sessions.clear();
    s.machines.catalog.clear();
    s.each_window(|s| {
        s.machine_boards.clear();
        s.machine_streams.clear();
        data::rebuild_lanes(s);
    });
    s.machines.started = false;
    say_remote(s);
}

/// Tells every window's Sessions page whether other machines have rows for it.
fn say_remote(s: &mut State) {
    let any = s.machines.has_sessions();
    s.each_window(|s| s.sessions.remote = any);
}

fn connect(s: &mut State, id: &str) {
    let Some(machine) = s.machines.list.iter().find(|m| m.id == id).cloned() else { return };
    s.machines.links.remove(id);
    let Some(token) = keychain::read(id) else {
        s.machines.status.insert(id.to_owned(), Status::NoToken);
        return;
    };
    s.machines.generation += 1;
    let generation = s.machines.generation;
    s.machines.status.insert(id.to_owned(), Status::Connecting);
    match machine.kind {
        Kind::Ssh { target, port } => {
            let (bus, owned) = (s.conn.bus.clone(), id.to_owned());
            let tunnel = Tunnel::start(target, port, move |event| bus.send(AppMsg::Machines(Msg::Tunnel { id: owned.clone(), generation, event })));
            s.machines.links.insert(id.to_owned(), Link { token, client: None, tunnel: Some(tunnel), generation, checking: false });
        }
        Kind::Direct { host, port } => {
            let client = Client::new(&format!("http://{}:{port}", bracket(&host))).ok().map(|c| c.with_token(token.clone()));
            s.machines.links.insert(id.to_owned(), Link { token, client, tunnel: None, generation, checking: false });
            check(s, id);
        }
    }
}

pub fn retry(s: &mut State, id: &str) {
    connect(s, id);
}

fn check(s: &mut State, id: &str) {
    let mut with_sessions = false;
    s.each_window(|s| with_sessions |= s.screen == Screen::Sessions);
    let Some(link) = s.machines.links.get_mut(id) else { return };
    let Some(client) = link.client.clone() else { return };
    if link.checking {
        return;
    }
    link.checking = true;
    let (id, generation) = (id.to_owned(), link.generation);
    s.conn.spawn_on(Some(client), move |c| {
        let result = c.machine_info();
        let projects = result.is_ok().then(|| crate::placement::catalogue(&c));
        let sessions = (with_sessions && result.is_ok()).then(|| list_sessions(&c));
        AppMsg::Machines(Msg::Checked { id, generation, result: Box::new(result), sessions, projects })
    });
}

fn list_sessions(c: &Client) -> Result<Vec<RemoteGroup>, String> {
    let mut groups = Vec::new();
    for p in c.list_projects().map_err(data::err)? {
        let sessions = c.list_sessions(&p.id).map_err(data::err)?;
        if !sessions.sessions.is_empty() {
            groups.push(RemoteGroup { project_id: p.id, project: p.name, sessions: sessions.sessions });
        }
    }
    Ok(groups)
}

/// Reads every connected machine's sessions now, for the Sessions page as it opens.
pub fn refresh_sessions(s: &mut State) {
    if !s.machines.started {
        return;
    }
    for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
        check(s, &id);
    }
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Tunnel { id, generation, .. } | Msg::Checked { id, generation, .. } if s.machines.links.get(&id).is_none_or(|l| l.generation != generation) => {}
        Msg::Tunnel { id, event, .. } => match event {
            tunnel::Event::Connecting => {
                if !matches!(s.machines.status.get(&id), Some(Status::Unreachable { .. })) {
                    s.machines.status.insert(id, Status::Connecting);
                }
            }
            tunnel::Event::Up(port) => {
                if let Some(link) = s.machines.links.get_mut(&id) {
                    link.client = Client::new(&format!("http://127.0.0.1:{port}")).ok().map(|c| c.with_token(link.token.clone()));
                    link.checking = false;
                }
                // Each tunnel has its own port, so a stream from before it is dead.
                s.each_window(|s| s.machine_streams.retain(|(m, ..), _| *m != id));
                check(s, &id);
            }
            tunnel::Event::Down { failure, retry_in } => {
                if let Some(link) = s.machines.links.get_mut(&id) {
                    link.client = None;
                }
                let target = match s.machines.list.iter().find(|m| m.id == id).map(|m| &m.kind) {
                    Some(Kind::Ssh { target, .. }) => target.clone(),
                    _ => String::new(),
                };
                s.machines.status.insert(id, Status::Unreachable { reason: failure.sentence(&target), retrying: retry_in.is_some() });
            }
        },
        Msg::GithubSaved { id, result } => crate::screens::github_access::saved(s, &id, result),
        Msg::GithubRemoved { id, result } => crate::screens::github_access::removed(s, &id, result),
        Msg::Checked { id, result, sessions, projects, .. } => {
            if let Some(link) = s.machines.links.get_mut(&id) {
                link.checking = false;
            }
            let tunneled = s.machines.list.iter().find(|m| m.id == id).is_some_and(|m| matches!(m.kind, Kind::Ssh { .. }));
            let status = match *result {
                Ok(info) => {
                    s.machines.info.insert(id.clone(), info);
                    Status::Connected
                }
                Err(e) if e.status() == Some(401) => Status::TokenRefused,
                Err(e) if e.is_not_found() => Status::Unreachable {
                    reason: "That address answers, but not as a Bento with remote access. Run bento remote status on the machine.".into(),
                    retrying: true,
                },
                Err(_) if tunneled => {
                    let port = match s.machines.list.iter().find(|m| m.id == id).map(|m| &m.kind) {
                        Some(Kind::Ssh { port, .. }) => *port,
                        _ => DEFAULT_PORT,
                    };
                    Status::Unreachable { reason: format!("SSH is up, but Bento is not answering on port {port} there. Run bento remote status on the machine."), retrying: true }
                }
                Err(e) => Status::Unreachable { reason: format!("Could not reach the machine: {}.", data::err(e).trim_end_matches('.')), retrying: true },
            };
            s.machines.status.insert(id.clone(), status);
            // Otherwise rows stay as last read, drawn dimmed while the machine cannot be asked.
            if let Some(Ok(list)) = projects {
                s.machines.catalog.insert(id.clone(), list);
            }
            if let Some(Ok(groups)) = sessions {
                s.machines.sessions.insert(id, groups);
            }
            say_remote(s);
            s.each_window(crate::placement::join_boards);
            if s.machines.status.values().any(|st| *st == Status::Connected) {
                crate::handoff::resume(s);
            }
        }
    }
}

/// Checks each machine every fifteen seconds; a failed check is what notices a direct machine coming back.
pub fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    if !s.machines.started || s.machines.list.is_empty() {
        return false;
    }
    if t >= s.machines.next_check {
        s.machines.next_check = t + CHECK_EVERY;
        crate::placement::refresh_local(s);
        for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
            check(s, &id);
        }
    }
    tx.wake_after(std::time::Duration::from_secs_f64((s.machines.next_check - t).max(0.5)));
    false
}

pub fn remove(s: &mut State, id: &str) {
    s.machines.links.remove(id);
    s.machines.status.remove(id);
    s.machines.info.remove(id);
    s.machines.sessions.remove(id);
    s.machines.catalog.remove(id);
    s.machines.list.retain(|m| m.id != id);
    if s.machines.edit.as_ref().is_some_and(|f| f.machine == id) {
        s.machines.edit = None;
    }
    say_remote(s);
    keychain::remove(id);
    if let Err(e) = save(&s.machines.list) {
        s.toast(e);
    }
    s.each_window(|s| {
        if crate::pages::sessions::showing(s).open.as_ref().is_some_and(|o| o.machine.as_deref() == Some(id)) {
            crate::pages::sessions::close(s);
        }
        s.machine_streams.retain(|(m, ..), _| m != id);
        if s.selected_machine.as_deref() == Some(id) {
            s.selected = None;
            s.selected_machine = None;
        }
        if s.machine_boards.remove(id).is_some() {
            data::rebuild_lanes(s);
        }
    });
}

fn parse_port(text: &str) -> Result<u16, String> {
    match text.trim() {
        "" => Ok(DEFAULT_PORT),
        port => port.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| "The Bento port is a number from 1 to 65535.".into()),
    }
}

fn ssh_kind(target: &str, port: &str) -> Result<Kind, String> {
    let target = target.trim().to_owned();
    if target.is_empty() {
        return Err("Type the SSH address, as you would after ssh in Terminal.".into());
    }
    if !tunnel::valid_target(&target) {
        return Err("That SSH address has a space in it or starts with a dash.".into());
    }
    Ok(Kind::Ssh { target, port: parse_port(port)? })
}

/// What a server is called until the person names it.
fn host_name(kind: &Kind) -> String {
    match kind {
        Kind::Ssh { target, .. } => {
            let host = tunnel::split_target(target).0;
            host.rsplit('@').next().unwrap_or(host).to_owned()
        }
        Kind::Direct { host, .. } => host.clone(),
    }
}

/// What the edit form says: the address, and the new token when one was typed.
fn parse_edit(f: &EditForm) -> Result<(Kind, Option<String>), String> {
    let typed = Some(f.token.text.trim().to_owned()).filter(|t| !t.is_empty());
    let (kind, token) = match f.via {
        Via::Ssh => (ssh_kind(&f.target.text, &f.port.text)?, typed),
        Via::Direct if f.host.text.trim().starts_with("bento://") => {
            let c = parse_connection(f.host.text.trim())?;
            if typed.is_some_and(|t| t != c.token) {
                return Err("The connection string carries its own token. Leave the token field empty.".into());
            }
            (Kind::Direct { host: c.host, port: c.port }, Some(c.token))
        }
        Via::Direct => {
            let (host, port) = parse_address(f.host.text.trim())?;
            (Kind::Direct { host, port: port.map_or_else(|| parse_port(&f.port.text), Ok)? }, typed)
        }
    };
    if token.as_ref().is_some_and(|t| !keychain::valid_token(t)) {
        return Err("That is not a Bento access token. It starts with bnt_.".into());
    }
    if token.is_none() && f.needs_token {
        return Err("Paste the access token that bento remote token --rotate printed.".into());
    }
    Ok((kind, token))
}

pub fn edit(s: &mut State, id: &str) {
    let Some(machine) = s.machines.list.iter().find(|m| m.id == id) else { return };
    s.machines.edit = Some(EditForm::new(machine, s.machines.status_of(id)));
}

/// Saves the edited server under its own id, so its sessions and the projects placed on it stay,
/// and connects again when its address or token changed.
pub fn save_edit(s: &mut State) {
    let Some(form) = s.machines.edit.as_mut() else { return };
    let (kind, token) = match parse_edit(form) {
        Ok(v) => v,
        Err(e) => {
            form.error = Some(e);
            return;
        }
    };
    let id = form.machine.clone();
    let name = Some(form.name.text.trim().to_owned()).filter(|n| !n.is_empty()).unwrap_or_else(|| host_name(&kind));
    if s.machines.list.iter().any(|m| m.id != id && m.kind == kind) {
        form.error = Some("Another server in the list has that address.".into());
        return;
    }
    let mut list = s.machines.list.clone();
    let Some(machine) = list.iter_mut().find(|m| m.id == id) else {
        s.machines.edit = None;
        return;
    };
    let reconnect = token.is_some() || machine.kind != kind;
    machine.name = name;
    machine.kind = kind;
    let saved = token.map_or(Ok(()), |t| keychain::save(&id, &t)).and_then(|()| save(&list));
    if let Err(e) = saved {
        form.error = Some(e);
        return;
    }
    s.machines.list = list;
    s.machines.edit = None;
    if reconnect {
        // A stream opened with the old address or token is dead.
        s.each_window(|s| s.machine_streams.retain(|(m, ..), _| *m != id));
        connect(s, &id);
    }
}

/// What the form says, as a machine and its token, or why it cannot be added.
pub fn parse_form(f: &AddForm) -> Result<(Machine, String), String> {
    let token = f.token.text.trim().to_owned();
    let (kind, fallback) = match f.via {
        Via::Ssh => {
            let kind = ssh_kind(&f.target.text, &f.port.text)?;
            let name = host_name(&kind);
            (kind, name)
        }
        Via::Direct => {
            let c = parse_connection(f.connection.text.trim())?;
            if !token.is_empty() && token != c.token {
                return Err("The connection string carries its own token. Leave the token field empty.".into());
            }
            return finish(f, Kind::Direct { host: c.host.clone(), port: c.port }, c.host, c.token);
        }
    };
    if token.is_empty() {
        return Err("Paste the access token that bento remote setup printed.".into());
    }
    finish(f, kind, fallback, token)
}

fn finish(f: &AddForm, kind: Kind, fallback: String, token: String) -> Result<(Machine, String), String> {
    if !keychain::valid_token(&token) {
        return Err("That is not a Bento access token. It starts with bnt_.".into());
    }
    let name = f.name.text.trim();
    let name = if name.is_empty() { fallback } else { name.to_owned() };
    Ok((Machine { id: new_id(), name, kind }, token))
}

pub fn add(s: &mut State) {
    let Some(form) = s.machines.form.as_mut() else { return };
    let (machine, token) = match parse_form(form) {
        Ok(v) => v,
        Err(e) => {
            form.error = Some(e);
            return;
        }
    };
    if s.machines.list.iter().any(|m| m.kind == machine.kind) {
        form.error = Some("That machine is already in the list.".into());
        return;
    }
    if let Err(e) = keychain::save(&machine.id, &token) {
        form.error = Some(e);
        return;
    }
    let id = machine.id.clone();
    s.machines.list.push(machine);
    if let Err(e) = save(&s.machines.list) {
        s.toast(e);
    }
    s.machines.form = None;
    connect(s, &id);
}

#[derive(Debug, PartialEq)]
pub struct Connection {
    pub host: String,
    pub port: u16,
    pub token: String,
}

/// `bento://host:port#token`, as `bento serve --remote` prints it. The
/// connection is plain http, so only a loopback or private address is taken.
pub fn parse_connection(input: &str) -> Result<Connection, String> {
    let rest = input.strip_prefix("bento://").ok_or("Paste the bento:// line that bento serve --remote printed.")?;
    let (address, token) = rest.split_once('#').ok_or("The connection string is missing its token after #.")?;
    let (host, port) = parse_address(address)?;
    Ok(Connection { host, port: port.unwrap_or(DEFAULT_PORT), token: token.trim().to_owned() })
}

/// `host` or `host:port`, refused unless it is a private address: the connection is plain http.
fn parse_address(address: &str) -> Result<(String, Option<u16>), String> {
    let address = address.trim_end_matches('/');
    let (host, port) = match address.strip_prefix('[') {
        Some(v6) => {
            let (host, after) = v6.split_once(']').ok_or("That address is not one this app can read.")?;
            (host, after.strip_prefix(':'))
        }
        None if address.parse::<Ipv6Addr>().is_ok() => (address, None),
        None => match address.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (address, None),
        },
    };
    let port = match port {
        Some(p) => Some(p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("The port in that address is not a number.")?),
        None => None,
    };
    if host.is_empty() {
        return Err("Type the server's address on your network.".into());
    }
    if !private_address(host) {
        return Err(format!(
            "{host} is a public address, and this connection is not encrypted. Reach the machine over SSH instead: run bento remote setup on it, then add it with its SSH address."
        ));
    }
    Ok((host.to_ascii_lowercase(), port))
}

/// Loopback, the private ranges, link local, CGNAT (where Tailscale lives), and `.local` names.
pub fn private_address(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => private_v4(ip),
        Ok(IpAddr::V6(ip)) => private_v6(ip),
        Err(_) => false,
    }
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback() || ip.is_private() || ip.is_link_local() || (a == 100 && (64..128).contains(&b))
}

fn private_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return private_v4(v4);
    }
    let first = ip.segments()[0];
    ip.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
}

/// For fixture scenes: machines with a status and what they last said, and no link.
pub fn fixture(s: &mut State, list: Vec<(Machine, Status, Option<MachineInfo>, Vec<RemoteGroup>)>) {
    s.machines.started = true;
    for (m, status, info, groups) in list {
        s.machines.status.insert(m.id.clone(), status);
        if let Some(info) = info {
            s.machines.info.insert(m.id.clone(), info);
        }
        if !groups.is_empty() {
            s.machines.sessions.insert(m.id.clone(), groups);
        }
        s.machines.list.push(m);
    }
    say_remote(s);
}

/// Three machines for the scenes: one ready, one on another version, one unreachable.
pub fn sample(s: &mut State, devbox: Vec<RemoteGroup>, nas: Vec<RemoteGroup>) {
    s.settings.beta = true;
    s.machines.app_version = "0.9.4".into();
    let info = |v: serde_json::Value| serde_json::from_value::<MachineInfo>(v).expect("fixture shape");
    let devbox_info = info(serde_json::json!({
        "version": "0.9.4", "migrations": {"applied": 89, "known": 89}, "hostname": "devbox", "platform": "linux", "arch": "x64",
        "sandboxDriver": "docker", "remoteAccess": true, "canPublish": true, "dataDirFreeBytes": 212_400_000_000u64,
        "agents": [
            {"cli": "claude-code", "label": "Claude Code", "installed": true, "signedIn": true},
            {"cli": "codex", "label": "Codex CLI", "installed": true, "signedIn": true},
            {"cli": "opencode", "label": "opencode", "installed": true, "signedIn": false},
        ]
    }));
    let gpu_info = info(serde_json::json!({
        "version": "0.9.1", "migrations": {"applied": 88, "known": 89}, "hostname": "gpu-box", "platform": "linux", "arch": "arm64",
        "sandboxDriver": "local-process", "remoteAccess": true, "canPublish": false, "dataDirFreeBytes": 41_900_000_000u64,
        "agents": [{"cli": "claude-code", "label": "Claude Code", "installed": true, "signedIn": true}]
    }));
    fixture(
        s,
        vec![
            (Machine { id: "devbox".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox.tail1234.ts.net".into(), port: DEFAULT_PORT } }, Status::Connected, Some(devbox_info), devbox),
            (Machine { id: "gpu".into(), name: "gpu-box".into(), kind: Kind::Ssh { target: "ubuntu@gpu-box:2222".into(), port: 4410 } }, Status::Connected, Some(gpu_info), Vec::new()),
            (
                Machine { id: "nas".into(), name: "nas".into(), kind: Kind::Direct { host: "192.168.1.20".into(), port: DEFAULT_PORT } },
                Status::Unreachable { reason: "Could not reach the machine: connection refused.".into(), retrying: true },
                None,
                nas,
            ),
        ],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connection_string_is_taken_only_on_a_private_network() {
        let c = parse_connection("bento://192.168.1.20:4400#bnt_abc").unwrap();
        assert_eq!(c, Connection { host: "192.168.1.20".into(), port: 4400, token: "bnt_abc".into() });
        assert_eq!(parse_connection("bento://devbox.local#bnt_x").unwrap().port, DEFAULT_PORT);
        assert_eq!(parse_connection("bento://[fd7a:115c::1]:4500#bnt_x").unwrap().host, "fd7a:115c::1");
        assert!(parse_connection("bento://100.101.1.2:4400#bnt_x").is_ok(), "Tailscale's range");
        let public = parse_connection("bento://8.8.8.8:4400#bnt_x").unwrap_err();
        assert!(public.contains("SSH"), "{public}");
        assert!(parse_connection("bento://example.com:4400#bnt_x").is_err());
        assert!(parse_connection("http://10.0.0.2:4400#bnt_x").is_err());
        assert!(parse_connection("bento://10.0.0.2:4400").is_err());
        assert!(!private_address("172.32.0.1"));
        assert!(private_address("172.31.0.1"));
        assert!(private_address("::ffff:10.0.0.1"));
        assert!(!private_address("::ffff:8.8.8.8"));
    }

    fn board_waiting_for(client: Client, mine: &crate::placement::Catalogued) -> State {
        let mut s = State::new();
        s.settings.beta = true;
        s.machines.started = true;
        s.machines.list = vec![Machine { id: "m".into(), name: "devbox".into(), kind: Kind::Direct { host: "127.0.0.1".into(), port: 1 } }];
        s.machines.links.insert("m".into(), Link { token: String::new(), client: Some(client), tunnel: None, generation: 1, checking: false });
        s.machines.local = vec![crate::placement::Catalogued { id: "mine".into(), ..mine.clone() }];
        s.project = Some("mine".into());
        crate::placement::refresh_boards(&mut s);
        assert!(s.machine_streams.is_empty(), "nothing is known of the machine yet");
        s
    }

    fn answered(projects: Vec<crate::placement::Catalogued>) -> Msg {
        let info = serde_json::from_value(serde_json::json!({ "hostname": "devbox" })).unwrap();
        Msg::Checked { id: "m".into(), generation: 1, result: Box::new(Ok(info)), sessions: None, projects: Some(Ok(projects)) }
    }

    #[test]
    fn a_machine_that_connects_after_the_board_opened_joins_it() {
        let theirs = crate::placement::Catalogued {
            id: "theirs".into(),
            name: "app".into(),
            repositories: vec![bento_client::RepositoryIdentity { id: "r".into(), name: "app".into(), key: Some("github.com/acme/app".into()), remote: None, default_branch: None }],
        };
        let mut s = board_waiting_for(Client::new("http://127.0.0.1:1").unwrap(), &theirs);
        apply(&mut s, answered(vec![theirs.clone()]));
        let followed = ("m".to_owned(), "mine".to_owned(), "theirs".to_owned());
        assert!(s.machine_streams.contains_key(&followed));
        apply(&mut s, Msg::Tunnel { id: "m".into(), generation: 1, event: tunnel::Event::Up(1) });
        assert!(s.machine_streams.is_empty(), "the old tunnel's stream is let go");
        apply(&mut s, answered(vec![theirs]));
        assert!(s.machine_streams.contains_key(&followed), "and opened on the new one");
    }

    /// Against a real server with a project whose repository has a remote:
    /// BENTO_PLACEMENT_TEST_REMOTE and BENTO_PLACEMENT_TEST_TOKEN.
    #[test]
    fn a_session_started_on_a_real_machine_shows_on_the_board() {
        let (Ok(url), Ok(token)) = (std::env::var("BENTO_PLACEMENT_TEST_REMOTE"), std::env::var("BENTO_PLACEMENT_TEST_TOKEN")) else { return };
        let remote = Client::new(&url).unwrap().with_token(token);
        let list = crate::placement::catalogue(&remote).unwrap();
        let theirs = list.iter().find(|p| p.repositories.iter().any(|r| r.key.is_some())).expect("a project with a remote").clone();
        let start = |title: &str| {
            let input = bento_client::NewSession { cli: "fake".into(), model: "fake".into(), prompt: "say hello".into(), title: Some(title.into()), attachments: Vec::new(), agent_profile_id: None, browser: None };
            remote.start_session(&theirs.id, &input).unwrap().session_id
        };
        let shows = |s: &mut State, id: &str| {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while !s.lanes.iter().flat_map(|l| &l.cards).any(|c| c.id == id && c.machine.as_deref() == Some("m")) {
                assert!(std::time::Instant::now() < end, "the session is on the board");
                std::thread::sleep(std::time::Duration::from_millis(50));
                crate::data::drain(s);
            }
        };
        let before = start("Started before the app connected");
        let mut s = board_waiting_for(remote.clone(), &theirs);
        let mut empty = remote.board(&theirs.id).unwrap();
        empty.sessions.clear();
        s.local_board = Some(empty);
        apply(&mut s, answered(list));
        shows(&mut s, &before);
        shows(&mut s, &start("Started while the board is open"));
    }

    /// Against a real server with no GitHub token: BENTO_GITHUB_TEST_REMOTE and BENTO_GITHUB_TEST_TOKEN.
    #[test]
    fn a_github_token_is_saved_on_the_server_it_was_typed_for() {
        use crate::screens::github_access as github;
        let (Ok(url), Ok(token)) = (std::env::var("BENTO_GITHUB_TEST_REMOTE"), std::env::var("BENTO_GITHUB_TEST_TOKEN")) else { return };
        let remote = Client::new(&url).unwrap().with_token(token);
        let can_publish = || remote.machine_info().unwrap().can_publish;
        assert_eq!(can_publish(), Some(false));
        let mine = crate::placement::Catalogued { id: "theirs".into(), name: "app".into(), repositories: Vec::new() };
        let mut s = board_waiting_for(remote.clone(), &mine);
        s.machines.info.insert("m".into(), remote.machine_info().unwrap());
        let wait = |s: &mut State, connected: bool| {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while s.machines.info["m"].can_publish != Some(connected) {
                assert!(std::time::Instant::now() < end, "the session says so");
                std::thread::sleep(std::time::Duration::from_millis(20));
                crate::data::drain(s);
            }
        };
        let mut form = github::Form::new("m");
        form.token = TextEdit::new(" github_pat_test ");
        s.machines.github = Some(form);
        github::save(&mut s);
        wait(&mut s, true);
        assert!(s.machines.github.is_none(), "the field closes");
        assert_eq!(can_publish(), Some(true));
        github::disconnect(&mut s, "m");
        wait(&mut s, false);
        assert_eq!(can_publish(), Some(false));
    }

    #[test]
    fn the_form_names_a_machine_after_its_host_and_refuses_what_ssh_would_misread() {
        let mut f = AddForm::new();
        f.target = TextEdit::new("me@devbox.tail1234.ts.net");
        f.token = TextEdit::new("bnt_0123456789abcdef");
        let (m, token) = parse_form(&f).unwrap();
        assert_eq!(m.name, "devbox.tail1234.ts.net");
        assert_eq!(m.kind, Kind::Ssh { target: "me@devbox.tail1234.ts.net".into(), port: 4400 });
        assert_eq!(token, "bnt_0123456789abcdef");
        f.target = TextEdit::new("-oProxyCommand=sh");
        assert!(parse_form(&f).is_err());
        f.target = TextEdit::new("me@devbox");
        f.token = TextEdit::new("sk-ant-0123456789");
        assert!(parse_form(&f).is_err());
        f.token = TextEdit::new("bnt_0123456789abcdef");
        f.port = TextEdit::new("99999");
        assert!(parse_form(&f).is_err());
        let mut d = AddForm { via: Via::Direct, ..AddForm::new() };
        d.connection = TextEdit::new("bento://10.0.0.5:4400#bnt_0123456789abcdef");
        let (m, token) = parse_form(&d).unwrap();
        assert_eq!(m.kind, Kind::Direct { host: "10.0.0.5".into(), port: 4400 });
        assert_eq!(token, "bnt_0123456789abcdef");
    }

    #[test]
    fn a_refused_token_and_a_dropped_tunnel_read_as_what_to_do() {
        let mut s = State::new();
        s.machines.list.push(Machine { id: "a".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox".into(), port: DEFAULT_PORT } });
        s.machines.links.insert("a".into(), Link { token: "bnt_x".into(), client: None, tunnel: None, generation: 2, checking: true });
        let refused = bento_client::Error::from_response(401, r#"{"error":"access token not accepted","code":"REMOTE_TOKEN"}"#.into());
        apply(&mut s, Msg::Checked { id: "a".into(), generation: 2, result: Box::new(Err(refused)), sessions: None, projects: None });
        assert_eq!(s.machines.status_of("a"), &Status::TokenRefused);
        let down = tunnel::Event::Down { failure: tunnel::Failure::Auth, retry_in: None };
        apply(&mut s, Msg::Tunnel { id: "a".into(), generation: 1, event: down.clone() });
        assert_eq!(s.machines.status_of("a"), &Status::TokenRefused, "an older link's event is dropped");
        apply(&mut s, Msg::Tunnel { id: "a".into(), generation: 2, event: down });
        let Status::Unreachable { reason, retrying } = s.machines.status_of("a") else { panic!() };
        assert!(!retrying && reason.contains("ssh me@devbox"), "{reason}");
    }

    fn two_servers() -> State {
        let mut s = State::new();
        s.machines.started = true;
        s.machines.list = vec![
            Machine { id: "a".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox".into(), port: 4410 } },
            Machine { id: "b".into(), name: "nas".into(), kind: Kind::Direct { host: "127.0.0.1".into(), port: 1 } },
        ];
        s
    }

    #[test]
    fn the_edit_form_opens_on_what_is_saved_and_asks_for_a_token_only_when_one_is_needed() {
        let mut s = two_servers();
        s.machines.status.insert("a".into(), Status::Connected);
        edit(&mut s, "a");
        let f = s.machines.edit.as_ref().unwrap();
        assert_eq!((f.target.text.as_str(), f.port.text.as_str(), f.token.text.as_str()), ("me@devbox", "4410", ""));
        assert!(f.ready() && f.target.focused);
        assert_eq!(parse_edit(f).unwrap(), (s.machines.list[0].kind.clone(), None));
        s.machines.status.insert("a".into(), Status::TokenRefused);
        edit(&mut s, "a");
        let f = s.machines.edit.as_mut().unwrap();
        assert!(!f.ready() && f.token.focused);
        assert!(parse_edit(f).is_err());
        f.token = TextEdit::new("bnt_0123456789abcdef");
        assert_eq!(parse_edit(f).unwrap().1.as_deref(), Some("bnt_0123456789abcdef"));
    }

    #[test]
    fn an_edited_network_address_stays_private_and_may_be_a_pasted_connection_string() {
        let form = |host: &str, token: &str| EditForm { via: Via::Direct, host: TextEdit::new(host), port: TextEdit::new("4401"), token: TextEdit::new(token), ..EditForm::default() };
        let direct = |host: &str, port: u16| Kind::Direct { host: host.into(), port };
        assert_eq!(parse_edit(&form("10.0.0.5", "")).unwrap(), (direct("10.0.0.5", 4401), None));
        assert_eq!(parse_edit(&form("10.0.0.5:4500", "")).unwrap().0, direct("10.0.0.5", 4500));
        assert_eq!(parse_edit(&form("fd7a:115c::1", "")).unwrap().0, direct("fd7a:115c::1", 4401));
        let pasted = form("bento://10.0.0.6:4400#bnt_0123456789abcdef", "");
        assert_eq!(parse_edit(&pasted).unwrap(), (direct("10.0.0.6", 4400), Some("bnt_0123456789abcdef".into())));
        assert!(parse_edit(&form("bento://10.0.0.6:4400#bnt_0123456789abcdef", "bnt_another_token")).is_err());
        assert!(parse_edit(&form("8.8.8.8", "")).unwrap_err().contains("SSH"));
        assert!(parse_edit(&form("", "")).is_err());
    }

    #[test]
    fn an_edit_that_takes_another_servers_address_changes_nothing() {
        let mut s = two_servers();
        let before = s.machines.list.clone();
        edit(&mut s, "a");
        let f = s.machines.edit.as_mut().unwrap();
        f.via = Via::Direct;
        f.host = TextEdit::new("127.0.0.1");
        f.port = TextEdit::new("1");
        save_edit(&mut s);
        assert!(s.machines.edit.as_ref().unwrap().error.as_ref().unwrap().contains("Another server"));
        assert_eq!(s.machines.list, before);
    }

    /// Only with BENTO_MACHINE_TEST_TARGET (an SSH address), BENTO_MACHINE_TEST_PORT and
    /// BENTO_MACHINE_TEST_TOKEN naming a `bento serve --remote` there.
    #[test]
    fn a_real_machine_connects_over_ssh_and_lists_its_sessions() {
        let (Ok(target), Ok(port), Ok(token)) =
            (std::env::var("BENTO_MACHINE_TEST_TARGET"), std::env::var("BENTO_MACHINE_TEST_PORT"), std::env::var("BENTO_MACHINE_TEST_TOKEN"))
        else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("bento-machine-test-{}", std::process::id()));
        // SAFETY: the only test that sets it, and it reads it back on this thread.
        unsafe { std::env::set_var("BENTO_DATA_DIR", &dir) };
        let mut s = State::new();
        s.screen = Screen::Sessions;
        s.machines.form = Some(AddForm { target: TextEdit::new(target), port: TextEdit::new(port), token: TextEdit::new(token), ..AddForm::new() });
        add(&mut s);
        assert!(s.machines.form.is_none(), "{:?}", s.machines.form.as_ref().and_then(|f| f.error.clone()));
        let id = s.machines.list[0].id.clone();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(40);
        while *s.machines.status_of(&id) != Status::Connected || !s.machines.sessions.contains_key(&id) {
            assert!(std::time::Instant::now() < until, "{:?}", s.machines.status_of(&id));
            if let Some(AppMsg::Machines(m)) = s.conn.next(std::time::Duration::from_secs(1)) {
                apply(&mut s, m);
            }
        }
        assert!(!s.machines.info[&id].hostname.is_empty());
        assert!(s.machines.client(&id).is_some_and(|c| c.base_url().starts_with("http://127.0.0.1:")));
        let token = keychain::read(&id).unwrap();
        let wait = |s: &mut State, want: Status| {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(40);
            while *s.machines.status_of(&id) != want {
                assert!(std::time::Instant::now() < until, "{:?}", s.machines.status_of(&id));
                if let Some(AppMsg::Machines(m)) = s.conn.next(std::time::Duration::from_secs(1)) {
                    apply(s, m);
                }
            }
        };
        edit(&mut s, &id);
        s.machines.edit.as_mut().unwrap().token = TextEdit::new("bnt_0123456789abcdef");
        save_edit(&mut s);
        wait(&mut s, Status::TokenRefused);
        edit(&mut s, &id);
        let f = s.machines.edit.as_mut().unwrap();
        assert!(f.needs_token);
        f.token = TextEdit::new(token);
        f.name = TextEdit::new("renamed");
        save_edit(&mut s);
        wait(&mut s, Status::Connected);
        assert_eq!(load(), s.machines.list);
        assert_eq!((load()[0].id.as_str(), load()[0].name.as_str()), (id.as_str(), "renamed"));
        let generation = s.machines.links[&id].generation;
        edit(&mut s, &id);
        s.machines.edit.as_mut().unwrap().name = TextEdit::new("again");
        save_edit(&mut s);
        assert_eq!(s.machines.links[&id].generation, generation, "a new name keeps the connection");
        remove(&mut s, &id);
        assert!(keychain::read(&id).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn machines_round_trip_through_their_file_format() {
        let list = vec![
            Machine { id: "m-1".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox".into(), port: 4400 } },
            Machine { id: "m-2".into(), name: "nas".into(), kind: Kind::Direct { host: "10.0.0.5".into(), port: 4401 } },
        ];
        let text = serde_json::to_string(&list).unwrap();
        assert!(!text.contains("bnt_"));
        assert_eq!(serde_json::from_str::<Vec<Machine>>(&text).unwrap(), list);
        assert_eq!(list[0].address(), "ssh me@devbox");
        assert_eq!(list[1].address(), "http://10.0.0.5:4401");
    }

    #[test]
    fn a_version_note_shows_only_when_both_are_known_and_differ() {
        let mut m = Machines { app_version: "0.9.0".into(), ..Machines::default() };
        let info = |v: &str| serde_json::from_value::<MachineInfo>(serde_json::json!({"hostname": "devbox", "version": v})).unwrap();
        m.info.insert("a".into(), info("v0.9.0"));
        assert_eq!(m.version_note("a"), None);
        m.info.insert("a".into(), info("0.8.2"));
        assert!(m.version_note("a").unwrap().contains("0.8.2"));
        m.app_version.clear();
        assert_eq!(m.version_note("a"), None);
    }
}
