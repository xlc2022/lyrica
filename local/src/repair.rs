//! Tool calls a small model nearly got right run rather than fail on their
//! shape (extension/src/repair.ts; docs/workspace.md, "Tool-call repair"):
//! a call written into the reply's text (Qwen's XML or Hermes' JSON) that
//! its server didn't parse, a tool named as another harness names it, and
//! an object, array, number or boolean sent as a string.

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
    // Code (fenced blocks and inline spans) is kept aside: a call quoted
    // there is meant as text. One pass from left to right: each search
    // starts where the last one ended, so output a model shaped can't make
    // it rescan (AGENTS.md, "Patterns stay linear on outside text").
    let mut rest = String::new();
    let mut calls = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let tail = &text[at..];
        let Some(next) = tail.find(['`', '<']) else {
            rest.push_str(tail);
            break;
        };
        rest.push_str(&tail[..next]);
        at += next;
        let here = &text[at..];
        if here.starts_with('`') {
            let mark = if here.starts_with("```") { "```" } else { "`" };
            let open = at + mark.len();
            let end = text[open..].find(mark).map(|e| open + e + mark.len()).unwrap_or(text.len());
            rest.push_str(&text[at..end]);
            at = end;
        } else if let Some(body_at) = here.strip_prefix("<tool_call>").map(|_| at + "<tool_call>".len()) {
            let (body, end) = match text[body_at..].find("</tool_call>") {
                Some(e) => (&text[body_at..body_at + e], body_at + e + "</tool_call>".len()),
                None => (&text[body_at..], text.len()),
            };
            if given.contains(&squeezed(body)) {
                return None;
            }
            calls.push(read_call(body)?);
            at = end;
        } else {
            rest.push('<');
            at += 1;
        }
    }
    (!calls.is_empty()).then(|| (calls, rest.trim().to_string()))
}

/// A parameter's value. Qwen writes it on lines of its own: only the newline
/// each side isn't part of it. One written inline is trimmed.
fn parameter_value(text: &str) -> &str {
    match text.strip_prefix("\r\n").or_else(|| text.strip_prefix('\n')) {
        Some(own) => own.strip_suffix("\r\n").or_else(|| own.strip_suffix('\n')).unwrap_or(own),
        None => text.trim(),
    }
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
            let closed = value.trim_end();
            let value = closed.strip_suffix("</parameter>").unwrap_or(value);
            args.insert(key.to_string(), Value::String(parameter_value(value).to_string()));
        }
        return Some((name.to_string(), Value::Object(args)));
    }
    let j: Value = serde_json::from_str(b).ok()?;
    Some((j["name"].as_str()?.to_string(), j.get("arguments").filter(|a| a.is_object())?.clone()))
}

/// `args` with each string whose schema property wants an object, an
/// array, a number or a boolean parsed, when it parses to that. A call
/// written as text in Qwen's XML has only strings.
pub fn parsed_arguments(mut args: Value, parameters: &Value) -> Value {
    let Some(obj) = args.as_object_mut() else { return args };
    for (k, v) in obj.iter_mut() {
        let Some(s) = v.as_str() else { continue };
        let want = parameters["properties"][k]["type"].as_str();
        let fits = |p: &Value| match want {
            Some("array") => p.is_array(),
            Some("object") => p.is_object(),
            Some("integer") => p.is_i64() || p.is_u64(),
            Some("number") => p.is_number(),
            Some("boolean") => p.is_boolean(),
            _ => false,
        };
        // Python's True and False too, as small models write them.
        let s = match (want, s) {
            (Some("boolean"), "True") => "true",
            (Some("boolean"), "False") => "false",
            _ => s,
        };
        if let Some(p) = serde_json::from_str::<Value>(s).ok().filter(fits) {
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
        // Indentation is part of an edit's text.
        let (calls, _) =
            text_calls("<tool_call><function=edit><parameter=new>\n    let x = 1;\n\n</parameter></function></tool_call>", "").unwrap();
        assert_eq!(calls[0].1, json!({ "new": "    let x = 1;\n" }));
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
        // A call written as text has only strings: its numbers and booleans count too.
        let (calls, _) = text_calls(
            "<tool_call><function=read><parameter=path>10</parameter><parameter=from>200</parameter><parameter=to>x</parameter><parameter=whole>True</parameter></function></tool_call>",
            "",
        )
        .unwrap();
        let schema = json!({ "properties": { "path": { "type": "string" }, "from": { "type": "integer" }, "to": { "type": "integer" }, "whole": { "type": "boolean" } } });
        assert_eq!(parsed_arguments(calls[0].1.clone(), &schema), json!({ "path": "10", "from": 200, "to": "x", "whole": true }));
    }
}
