//! What a person does when a server cannot read a repository: add the
//! server's own SSH key to the account that can. Nothing is typed on the server.

use rune::{El, Tx, row};
use rune_kit::{Button, ButtonVariant, Kit};

use crate::icons;
use crate::placement::GitAccess;
use crate::state::State;
use crate::theme::{Tokens, label};

/// The git host as a person calls it, and its page for adding a key, where one is known.
fn site(host: &str) -> Option<(&'static str, &'static str)> {
    match host {
        "github.com" => Some(("GitHub", "https://github.com/settings/ssh/new")),
        "gitlab.com" => Some(("GitLab", "https://gitlab.com/-/user_settings/ssh_keys")),
        "bitbucket.org" => Some(("Bitbucket", "https://bitbucket.org/account/settings/ssh-keys/")),
        _ => None,
    }
}

pub fn title(a: &GitAccess, machine: &str) -> String {
    format!("{machine} can't read {}", a.repo)
}

/// Copies the server's key and opens the page to paste it on.
pub fn add_key(a: &GitAccess, key: &str, k: &Kit) -> El {
    let site = site(&a.host);
    let (name, told) = match site {
        Some((name, _)) => (format!("Add key to {name}"), format!("Copied the server's key. Paste it on {name}.")),
        None => ("Copy key".to_owned(), format!("Copied the server's key. Add it to your account on {}.", a.host)),
    };
    let copied = a.key.clone();
    Button::new(name)
        .variant(ButtonVariant::Neutral)
        .on_press(move |s: &mut State, tx: &mut Tx| {
            tx.copy(copied.clone());
            s.toast(told.clone());
            if let Some((_, page)) = site {
                crate::browser::open_outside(s, tx, page);
            }
        })
        .build(k)
        .key(key.to_owned())
}

/// Under a composer whose project the server could not clone. `again` starts the work over.
pub fn line(a: &GitAccess, machine: &str, key: &str, again: fn(&mut State), t: &Tokens, k: &Kit) -> El {
    row()
        .key(key.to_owned())
        .w_full()
        .gap(8.0)
        .center_y()
        .child(rune::icon(&icons::SERVER, 13.0).color(t.gated))
        .child(label(title(a, machine), 12.5, 500.0, t.text).truncate().grow(1.0).shrink())
        .child(add_key(a, &format!("{key}-add"), k))
        .child(icons::button(&icons::RETRY, "Try again").on_press(move |s: &mut State| again(s)).build(k).key(format!("{key}-again")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_host_has_a_page_for_the_key_and_any_other_has_none() {
        assert_eq!(title(&GitAccess::sample("kimio"), "devbox"), "devbox can't read kimio");
        assert_eq!(site("github.com").unwrap().0, "GitHub");
        assert_eq!(site("git.acme.com"), None);
    }
}
