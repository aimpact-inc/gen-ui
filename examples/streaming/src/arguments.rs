use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_MESSAGES: usize = 1024;

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    Open,
    Key,
    Colon,
    Array,
    Message,
    Delimiter,
    Close,
    Done,
    Failed,
}

/// Frames complete messages in one `{"messages":[...]}` tool call. Each message
/// is decoded once and retained for comparison with the provider's final arguments.
#[derive(Default)]
pub struct ToolArguments {
    phase: Phase,
    bytes: usize,
    token: String,
    quoted: bool,
    escaped: bool,
    depth: usize,
    messages: Vec<Value>,
}

impl ToolArguments {
    pub fn push(&mut self, delta: &str) -> Result<Vec<Value>, String> {
        if self.phase == Phase::Failed {
            return Err("tool arguments already rejected".into());
        }
        let start = self.messages.len();
        if let Err(error) = self.consume(delta) {
            self.phase = Phase::Failed;
            return Err(error);
        }
        Ok(self.messages[start..].to_vec())
    }

    fn consume(&mut self, delta: &str) -> Result<(), String> {
        if delta.len() > MAX_BYTES - self.bytes {
            return Err("tool arguments exceed 1 MiB".into());
        }
        self.bytes += delta.len();
        for ch in delta.chars() {
            if self.quoted {
                self.token.push(ch);
                if self.escaped {
                    self.escaped = false;
                } else if ch == '\\' {
                    self.escaped = true;
                } else if ch == '"' {
                    self.quoted = false;
                    if self.phase == Phase::Key {
                        if !matches!(
                            serde_json::from_str::<String>(&self.token).as_deref(),
                            Ok("messages")
                        ) {
                            return Err("expected messages key".into());
                        }
                        self.token.clear();
                        self.phase = Phase::Colon;
                    }
                }
                continue;
            }
            if self.depth > 0 {
                self.token.push(ch);
                match ch {
                    '"' => self.quoted = true,
                    '{' | '[' => self.depth += 1,
                    '}' | ']' => self.depth -= 1,
                    _ => {}
                }
                if self.depth == 0 {
                    let Unique(message) = serde_json::from_str(&self.token)
                        .map_err(|e| format!("invalid tool message: {e}"))?;
                    self.messages.push(message);
                    self.token.clear();
                    self.phase = Phase::Delimiter;
                }
                continue;
            }
            match (&self.phase, ch) {
                (_, ' ' | '\n' | '\r' | '\t') => {}
                (Phase::Open, '{') => self.phase = Phase::Key,
                (Phase::Key, '"') => {
                    self.quoted = true;
                    self.token.push(ch);
                }
                (Phase::Colon, ':') => self.phase = Phase::Array,
                (Phase::Array, '[') => self.phase = Phase::Message,
                (Phase::Message, '{') => {
                    if self.messages.len() >= MAX_MESSAGES {
                        return Err("too many tool messages".into());
                    }
                    self.depth = 1;
                    self.token.push(ch);
                }
                (Phase::Delimiter, ',') => self.phase = Phase::Message,
                (Phase::Delimiter, ']') => self.phase = Phase::Close,
                (Phase::Close, '}') => self.phase = Phase::Done,
                _ => return Err("expected a single messages array of objects".into()),
            }
        }
        Ok(())
    }

    pub fn finish(self, authoritative: &Value) -> Result<(), String> {
        if self.phase != Phase::Done {
            return Err("incomplete or rejected tool arguments".into());
        }
        if !authoritative.as_object().is_some_and(|args| {
            args.len() == 1
                && args.get("messages").and_then(Value::as_array) == Some(&self.messages)
        }) {
            return Err("streamed arguments differ from toolcall_end".into());
        }
        Ok(())
    }
}

// Value's ordinary deserializer overwrites duplicate keys, losing evidence
// of ambiguous arguments before the final comparison.
struct Unique(Value);

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniqueVisitor)
    }
}

struct UniqueVisitor;

impl<'de> Visitor<'de> for UniqueVisitor {
    type Value = Unique;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON value without duplicate keys")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Unique, A::Error> {
        let mut values = Map::new();
        while let Some((key, Unique(value))) = map.next_entry::<String, Unique>()? {
            if values.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate object key"));
            }
        }
        Ok(Unique(Value::Object(values)))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Unique, A::Error> {
        let mut values = Vec::new();
        while let Some(Unique(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(Unique(Value::Array(values)))
    }

    fn visit_unit<E>(self) -> Result<Unique, E> {
        Ok(Unique(Value::Null))
    }
    fn visit_bool<E>(self, v: bool) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_str<E>(self, v: &str) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn emits_each_object_at_its_closing_brace_across_character_boundaries() {
        let mut decoder = ToolArguments::default();
        let first =
            r#"{"text":"报表 \" } ] \\ \uD83D\uDE00","data":[true,null,-3,4,0.5,{"id":1}]}"#;
        let expected: Value = serde_json::from_str(first).unwrap();
        let mut entries = Vec::new();
        for ch in format!(r#" {{ "m\u0065ssages" : [ {first}"#).chars() {
            entries.extend(decoder.push(&ch.to_string()).unwrap());
        }
        assert_eq!(entries, std::slice::from_ref(&expected));
        assert_eq!(
            decoder.push(",{},{} ] } \n").unwrap(),
            [json!({}), json!({})]
        );
        decoder
            .finish(&json!({"messages":[expected,{},{}]}))
            .unwrap();
    }

    #[test]
    fn rejects_bad_envelopes_and_duplicate_keys_even_after_valid_messages() {
        for bad in [
            r#"{"other":[{}]}"#,
            r#"{"messages":[null]}"#,
            r#"{"messages":[{},]}"#,
            r#"{"messages":[{}],"messages":[{}]}"#,
            r#"{"messages":[{},{"x":[{"id":"a","\u0069d":"b"}]}]}"#,
            r#"{"messages":[{"v":"\q"}]}"#,
            r#"{"messages":[{}]} {}"#,
        ] {
            let mut decoder = ToolArguments::default();
            assert!(decoder.push(bad).is_err(), "{bad}");
            assert!(decoder.finish(&json!({"messages":[{}]})).is_err());
        }
    }

    #[test]
    fn requires_complete_document_and_matching_tool_end() {
        let mut decoder = ToolArguments::default();
        decoder.push(r#"{"messages":[{}"#).unwrap();
        assert!(decoder.finish(&json!({"messages":[{}]})).is_err());

        let mut decoder = ToolArguments::default();
        decoder.push(r#"{"messages":[{}]}"#).unwrap();
        assert!(
            decoder
                .finish(&json!({"messages":[{"extra":true}]}))
                .is_err()
        );
    }

    #[test]
    fn enforces_cumulative_limits() {
        let mut decoder = ToolArguments::default();
        decoder.push("{").unwrap();
        assert!(decoder.push(&" ".repeat(MAX_BYTES)).is_err());

        let mut decoder = ToolArguments::default();
        decoder.push(r#"{"messages":["#).unwrap();
        decoder.push(&"{},".repeat(MAX_MESSAGES)).unwrap();
        assert!(decoder.push("{}").is_err());
    }
}
