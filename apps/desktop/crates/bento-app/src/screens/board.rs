//! The board: one lane per stage between Backlog and Completed.

use rune::{Cursor, El, PayloadHoverPhase, col, row, spacer};

use crate::data;
use crate::icons;
use crate::metal::{self, ring};
use crate::model::{Card, Lane, LaneKind, Status};
use crate::screens::parts::{key, pill, status_color};
use crate::state::State;
use crate::theme::{Tokens, label, mono, Touch};

const LANE_W: f32 = 248.0;
const LANE_GAP: f32 = 12.0;
const BOARD_PAD: f32 = 16.0;
/// How far the right edge fades when lanes run past it, the sign that the board scrolls.
const EDGE_FADE: f32 = 64.0;

struct CardDrag {
    project: String,
    id: String,
    source: LaneKind,
}

pub fn board(s: &State, t: &Tokens) -> El {
    if !s.loaded {
        return col().key("board").w_full().h_full().center().child(label("Loading the board.", 13.0, 400.0, t.faint));
    }
    let n = s.lanes.len() as f32;
    let content = n * LANE_W + (n - 1.0).max(0.0) * LANE_GAP + 2.0 * BOARD_PAD;
    let overflows = s.board_w > 0.0 && content > s.board_w + 0.5;
    // Lanes past the edge fade out. The last lane gets room to scroll clear
    // of the fade.
    let pad_right = if overflows { BOARD_PAD + EDGE_FADE } else { BOARD_PAD };
    let lanes = s
        .lanes
        .iter()
        .fold(row().key("board").w_full().h_full().padding(BOARD_PAD).pr(pad_right).gap(LANE_GAP).items_stretch(), |b, l| b.child(lane(l, s, t)))
        .scroll_xy()
        .on_layout_tx(|s: &mut State, r: [f32; 4], tx: &mut rune::Tx| {
            s.enter_window(tx);
            if (s.board_w - r[2]).abs() >= 1.0 || (s.board_h - r[3]).abs() >= 1.0 {
                s.board_w = r[2];
                s.board_h = r[3];
            }
        });
    if overflows { lanes.clip_fade(0.0, 0.0, EDGE_FADE, 0.0) } else { lanes }
}

fn lane(l: &Lane, s: &State, t: &Tokens) -> El {
    let mut head = row()
        .gap(8.0)
        .center_y()
        .child(label(l.name.clone(), 13.0, 600.0, t.text).truncate().shrink())
        .child(mono(l.cards.len().to_string(), 11.0, t.faint));
    if let Some(m) = &l.machine {
        let name = s.machines.name(m).to_owned();
        head = head.child(spacer()).child(machine_mark(&format!("Only on {name}"), &format!("{name} has this lane and this Mac does not"), t).key("lane-machine"));
    }
    // A two-axis scroll gives its content unbounded height, so stretch alone cannot fill the viewport.
    let mut lane = col().key(format!("lane-{}", l.key())).w(LANE_W).min_h((s.board_h - 2.0 * BOARD_PAD).max(0.0)).gap(10.0).child(head);
    for c in &l.cards {
        let mut el = card(c, s, t);
        if let Some(project) = s.project.as_ref().filter(|_| !s.busy && c.moved_to.is_none()) {
            el = el.cursor(Cursor::Grab).drag_payload(CardDrag { project: project.clone(), id: c.id.clone(), source: l.kind.clone() });
        }
        lane = lane.child(el);
    }
    if s.board_drop_lane.as_ref() == Some(&l.kind) && !s.busy {
        lane = lane.radius(10.0).fill(t.brand.mix(t.panel, 0.84));
    }
    let Some(project) = s.project.clone().filter(|_| !s.busy) else { return lane };
    let (target, hover_target, dest) = (l.clone(), l.kind.clone(), l.clone());
    lane.accepts_payload(move |s: &State, payload| {
        payload.downcast_ref::<CardDrag>().is_some_and(|drag| drag.project == project && drag.source != target.kind && data::lane_at_home(s, &drag.id, &target).is_some())
    })
    .on_payload_hover(move |s: &mut State, hover, tx| {
        s.enter_window(tx);
        if hover.phase() == PayloadHoverPhase::Leave {
            if s.board_drop_lane.as_ref() == Some(&hover_target) {
                s.board_drop_lane = None;
            }
        } else if s.board_drop_lane.as_ref() != Some(&hover_target) {
            s.board_drop_lane = Some(hover_target.clone());
        }
    })
    .on_payload_drop_as(move |s: &mut State, drag: &CardDrag, _, tx| {
        s.enter_window(tx);
        if s.project.as_deref() == Some(&drag.project)
            && let Some(dest) = data::lane_at_home(s, &drag.id, &dest)
        {
            data::move_to_lane(s, &drag.id, &dest);
        }
    })
}

