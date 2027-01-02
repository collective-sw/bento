//! Headless fixture scenes for the drawer's tabs. Nothing here reaches a server.

use std::sync::Arc;

use bento_client::{AgentEvent, AgentProfile, SessionChanges, SessionDetail, SessionEvent, MessageRole, RunArtifact, RunStatus, ToolPhase};
use rune::ImageCache;
use serde_json::{Value, json};

use super::{Review, RunPage, Tab, changes};
use crate::data;
use crate::pages::Scene;
use crate::pages::artifacts::{Body, Load};
use crate::state::{Block, State, Transcript};

const DIFF: &str = "diff --git a/CONTRIBUTING.md b/CONTRIBUTING.md
new file mode 100644
--- /dev/null
+++ b/CONTRIBUTING.md
@@ -0,0 +1,9 @@
+# Contributing
+
+Thanks for helping. Before you open a pull request:
+
+1. Run `pnpm install` and `pnpm test`.
+2. Keep each change to one idea, with a test that shows it.
+3. Write the commit message as a sentence about what changed.
+
+Questions go in Discussions, not issues.
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -12,4 +12,5 @@ Bento runs coding agents against sessions on a board.
 ## Development

-See the docs folder.
+See the docs folder, and [CONTRIBUTING.md](CONTRIBUTING.md) before your first
+pull request.
";

const PLAN: &str = "# Contributing guide\n\n## What exists\n\nThe README points at `docs/` and nothing tells a newcomer how to run the tests.\n\n<script>alert('raw html is dropped')</script>\n\n## Plan\n\n1. Add `CONTRIBUTING.md` at the root.\n2. Link it from the README.\n\n## Open questions\n\n- Should it name a code of conduct?\n";

fn tool(name: &str, end: bool, raw: Value) -> AgentEvent {
    let block = &raw["message"]["content"][0];
    let detail = if end { block["content"].clone() } else { block["input"].clone() };
    AgentEvent::Tool { name: name.into(), phase: if end { ToolPhase::End } else { ToolPhase::Start }, detail: Some(detail), raw: Some(raw) }
}

