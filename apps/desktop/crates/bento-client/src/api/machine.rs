//! `GET /api/machine`: the computer a local server runs on, for the Server
//! page. A server started with `bento serve --remote` answers it only with
//! its access token.

use serde::Deserialize;

use crate::client::Client;
use crate::error::Result;

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMigrations {
    pub applied: u32,
    pub known: u32,
    #[serde(default)]
    pub latest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAgent {
    pub cli: String,
    pub label: String,
    /// None when the sandbox could not be asked.
    #[serde(default)]
    pub installed: Option<bool>,
    /// None when the server could not tell, which is not "signed out".
    #[serde(default)]
    pub signed_in: Option<bool>,
    /// What is missing when `signed_in` is false: "login", "key" or "sharing".
    #[serde(default)]
    pub needs: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
}

impl MachineAgent {
    /// Why a run of this agent would not start on the machine named `name`, for want of a sign in.
    pub fn sign_in_refusal(&self, name: &str) -> Option<String> {
        // Older servers answered false for every agent they did not check.
        let unchecked = self.needs.is_none()
            && matches!(self.detail.as_deref(), Some("Configuration found; sign-in unverified" | "Not configured"));
        if self.signed_in != Some(false) || unchecked {
            return None;
        }
        let label = &self.label;
        Some(match self.needs.as_deref() {
            Some("key") => format!("{label} needs an API key on {name}."),
            Some("sharing") => format!("{label} cannot use the logins on {name}. Restart Bento there with --share-agent-auth."),
            _ => format!("{label} is not signed in on {name}. Sign in there, then try again."),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineInfo {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub migrations: Option<MachineMigrations>,
    pub hostname: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default)]
    pub sandbox_driver: String,
    #[serde(default)]
    pub remote_access: bool,
    /// It holds a GitHub token, so it can open pull requests. None on a server too old to say.
    #[serde(default)]
    pub can_publish: Option<bool>,
    #[serde(default)]
    pub data_dir_free_bytes: Option<u64>,
    #[serde(default)]
    pub agents: Vec<MachineAgent>,
}

impl MachineInfo {
    /// Agents installed and signed in, by label.
    pub fn ready_agents(&self) -> Vec<&str> {
        self.agents.iter().filter(|a| a.installed == Some(true) && a.signed_in == Some(true)).map(|a| a.label.as_str()).collect()
    }
}

impl Client {
    pub fn machine_info(&self) -> Result<MachineInfo> {
        self.get("/api/machine")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_machine_reads_with_its_agents() {
        let info: MachineInfo = serde_json::from_str(
            r#"{"version":"v0.9.1","migrations":{"applied":89,"known":89,"latest":"0088_project_sessions"},"hostname":"devbox","platform":"linux","arch":"x64","sandboxDriver":"docker","mode":"local","remoteAccess":true,"dataDirFreeBytes":53000000000,
               "agents":[{"cli":"claude-code","label":"Claude Code","installed":true,"signedIn":true,"detail":"Ready to share"},{"cli":"codex","label":"Codex CLI","installed":true,"signedIn":false},{"cli":"pi","label":"pi","installed":null,"signedIn":null}]}"#,
        )
        .unwrap();
        assert_eq!(info.hostname, "devbox");
        assert_eq!(info.migrations.as_ref().map(|m| m.applied), Some(89));
        assert_eq!(info.ready_agents(), ["Claude Code"]);
        assert_eq!(info.agents[2].installed, None);
        assert_eq!(info.agents[2].sign_in_refusal("devbox"), None);
    }

    #[test]
    fn an_agent_is_refused_only_when_it_is_known_to_be_signed_out() {
        let refusal = |json: &str| serde_json::from_str::<MachineAgent>(json).unwrap().sign_in_refusal("devbox");
        assert_eq!(refusal(r#"{"cli":"codex","label":"Codex CLI","signedIn":true,"needs":null}"#), None);
        assert_eq!(refusal(r#"{"cli":"muse","label":"Muse Code","signedIn":null,"needs":null}"#), None);
        assert_eq!(
            refusal(r#"{"cli":"codex","label":"Codex CLI","signedIn":false,"needs":"login"}"#).as_deref(),
            Some("Codex CLI is not signed in on devbox. Sign in there, then try again.")
        );
        assert_eq!(refusal(r#"{"cli":"dsh","label":"dsh","signedIn":false,"needs":"key"}"#).as_deref(), Some("dsh needs an API key on devbox."));
        assert!(refusal(r#"{"cli":"codex","label":"Codex CLI","signedIn":false,"needs":"sharing"}"#).unwrap().contains("--share-agent-auth"));
        // An older server's answer for an agent it never checked, and for one it did.
        assert_eq!(refusal(r#"{"cli":"codex","label":"Codex CLI","signedIn":false,"detail":"Configuration found; sign-in unverified"}"#), None);
        assert!(refusal(r#"{"cli":"claude-code","label":"Claude Code","signedIn":false,"detail":"Sign in again or set an API key"}"#).is_some());
    }
}
