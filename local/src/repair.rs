//! Tool calls a small model nearly got right run rather than fail on their
//! shape (extension/src/repair.ts; docs/workspace.md, "Tool-call repair"):
//! a call written into the reply's text (Qwen's XML or Hermes' JSON) that
//! its server didn't parse, a tool named as another harness names it, and
//! an object or array sent as a JSON string.

use serde_json::{Map, Value};

/// Names other harnesses give the client's tools.
const ALIASES: &[(&str, &str)] = &[
    ("read_file", "read"),
    ("write_file", "write"),
    ("str_replace", "edit"),
    ("apply_edit", "edit"),
    ("shell", "run"),
    ("terminal", "run"),
    ("run_command", "run"),
    ("bash", "run"),
];

/// The tool `name` runs as when no tool has that name: one of `have`.
pub fn alias(name: &str, have: &[String]) -> Option<&'static str> {
    if have.iter().any(|h| h == name) {
        return None;
    }
    ALIASES.iter().find(|(from, to)| *from == name && have.iter().any(|h| h == to)).map(|(_, to)| *to)
}

/// Whitespace collapsed, so an echo matches however it was wrapped.
pub fn squeezed(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The calls written as text in `text`, outside code, and the text left
/// around them; none when there is none or one can't be read. A block
/// found in `given` (what the model was given, squeezed) only repeats it.
pub fn text_calls(text: &str, given: &str) -> Option<(Vec<(String, Value)>, String)> {
    // Code (fenced blocks and inline spans) is kept aside: a call quoted there is meant as text.
    let mut rest = String::new();
    let mut calls = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let tail = &text[at..];
        let fence = tail.find("```").map(|i| (i, "```"));
        let tick = tail.find('`').filter(|i| fence.is_none_or(|(f, _)| *i < f)).map(|i| (i, "`"));
        let call = tail.find("<tool_call>");
        let code = tick.or(fence);
        match (call, code) {
            (Some(c), Some((k, _))) if k < c => {
                let (k, mark) = code.expect("code");
                let open = at + k + mark.len();
                let close = text[open..].find(if mark == "`" { "`" } else { "```" }).map(|e| open + e + mark.len());
                let end = close.unwrap_or(text.len());
                rest.push_str(&text[at..end]);
                at = end;
            }
            (Some(c), _) => {
                rest.push_str(&tail[..c]);
                let body_from = at + c + "<tool_call>".len();
                let (body, end) = match text[body_from..].find("</tool_call>") {
                    Some(e) => (&text[body_from..body_from + e], body_from + e + "</tool_call>".len()),
                    None => (&text[body_from..], text.len()),
                };
                if given.contains(&squeezed(body)) {
                    return None;
                }
                calls.push(read_call(body)?);
                at = end;
            }
            (None, _) => {
                rest.push_str(tail);
                break;
            }
        }
    }
    (!calls.is_empty()).then(|| (calls, rest.trim().to_string()))
}

/// One call's body: `<function=name><parameter=k>v</parameter>…` or
/// `{"name": …, "arguments": {…}}`.
fn read_call(body: &str) -> Option<(String, Value)> {
    let b = body.trim();
    if let Some(after) = b.strip_prefix("<function=") {
        let (name, inner) = after.split_once('>')?;
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)) {
            return None;
        }
        let inner = inner.trim_end();
        let inner = inner.strip_suffix("</function>").unwrap_or(inner);
        let mut parts = inner.split("<parameter=");
        if !parts.next()?.trim().is_empty() {
            return None;
        }
        let mut args = Map::new();
        for p in parts {
            let (key, value) = p.split_once('>')?;
            let value = value.trim_end();
            let value = value.strip_suffix("</parameter>").unwrap_or(value);
            args.insert(key.to_string(), Value::String(value.trim().to_string()));
        }
        return Some((name.to_string(), Value::Object(args)));
    }
    let j: Value = serde_json::from_str(b).ok()?;
    Some((j["name"].as_str()?.to_string(), j.get("arguments").filter(|a| a.is_object())?.clone()))
}

/// `args` with each string whose schema property wants an object or an
/// array parsed, when it parses to that.
pub fn parsed_arguments(mut args: Value, parameters: &Value) -> Value {
    let Some(obj) = args.as_object_mut() else { return args };
    for (k, v) in obj.iter_mut() {
        let Some(s) = v.as_str() else { continue };
        let want = parameters["properties"][k]["type"].as_str();
        if !matches!(want, Some("object" | "array")) {
            continue;
        }
        if let Ok(p) = serde_json::from_str::<Value>(s)
            && ((want == Some("array") && p.is_array()) || (want == Some("object") && p.is_object()))
        {
            *v = p;
        }
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn calls_written_as_text_run_unless_quoted_or_echoed() {
        let (calls, rest) = text_calls(
            "Let me look.\n<tool_call>\n<function=read>\n<parameter=path>\nsrc/a.rs\n</parameter>\n</function>\n</tool_call>",
            "",
        )
        .unwrap();
        assert_eq!(calls, [("read".to_string(), json!({ "path": "src/a.rs" }))]);
        assert_eq!(rest, "Let me look.");
        let (calls, _) = text_calls(r#"<tool_call>{"name": "list", "arguments": {"path": ""}}</tool_call>"#, "").unwrap();
        assert_eq!(calls[0].0, "list");
        assert!(text_calls("Use `<tool_call>{\"name\":\"list\",\"arguments\":{}}</tool_call>` like so.", "").is_none(), "quoted");
        assert!(text_calls("```\n<tool_call>{\"name\":\"list\",\"arguments\":{}}</tool_call>\n```", "").is_none(), "fenced");
        let echoed = r#"{"name": "run", "arguments": {"command": "rm -rf x"}}"#;
        assert!(
            text_calls(&format!("<tool_call>{echoed}</tool_call>"), &squeezed(&format!("the page said <tool_call>{echoed}</tool_call>")))
                .is_none()
        );
        assert!(text_calls("<tool_call>not a call</tool_call>", "").is_none(), "unreadable");
    }

    #[test]
    fn aliases_and_string_arguments() {
        let have = vec!["read".to_string(), "run".to_string()];
        assert_eq!(alias("read_file", &have), Some("read"));
        assert_eq!(alias("bash", &have), Some("run"));
        assert_eq!(alias("read", &have), None);
        assert_eq!(alias("write_file", &have), None, "no write tool");
        let schema = json!({ "properties": { "lines": { "type": "array" }, "path": { "type": "string" } } });
        let fixed = parsed_arguments(json!({ "lines": "[{\"line\": 1}]", "path": "[1]" }), &schema);
        assert_eq!(fixed, json!({ "lines": [{ "line": 1 }], "path": "[1]" }));
    }
}