fn call(id: &str, name: &str, input: Value) -> AgentEvent {
    tool(name, false, json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": id, "name": name, "input": input}]}}))
}

fn result(id: &str, content: &str, error: bool) -> AgentEvent {
    tool("tool_result", true, json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": id, "content": content, "is_error": error}]}}))
}

fn msg(role: MessageRole, text: &str) -> AgentEvent {
    AgentEvent::Message { role, text: text.into() }
}

fn artifact(id: &str, path: &str, kind: &str, mime: &str) -> RunArtifact {
    RunArtifact {
        id: id.into(),
        run_id: "run-contributing".into(),
        stage_slug: "investigation".into(),
        stage_name: "Product investigation".into(),
        path: path.into(),
        kind: kind.into(),
        mime: mime.into(),
        size: 1840,
        created_at: "2026-11-27T06:30:54.000Z".into(),
    }
}

fn history() -> Vec<SessionEvent> {
    serde_json::from_value(json!([
        {"id": "h1", "kind": "stage_moved", "fromStageId": null, "toStageId": "investigation", "trigger": "manual", "actorName": "Dana Reyes", "actorEmail": "dana@example.com", "at": "2026-11-27T06:12:03.000Z"},
        {"id": "h2", "kind": "status_changed", "fromStatus": "active", "toStatus": "gated", "trigger": "agent_run", "at": "2026-11-27T06:30:54.000Z"}
    ]))
    .unwrap()
}

/// The gated card, reviewed, with every tab filled.
fn fixture(s: &mut State) {
    crate::fixtures::board(s);
    s.selected = Some("contributing".into());
    s.inspector = rune_kit::shell::PaneState::new(440.0).range(320.0, 760.0);
    let events = [
        msg(MessageRole::User, "Write a CONTRIBUTING guide and link it from the README."),
        call("t1", "Read", json!({"file_path": "CONTRIBUTING.md"})),
        result("t1", "<tool_use_error>File does not exist.</tool_use_error>", true),
        call("t2", "Read", json!({"file_path": "README.md"})),
        result("t2", "# Bento\n\nBento runs coding agents against sessions on a board.\n\n## Development\n\nSee the docs folder.", false),
        call("t3", "Bash", json!({"command": "pnpm test --run", "description": "Run the tests"})),
        result("t3", "Test Files  41 passed (41)\n     Tests  412 passed (412)", false),
        call("t4", "Write", json!({"file_path": "CONTRIBUTING.md", "content": "# Contributing\n..."})),
        result("t4", "File created successfully at: CONTRIBUTING.md", false),
        msg(MessageRole::Assistant, "The guide is in `CONTRIBUTING.md`, linked from the README. Two open questions are in the write-up."),
    ];
    s.transcript = Transcript {
        session: "contributing".into(),
        blocks: vec![Block { agent: "Product Manager".into(), status: RunStatus::Succeeded, continues: false, entries: data::entries(&events) }],
        ..Transcript::default()
    };
    let detail: SessionDetail = serde_json::from_value(json!({
        "id": "contributing", "projectId": "bento", "title": "Add a CONTRIBUTING guide", "status": "gated",
        "currentStageId": "investigation", "branchName": "feature/add-a-contributing-guide-6999e2e6",
        "runs": [
            {"id": "run-contributing", "sessionId": "contributing", "agentProfileId": "pm", "status": "succeeded", "costUsd": "0.31", "queuedAt": "2026-11-27T06:12:04.000Z"},
            {"id": "run-first", "sessionId": "contributing", "agentProfileId": "pm", "status": "failed", "error": "The model provider returned 529 Overloaded.", "queuedAt": "2026-11-27T06:02:00.000Z"}
        ]
    }))
    .unwrap();
    let profiles: Vec<AgentProfile> = serde_json::from_value(json!([{"id": "pm", "name": "Product Manager", "cli": "claude-code", "model": "claude-sonnet-5"}])).unwrap();
    let changes: SessionChanges = serde_json::from_value(json!({"branch": "feature/add-a-contributing-guide-6999e2e6", "repositories": [{
        "name": "bento", "branch": "feature/add-a-contributing-guide-6999e2e6", "diff": DIFF, "truncated": false,
        "files": [{"path": "CONTRIBUTING.md", "additions": 9, "deletions": 0}, {"path": "README.md", "additions": 2, "deletions": 1}]
    }]}))
    .unwrap();
    let mut r = Review { session: "contributing".into(), ..Review::default() };
    changes::show(&mut r.diff, &changes);
    r.detail = Some(detail);
    r.profiles = profiles;
    r.history = Load::Ready(history());
    r.changes = Load::Ready(changes);
    r.artifacts = Load::Ready(vec![
        artifact("a-plan", "docs/bento/product-investigation.md", "markdown", "text/markdown"),
        artifact("a-shot", "artifacts/readme-before.png", "image", "image/png"),
        artifact("a-mock", "artifacts/contributing-page.html", "html", "text/html"),
        artifact("a-svg", "artifacts/flow.svg", "file", "image/svg+xml"),
        artifact("a-old", "docs/bento/product-investigation.md", "markdown", "text/markdown"),
    ]);
    r.tokens = 48_211;
    r.pages = vec![RunPage::new("run-contributing", Some(213), 212, events.to_vec(), Vec::new())];
    r.open.insert("tools-0-1".into());
    r.open.insert("tools-0-1-0".into());
    s.review = r;
}

fn offered_theme(s: &mut State, text: &str) {
    tab(s, Tab::Artifacts);
    if let Load::Ready(list) = &mut s.review.artifacts {
        list.insert(0, artifact("a-theme", "artifacts/rings.bentotheme.json", "theme", "application/json"));
    }
    s.review.reading = Some("a-theme".into());
    s.review.body = Some(("a-theme".into(), Load::Ready(Body::Text(text.into()))));
}

fn tab(s: &mut State, tab: Tab) {
    fixture(s);
    s.review.tab = tab;
}

/// A command as Codex's app server sends it: named after the command, its item under `params`.
fn codex(id: &str, command: &str, output: Option<&str>, exit: i64) -> AgentEvent {
    let end = output.is_some();
    let item = json!({"type": "commandExecution", "id": id, "command": command, "status": if end { "completed" } else { "inProgress" }, "aggregatedOutput": output, "exitCode": output.map(|_| exit)});
    AgentEvent::Tool {
        name: command.into(),
        phase: if end { ToolPhase::End } else { ToolPhase::Start },
        detail: Some(item["status"].clone()),
        raw: Some(json!({"method": if end { "item/completed" } else { "item/started" }, "params": {"item": item}})),
    }
}

fn codex_commands(s: &mut State) {
    fixture(s);
    let commands = [
        ("c1", "/bin/zsh -lc \"sed -n '20,65p' src/i18n.md; sed -n '1,115p' src/components/EmailPreviewCard.tsx\"", "export function EmailPreviewCard() {}", 0),
        ("c2", "/bin/zsh -lc 'mkdir -p src/messages\npython3 - <<PY\nimport json\nfrom pathlib import Path\nroot = Path(\"src/messages\")\nprint(json.dumps({\"languageMenu\": \"Choose language\"}))\nPY'", "{\"languageMenu\": \"Choose language\"}", 0),
        ("c3", "/bin/zsh -lc 'pnpm typecheck'", "src/messages/es.ts(4,3): error TS2322", 2),
    ];
    let mut events = vec![
        msg(MessageRole::User, "Move the Spanish copy into locale files."),
        msg(MessageRole::Assistant, "The previews still hold inline Spanish strings. I'm moving those into the same locale files."),
    ];
    for (id, command, output, exit) in commands {
        events.push(codex(id, command, None, exit));
        events.push(codex(id, command, Some(output), exit));
    }
    if let Some(b) = s.transcript.blocks.first_mut() {
        b.agent = "Codex".into();
        b.entries = data::entries(&events);
    }
    s.review.pages = vec![RunPage::new("run-contributing", Some(1), 0, events, Vec::new())];
    s.review.open.clear();
}

pub const SCENES: &[Scene] = &[
    ("drawer", fixture),
    ("drawer/codex-commands", codex_commands),
    ("drawer/codex-commands-open", |s| {
        codex_commands(s);
        s.review.open.insert("tools-0-2".into());
        s.review.open.insert("tools-0-2-1".into());
    }),
    ("drawer/media", |s| {
        fixture(s);
        let turn = crate::media::scenes::turn(s);
        if let Some(b) = s.transcript.blocks.first_mut() {
            b.entries = data::entries(&turn);
        }
        s.review.pages = vec![RunPage::new("run-contributing", Some(1), 0, turn, Vec::new())];
    }),
    ("drawer/attached", |s| {
        fixture(s);
        crate::attach::fixture(s, crate::attach::Target::Card);
    }),
    ("drawer/changes", |s| tab(s, Tab::Changes)),
    ("drawer/artifacts", |s| tab(s, Tab::Artifacts)),
    ("drawer/artifact", |s| {
        tab(s, Tab::Artifacts);
        s.review.reading = Some("a-plan".into());
        s.review.body = Some(("a-plan".into(), Load::Ready(Body::Text(PLAN.into()))));
    }),
    ("drawer/artifact-theme", |s| offered_theme(s, &crate::theme::guide::shader_example())),
    ("drawer/artifact-theme-style", |s| offered_theme(s, &crate::theme::guide::style_example())),
    ("drawer/artifact-theme-broken", |s| {
        offered_theme(s, r##"{"name":"Ember","about":"Coals under ash","colors":{"dark":{"bg":"#1a1110","accent":"orange"},"light":{"bg":"#f6efe9","accent":"#c2410c"}},"scene":{"kind":"shader","source":"fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {\n  return bento_colour(0) * uv.x;\n}"}}"##)
    }),
    ("drawer/artifact-image", |s| {
        tab(s, Tab::Artifacts);
        s.review.reading = Some("a-shot".into());
        let (w, h) = (360u32, 220u32);
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                rgba.extend_from_slice(&[(x * 255 / w) as u8, 0x8a, (y * 255 / h) as u8, 0xff]);
            }
        }
        let cache = ImageCache::new(Arc::new(|| {}));
        let img = cache.rgba(w, h, rgba);
        let _ = img.wait();
        s.review.body = Some(("a-shot".into(), Load::Ready(Body::Image(img))));
        s.review.images = Some(cache);
    }),
    ("drawer/artifact-html", |s| {
        tab(s, Tab::Artifacts);
        s.review.reading = Some("a-mock".into());
    }),
    ("drawer/details", |s| tab(s, Tab::Details)),
    ("drawer/working", |s| {
        crate::fixtures::board(s);
        // The live run has used tools and says nothing yet: the agent is working, no draft.
        s.transcript.draft.clear();
        s.review = Review { session: "webhooks".into(), changes: Load::Ready(SessionChanges { branch: None, repositories: Vec::new() }), ..Review::default() };
    }),
    ("drawer/empty-changes", |s| {
        tab(s, Tab::Changes);
        s.review.changes = Load::Ready(SessionChanges { branch: None, repositories: Vec::new() });
    }),
];
