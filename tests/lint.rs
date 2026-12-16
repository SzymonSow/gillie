use gillie::mcp::TOOLS_JSON;
use serde_json::Value;

fn prop_names_ok(schema: &Value, path: &str, errs: &mut Vec<String>) {
    match schema {
        Value::Object(o) => {
            if let Some(Value::Object(props)) = o.get("properties") {
                for k in props.keys() {
                    let ok = (1..=64).contains(&k.len())
                        && k.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
                    if !ok {
                        errs.push(format!("{path}: property name {k:?}"));
                    }
                }
            }
            for (k, v) in o {
                prop_names_ok(v, &format!("{path}.{k}"), errs);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| prop_names_ok(v, path, errs)),
        _ => {}
    }
}

fn timeout_ok(t: &Value) -> bool {
    let ms = |k: &str| t.get(k).and_then(Value::as_u64);
    let base = matches!((ms("default_ms"), ms("max_ms")), (Some(d), Some(m)) if d > 0 && d <= m);
    let keys = t.as_object().is_some_and(|o| {
        o.keys().all(|k| {
            [
                "default_ms",
                "max_ms",
                "arg",
                "arg_scale_ms",
                "grace_ms",
                "per_char_ms",
                "by_action",
            ]
            .contains(&k.as_str())
        })
    });
    let subs = t.get("by_action").is_none_or(|b| {
        b.as_object().is_some_and(|b| {
            b.values().all(|s| {
                let mut merged = t.as_object().unwrap().clone();
                merged.remove("by_action");
                merged.extend(s.as_object().cloned().unwrap_or_default());
                s.get("by_action").is_none() && timeout_ok(&Value::Object(merged))
            })
        })
    });
    let arg_ok = t.get("arg").is_none_or(Value::is_string)
        && (t.get("per_char_ms").is_none() || t.get("arg").is_some())
        && ["arg_scale_ms", "grace_ms", "per_char_ms"]
            .iter()
            .all(|k| t.get(*k).is_none_or(Value::is_u64));
    base && keys && subs && arg_ok
}

fn readonly_ok(r: &Value) -> bool {
    let list = |v: Option<&Value>| {
        v.is_none_or(|l| l.as_array().is_some_and(|l| l.iter().all(Value::is_string)))
    };
    r.is_boolean()
        || r.as_object().is_some_and(|o| {
            !o.is_empty()
                && o.keys().all(|k| k == "unless" || k == "action_in")
                && list(o.get("unless"))
                && list(o.get("action_in"))
        })
}

fn permission_ok(p: &Value) -> bool {
    p.is_string()
        || p.get("by_action")
            .and_then(Value::as_object)
            .is_some_and(|b| p.as_object().unwrap().len() == 1 && b.values().all(Value::is_string))
}

// a CRLF checkout changes the tools hash, so the binary refuses the published add-on (issue #1)
#[test]
fn embedded_tools_json_has_lf_line_endings() {
    assert!(
        !TOOLS_JSON.contains('\r'),
        "tools.json was checked out with CRLF"
    );
}

#[test]
fn tools_json_follows_claude_code_schema_rules() {
    let v: Value = serde_json::from_str(TOOLS_JSON).expect("tools.json parses");
    let tools = v["tools"].as_array().expect("tools array");
    assert!(!tools.is_empty());
    // Claude Code cuts longer server instructions (seen as "… [truncated]")
    let n = v["instructions"]
        .as_str()
        .expect("instructions")
        .chars()
        .count();
    assert!(
        n <= 2048,
        "instructions are {n} chars; keep them within 2048"
    );
    let mut errs = vec![];
    let mut names = std::collections::HashSet::new();
    for t in tools {
        let name = t["name"].as_str().unwrap_or("");
        if !names.insert(name) {
            errs.push(format!("duplicate tool {name:?}"));
        }
        if !(1..=64).contains(&name.len())
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            errs.push(format!("tool name {name:?}"));
        }
        if !t["description"].is_string() {
            errs.push(format!("{name}: description"));
        }
        let s = &t["inputSchema"];
        if s["type"] != "object" {
            errs.push(format!("{name}: root type must be object"));
        }
        for k in ["anyOf", "oneOf", "allOf"] {
            if s.get(k).is_some() {
                errs.push(format!("{name}: root {k}"));
            }
        }
        prop_names_ok(s, name, &mut errs);
        let m = &t["_meta"];
        if !timeout_ok(&m["gillie/timeout"]) {
            errs.push(format!("{name}: gillie/timeout {}", m["gillie/timeout"]));
        }
        if !readonly_ok(&m["gillie/readonly"]) {
            errs.push(format!("{name}: gillie/readonly {}", m["gillie/readonly"]));
        }
        if !permission_ok(&m["gillie/permission"]) {
            errs.push(format!(
                "{name}: gillie/permission {}",
                m["gillie/permission"]
            ));
        }
        if !m["anthropic/maxResultSizeChars"].is_u64() {
            errs.push(format!("{name}: anthropic/maxResultSizeChars"));
        }
    }
    assert!(errs.is_empty(), "tools.json lint:\n{}", errs.join("\n"));
}

#[test]
fn lint_rejects_bad_rules() {
    assert!(timeout_ok(
        &serde_json::json!({"default_ms": 10000, "max_ms": 120000, "arg": "text", "per_char_ms": 20})
    ));
    assert!(timeout_ok(
        &serde_json::json!({"default_ms": 10000, "max_ms": 10000, "by_action": {"wait": {"default_ms": 5000, "max_ms": 15000, "arg": "duration", "arg_scale_ms": 1000, "grace_ms": 5000}}})
    ));
    assert!(!timeout_ok(
        &serde_json::json!({"default_ms": 1, "max_ms": 2, "per_char_ms": 20})
    ));
    assert!(!timeout_ok(&serde_json::json!({"default_ms": 10000})));
    assert!(!timeout_ok(
        &serde_json::json!({"default_ms": 10000, "max_ms": 5000})
    ));
    assert!(!timeout_ok(
        &serde_json::json!({"default_ms": 1, "max_ms": 2, "typo": 1})
    ));
    assert!(readonly_ok(
        &serde_json::json!({"action_in": ["screenshot"], "unless": ["save_to_disk"]})
    ));
    assert!(!readonly_ok(&serde_json::json!({})));
    assert!(!readonly_ok(&serde_json::json!("yes")));
    assert!(permission_ok(
        &serde_json::json!({"by_action": {"left_click": "click"}})
    ));
    assert!(!permission_ok(&serde_json::json!(null)));
}