fn card(c: &Card, s: &State, t: &Tokens) -> El {
    let id = c.id.clone();
    let selected = s.selected.as_deref() == Some(&c.id);
    // Running and gated cards say so with metal, a failed one with its pill.
    let edge = match c.status {
        Status::Failed => t.failed.mix(t.panel, 0.45),
        Status::Succeeded => t.succeeded.mix(t.panel, 0.45),
        _ if selected => t.dim,
        _ => t.line,
    };
    let mut card = col()
        .key(format!("card-{}", c.id))
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(10.0)
        .fill(if selected { t.raised } else { t.panel })
        .border(1.0, edge)
        .role("button")
        .label(match &c.machine {
            Some(m) => format!("{}, on {}", spoken(c, s.card.asks(c)), s.machines.name(m)),
            None => spoken(c, s.card.asks(c)),
        })
        .focusable(true).touch(t)
        .on_press(move |s: &mut State| if s.selected.as_deref() == Some(&id) && !s.covered() { s.selected = None } else { data::select_card(s, &id) });
    // Metal says the card is alive (chrome, flowing) or waiting on a person (gold, still).
    let asks = s.card.asks(c);
    match c.status {
        _ if asks => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        Status::Running if c.held => {}
        Status::Running => card = card.child(metal::halo(1.0, 10.0)),
        Status::Gated => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        _ => {}
    }
    // The title and a status in words. What the agent said is in the drawer.
    card = card.child(label(c.title.clone(), 13.0, 500.0, t.text).wrap());
    let mut foot = row().w_full().gap(8.0).center_y();
    let pill_status = if asks { Status::Gated } else { c.status };
    let word = if c.held && !asks { crate::screens::inspector::HELD } else { pill_word(c.status, c.run_status.is_some(), asks) };
    foot = foot.child(pill(word, status_color(pill_status, t), t));
    if let Some(m) = &c.machine {
        let name = s.machines.name(m).to_owned();
        foot = foot.child(machine_mark(&name, &format!("On {name}"), t).key("card-machine"));
    }
    if let Some((number, url)) = &c.pr {
        foot = foot.child(spacer()).child(pr_chip(*number, url.clone(), t));
    }
    if asks {
        let id = c.id.clone();
        let answer = key("Answer", metal::KEY_GOLD, t, Some(move |s: &mut State, _: &mut rune::Tx| data::select_card(s, &id)));
        if c.pr.is_none() {
            foot = foot.child(spacer());
        }
        foot = foot.child(answer.key("review"));
    }
    card.child(foot)
}

/// Which machine a card or a lane lives on, when it is not this Mac.
pub fn machine_mark(text: &str, help: &str, t: &Tokens) -> El {
    row()
        .gap(4.0)
        .center_y()
        .shrink()
        .child(rune::icon(&icons::SERVER, 11.0).color(t.faint))
        .child(label(text.to_owned(), 11.5, 450.0, t.faint).truncate().shrink())
        .help(help.to_owned())
}

/// The card's status in words.
pub fn pill_word(st: Status, has_run: bool, asks: bool) -> &'static str {
    match st {
        _ if asks => "Waiting for input",
        Status::Idle if has_run => "Idle",
        Status::Idle => "Not started",
        Status::Running => "Running",
        Status::Gated => "Waiting for input",
        Status::Failed => "Failed",
        Status::Succeeded => "Done",
    }
}

