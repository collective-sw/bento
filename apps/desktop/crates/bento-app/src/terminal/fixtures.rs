//! Terminals for the scenes: a screen with a program's words on it and nothing running behind.

use super::shell::{Host, Shell, Size};
use super::{Beside, Folder, Terminal};
use crate::state::State;

const WORK: &str = "\x1b[1;34mbento\x1b[0m \x1b[32mfeat/webhook-retries\x1b[0m \x1b[2m\u{276f}\x1b[0m git status --short\r\n\
\x1b[32mM\x1b[0m  src/webhooks/queue.ts\r\n\
\x20\x1b[31mM\x1b[0m src/webhooks/retry.ts\r\n\
\x1b[31m??\x1b[0m src/webhooks/retry.test.ts\r\n\
\r\n\
\x1b[1;34mbento\x1b[0m \x1b[32mfeat/webhook-retries\x1b[0m \x1b[2m\u{276f}\x1b[0m pnpm test webhooks\r\n\
\r\n\
\x20\x1b[1;30;46m RUN \x1b[0m \x1b[36mv3.2.4\x1b[0m \x1b[2m~/code/bento\x1b[0m\r\n\
\r\n\
\x20\x1b[32m\u{2713}\x1b[0m src/webhooks/queue.test.ts \x1b[2m(12 tests)\x1b[0m \x1b[32m184ms\x1b[0m\r\n\
\x20\x1b[32m\u{2713}\x1b[0m src/webhooks/retry.test.ts \x1b[2m(7 tests)\x1b[0m \x1b[33m1302ms\x1b[0m\r\n\
\x20\x20\x20\x1b[32m\u{2713}\x1b[0m waits longer after each failure \x1b[33m611ms\x1b[0m\r\n\
\x20\x20\x20\x1b[32m\u{2713}\x1b[0m gives up after five attempts \x1b[33m402ms\x1b[0m\r\n\
\r\n\
\x1b[2m Test Files \x1b[0m \x1b[1;32m2 passed\x1b[0m \x1b[2m(2)\x1b[0m\r\n\
\x1b[2m      Tests \x1b[0m \x1b[1;32m19 passed\x1b[0m \x1b[2m(19)\x1b[0m\r\n\
\x1b[2m   Duration \x1b[0m 1.86s\r\n\
\r\n\
\x1b[1;34mbento\x1b[0m \x1b[32mfeat/webhook-retries\x1b[0m \x1b[2m\u{276f}\x1b[0m ";

const LOST: &str = "\x1b[1;34mbento\x1b[0m \x1b[2m\u{276f}\x1b[0m tail -f logs/server.log\r\n\
\x1b[2m14:02:11\x1b[0m listening on 4400\r\n\
\x1b[2m14:02:38\x1b[0m GET /api/projects \x1b[32m200\x1b[0m\r\n\
client_loop: send disconnect: Broken pipe\r\n";

fn showing(s: &State, tab: &str, folder: &str, words: &str) -> Terminal {
    let mut terminal = Terminal::new(tab, Beside::now(s), Host::Here);
    terminal.folder = Folder::Known(Some(folder.to_owned()));
    let size = Size { cols: 80, lines: 24, cell: [8, 18] };
    terminal.shell = Shell::pretend(words, size, &s.conn.bus).ok();
    terminal
}

pub fn working(s: &State, tab: &str) -> Terminal {
    showing(s, tab, "/Users/dan/code/bento", WORK)
}

pub fn lost(s: &State, tab: &str) -> Terminal {
    let mut terminal = showing(s, tab, "/home/dan/bento", LOST);
    terminal.failure = Some("The connection to dan@build-vm ended.".into());
    terminal
}
