use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTO: u32 = 1;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Msg {
    Hello {
        proto: u32,
        #[serde(rename = "instanceId")]
        instance_id: String,
        #[serde(default)]
        ext_version: String,
        #[serde(default)]
        tools_hash: String,
        #[serde(default)]
        label: String,
        #[serde(default)]
        flavor: String,
        #[serde(default)]
        browser: Value,
        #[serde(default)]
        caps: Value,
    },
    Result {
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        meta: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_hook: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<CallError>,
    },
    Progress {
        id: String,
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extend_ms: Option<u64>,
    },
    Event {
        name: String,
        #[serde(default)]
        data: Value,
    },
    Pong {
        nonce: u64,
    },
    Call {
        id: String,
        session: String,
        tool: String,
        args: Value,
        deadline_ms: u64,
    },
    Cancel {
        id: String,
    },
    ApprovalAnswer {
        id: String,
        decision: String,
    },
    SessionEnd {
        session: String,
    },
    TestConfig {
        auto_approve: Vec<String>,
        approval_timeout_ms: u64,
        ax_probe: bool,
    },
    Ping {
        nonce: u64,
    },
    Chunk {
        cid: u64,
        seq: u32,
        total: u32,
        b64: String,
    },
    Auth {
        proto: u32,
        token: String,
        session: String,
        #[serde(default)]
        client: String,
    },
    Welcome {
        proto: u32,
        #[serde(rename = "instanceId")]
        instance_id: String,
        browser: Value,
        caps: Value,
        ext_version: String,
        tools_hash: String,
    },
    Error {
        code: ErrorCode,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct CallError {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NoBrowser,
    BrowserDisconnected,
    Auth,
    ProtoMismatch,
    SessionInUse,
    VersionMismatch,
    Timeout,
    Cancelled,
    NotStarted,
    BadArgs,
    PermissionDenied,
    Paused,
    BlockedSite,
    RestrictedPage,
    NotInGroup,
    NoSuchTab,
    NoSuchElement,
    StaleRef,
    Obscured,
    TabUnresponsive,
    TabUnloaded,
    NavigationFailed,
    NavigateBeforeunloadBlocked,
    NavigatedDuringAction,
    OriginChanged,
    DialogBlocking,
    ScriptError,
    CspBlocked,
    JsDisabled,
    Unsupported,
    PageZoomShortcutUnsupported,
    Internal,
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPEC_FRAMES: &[&str] = &[
        r#"{"type":"hello","proto":1,"ext_version":"0.1.0","tools_hash":"ab","instanceId":"0123456789abcdef0123456789abcdef","label":"default-release","flavor":"dev","browser":{"name":"FireDragon","version":"13.14","gecko":"161.0"},"caps":{"documentIds":true,"tabGroups":true,"mainWorld":true,"userScripts":"absent","trustedInput":"none","jsEnabled":false,"installType":"development"}}"#,
        r#"{"type":"result","id":"9f3a1c0b2e4d5a61:17","ok":true,"content":[{"type":"text","text":"Clicked"},{"type":"image","data":"AA==","mimeType":"image/jpeg"}],"meta":{"ms":42,"tabId":12},"host_hook":{"save_image":1}}"#,
        r#"{"type":"result","id":"9f3a1c0b2e4d5a61:17","ok":false,"error":{"code":"no_such_element","message":"No element found"}}"#,
        r#"{"type":"progress","id":"9f3a1c0b2e4d5a61:17","kind":"approval","message":"waiting for user approval","extend_ms":120000}"#,
        r#"{"type":"event","name":"stop","data":{"session":"9f3a1c0b2e4d5a61"}}"#,
        r#"{"type":"pong","nonce":7}"#,
        r#"{"type":"call","id":"9f3a1c0b2e4d5a61:17","session":"9f3a1c0b2e4d5a61","tool":"computer","args":{"action":"left_click","ref":"ref_12","tabId":41},"deadline_ms":1765280012345}"#,
        r#"{"type":"cancel","id":"9f3a1c0b2e4d5a61:17"}"#,
        r#"{"type":"approval_answer","id":"9f3a1c0b2e4d5a61:17","decision":"once"}"#,
        r#"{"type":"session_end","session":"9f3a1c0b2e4d5a61"}"#,
        r#"{"type":"test_config","auto_approve":["127.0.0.1","localhost"],"approval_timeout_ms":3000,"ax_probe":true}"#,
        r#"{"type":"ping","nonce":7}"#,
        r#"{"type":"chunk","cid":3,"seq":0,"total":2,"b64":"AA=="}"#,
        r#"{"type":"auth","proto":1,"token":"00112233445566778899aabbccddeeff","session":"9f3a1c0b2e4d5a61","client":"claude-code"}"#,
        r#"{"type":"welcome","proto":1,"instanceId":"x","browser":{},"caps":{},"ext_version":"0.1.0","tools_hash":"ab"}"#,
        r#"{"type":"error","code":"session_in_use"}"#,
    ];

    #[test]
    fn spec_frames_round_trip() {
        for s in SPEC_FRAMES {
            let m: Msg = serde_json::from_str(s).unwrap_or_else(|e| panic!("{s}: {e}"));
            let back: Value = serde_json::to_value(&m).unwrap();
            assert_eq!(back, serde_json::from_str::<Value>(s).unwrap(), "{s}");
        }
    }

    #[test]
    fn error_codes_are_snake_case() {
        assert_eq!(
            serde_json::to_string(&ErrorCode::NavigateBeforeunloadBlocked).unwrap(),
            r#""navigate_beforeunload_blocked""#
        );
        assert_eq!(
            serde_json::to_string(&ErrorCode::PageZoomShortcutUnsupported).unwrap(),
            r#""page_zoom_shortcut_unsupported""#
        );
    }

    #[test]
    fn hello_needs_proto_and_instance_id_only() {
        let m: Msg =
            serde_json::from_str(r#"{"type":"hello","proto":1,"instanceId":"ab"}"#).unwrap();
        assert!(matches!(m, Msg::Hello { proto: 1, .. }));
        assert!(serde_json::from_str::<Msg>(r#"{"type":"hello","proto":1}"#).is_err());
        assert!(serde_json::from_str::<Msg>(r#"{"type":"nope"}"#).is_err());
    }
}