/// What VoiceOver reads for a card: its title and its state.
pub fn spoken(c: &Card, asks: bool) -> String {
    let state = match c.status {
        _ if asks => "waiting for your answer",
        Status::Idle if c.run_status.is_some() => "idle",
        Status::Idle => "not started",
        Status::Running if c.held => "waiting for a message",
        Status::Running => "running",
        Status::Gated => "waiting for input",
        Status::Failed => "failed",
        Status::Succeeded => "finished",
    };
    format!("{}, {state}", c.title)
}

fn pr_chip(number: u64, url: Option<String>, t: &Tokens) -> El {
    let chip = label(format!("PR #{number}"), 11.0, 500.0, t.dim).px(7.0).py(2.0).radius(9.0).border(1.0, t.line).key("pr-chip");
    match url {
        Some(url) => chip.role("link").label(format!("PR #{number}")).focusable(true).touch(t).on_press(move |s: &mut State, tx: &mut rune::Tx| {
            crate::browser::open_link(s, tx, &url);
        }),
        None => chip,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dragging_highlights_empty_columns_without_interfering_with_clicks() {
        let mut state = State::new();
        crate::fixtures::board(&mut state);
        state.selected = None;
        state.lanes.truncate(2);
        state.lanes[1].cards.clear();
        let target = state.lanes[1].kind.clone();
        let view = |s: &State, _: &mut rune::Cx<State>| board(s, &crate::theme::tokens("bento", true, &[]));
        let mut rt = rune::Runtime::new(state, view, (590.0, 360.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.016);
        assert!(rt.state.board_h > 230.0);
        let (x, y) = rt.find("card-image").unwrap();
        let dest = rt.find("lane-stage-investigation").unwrap();

        rt.pointer_down(x, y);
        rt.pointer_move(x + 24.0, y);
        rt.frame(0.0);
        assert_eq!(rt.state.board_drop_lane, None, "source column is not a target");
        rt.pointer_move(dest.0, dest.1);
        rt.frame(0.0);
        assert_eq!(rt.state.board_drop_lane.as_ref(), Some(&target));
        rt.pointer_up(4.0, dest.1);
        rt.frame(0.0);
        assert_eq!(rt.state.board_drop_lane, None);
        assert_eq!(rt.state.selected, None, "a drag is not a click");

        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.0);
        assert_eq!(rt.state.selected.as_deref(), Some("image"));
    }

    #[test]
    fn a_card_on_another_machine_goes_only_to_a_lane_that_machine_has() {
        let lane = |id: &str, name: &str, machine: Option<&str>, cards: Vec<Card>| Lane { kind: LaneKind::Stage(id.into()), name: name.into(), cards, machine: machine.map(str::to_owned) };
        let mut s = State::new();
        crate::fixtures::board(&mut s);
        s.selected = None;
        let mut card = s.lanes[0].cards[0].clone();
        card.id = "far".into();
        s.local_board = None;
        let theirs = vec![lane("r1", "Build", None, vec![card.clone()]), lane("r2", "review ", None, vec![])];
        s.lanes = vec![lane("l1", "Build", None, vec![]), lane("l2", "Review", None, vec![]), lane("l3", "Only here", None, vec![])];
        crate::model::merge(&mut s.lanes, "m", theirs.clone());
        s.machine_boards.insert("m".into(), crate::placement::RemoteBoard { local: String::new(), project: String::new(), lanes: theirs, profiles: vec![] });
        assert_eq!(data::lane_at_home(&s, "far", &s.lanes[1]), Some(LaneKind::Stage("r2".into())));
        assert_eq!(data::lane_at_home(&s, "far", &s.lanes[2]), None);
        assert_eq!(data::lane_at_home(&s, "far", &lane("r9", "Theirs", Some("other"), vec![])), None);
    }

    #[test]
    fn every_card_says_its_status_in_words() {
        assert_eq!(pill_word(Status::Idle, false, false), "Not started");
        assert_eq!(pill_word(Status::Idle, true, false), "Idle");
        assert_eq!(pill_word(Status::Running, true, false), "Running");
        assert_eq!(pill_word(Status::Running, true, true), "Waiting for input");
        assert_eq!(pill_word(Status::Gated, true, false), "Waiting for input");
        assert_eq!(pill_word(Status::Failed, true, false), "Failed");
        assert_eq!(pill_word(Status::Succeeded, true, false), "Done");
    }
}
