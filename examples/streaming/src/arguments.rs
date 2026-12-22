use serde_json::{Map, Value};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_MESSAGES: usize = 1024;
// serde_json's default 127 nested containers per message, plus the tool object and array.
const MAX_DEPTH: usize = 127 + 2;

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    Open,
    First,
    Key,
    Colon,
    Value,
    Delimiter,
    Done,
    Failed,
}

#[derive(Debug, PartialEq)]
pub struct NarrativeEvent {
    pub message_index: usize,
    pub surface_id: String,
    pub component_id: String,
    pub text: String,
    pub closed: bool,
}

struct Frame {
    value: Value,
    key: String,
}

/// Frames messages in one `{"messages":[...]}` tool call. Each open container
/// retains its completed members, so only already decoded IDs can select a text target.
#[derive(Default)]
pub struct ToolArguments {
    phase: Phase,
    bytes: usize,
    token: String,
    quoted: bool,
    escape: Escape,
    stack: Vec<Frame>,
    messages: Vec<Value>,
    active: Option<NarrativeEvent>,
    events: Vec<NarrativeEvent>,
}

impl ToolArguments {
    pub fn push(&mut self, delta: &str) -> Result<Vec<Value>, String> {
        self.events.clear();
        if self.phase == Phase::Failed {
            return Err("tool arguments already rejected".into());
        }
        let start = self.messages.len();
        if let Err(error) = self.consume(delta) {
            self.phase = Phase::Failed;
            self.events.clear();
            return Err(error);
        }
        if let Some(active) = &mut self.active
            && !active.text.is_empty()
        {
            self.events.push(NarrativeEvent {
                message_index: active.message_index,
                surface_id: active.surface_id.clone(),
                component_id: active.component_id.clone(),
                text: std::mem::take(&mut active.text),
                closed: false,
            });
        }
        Ok(self.messages[start..].to_vec())
    }

    /// Drains only the most recent successful push. Closed events may carry empty text.
    pub fn take_narrative_events(&mut self) -> Vec<NarrativeEvent> {
        std::mem::take(&mut self.events)
    }

    fn target(&self) -> Option<NarrativeEvent> {
        let [_, _, message, update, entries, component] = self.stack.as_slice() else {
            return None;
        };
        if message.key != "updateComponents"
            || update.key != "components"
            || !entries.value.is_array()
            || component.key != "text"
            || component.value.get("component")? != "Narrative"
        {
            return None;
        }
        let surface = update.value.get("surfaceId")?.as_str()?;
        let id = component.value.get("id")?.as_str()?;
        (!surface.is_empty() && !id.is_empty()).then(|| NarrativeEvent {
            message_index: self.messages.len(),
            surface_id: surface.to_owned(),
            component_id: id.to_owned(),
            text: String::new(),
            closed: false,
        })
    }

    fn consume(&mut self, delta: &str) -> Result<(), String> {
        if delta.len() > MAX_BYTES - self.bytes {
            return Err("tool arguments exceed 1 MiB".into());
        }
        self.bytes += delta.len();
        for ch in delta.chars() {
            if self.quoted {
                if ch == '"' && self.escape == Escape::Plain {
                    self.quoted = false;
                    let text = std::mem::take(&mut self.token);
                    if self.phase == Phase::Key {
                        let frame = self.stack.last_mut().unwrap();
                        if frame.value.get(&text).is_some() {
                            return Err("duplicate object key".into());
                        }
                        frame.key = text;
                        if self.stack.len() == 1 && self.stack[0].key != "messages" {
                            return Err("expected messages key".into());
                        }
                        self.phase = Phase::Colon;
                    } else {
                        if let Some(mut event) = self.active.take() {
                            event.closed = true;
                            self.events.push(event);
                        }
                        self.complete(Value::String(text))?;
                    }
                } else if let Some(decoded) = self.escape.decode(ch)? {
                    self.token.push(decoded);
                    if let Some(event) = &mut self.active {
                        event.text.push(decoded);
                    }
                }
                continue;
            }

            let whitespace = matches!(ch, ' ' | '\n' | '\r' | '\t');
            if !self.token.is_empty() {
                if !whitespace && !matches!(ch, ',' | '}' | ']') {
                    self.token.push(ch);
                    continue;
                }
                let value = serde_json::from_str(&self.token).map_err(|e| e.to_string())?;
                self.token.clear();
                self.complete(value)?;
            }
            if whitespace {
                continue;
            }
            let object = self.stack.last().is_some_and(|f| f.value.is_object());
            if self.phase == Phase::First && !matches!(ch, '}' | ']') {
                self.phase = if object { Phase::Key } else { Phase::Value };
            }
            if self.phase == Phase::Value {
                match self.stack.len() {
                    1 if ch != '[' => return Err("expected messages array".into()),
                    2 if ch != '{' || self.messages.len() >= MAX_MESSAGES => {
                        return Err("invalid or excessive tool messages".into());
                    }
                    _ => {}
                }
            }
            match (&self.phase, ch) {
                (Phase::Open, '{') | (Phase::Value, '{' | '[') => {
                    if self.stack.len() >= MAX_DEPTH {
                        return Err("tool message too deeply nested".into());
                    }
                    self.stack.push(Frame {
                        value: if ch == '{' {
                            Value::Object(Map::new())
                        } else {
                            Value::Array(Vec::new())
                        },
                        key: String::new(),
                    });
                    self.phase = Phase::First;
                }
                (Phase::Key | Phase::Value, '"') => {
                    if self.phase == Phase::Value {
                        self.active = self.target();
                    }
                    self.quoted = true;
                }
                (Phase::Colon, ':') => self.phase = Phase::Value,
                (Phase::Value, '0'..='9' | '-' | 't' | 'f' | 'n') => self.token.push(ch),
                (Phase::Delimiter, ',') => {
                    self.phase = if object { Phase::Key } else { Phase::Value }
                }
                (Phase::First | Phase::Delimiter, '}' | ']') if object == (ch == '}') => {
                    let frame = self.stack.pop().unwrap();
                    self.complete(frame.value)?;
                }
                _ => return Err("invalid JSON tool arguments".into()),
            }
        }
        Ok(())
    }

    fn complete(&mut self, value: Value) -> Result<(), String> {
        self.phase = Phase::Delimiter;
        match self.stack.len() {
            0 => {
                if self.messages.is_empty() {
                    return Err("expected nonempty messages".into());
                }
                self.phase = Phase::Done;
            }
            2 => self.messages.push(value),
            _ => {
                let frame = self.stack.last_mut().unwrap();
                match &mut frame.value {
                    Value::Object(map) => {
                        map.insert(std::mem::take(&mut frame.key), value);
                    }
                    Value::Array(items) => items.push(value),
                    _ => unreachable!(),
                }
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

// Preserve partial escapes between deltas. A high surrogate never produces a
// character until the following low surrogate has also been decoded.
#[derive(Default, PartialEq)]
enum Escape {
    #[default]
    Plain,
    Slash(Option<u16>),
    Hex(Option<u16>, u16, u8),
    High(u16),
}

impl Escape {
    fn decode(&mut self, ch: char) -> Result<Option<char>, String> {
        use Escape::*;
        let decoded = match std::mem::take(self) {
            Plain if ch == '\\' => {
                *self = Slash(None);
                None
            }
            Plain if ch >= ' ' => Some(ch),
            High(high) if ch == '\\' => {
                *self = Slash(Some(high));
                None
            }
            Slash(high) if ch == 'u' => {
                *self = Hex(high, 0, 0);
                None
            }
            Slash(None) => Some(match ch {
                '"' | '\\' | '/' => ch,
                'b' => '\x08',
                'f' => '\x0c',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                _ => return Err("invalid JSON escape".into()),
            }),
            Hex(high, unit, n) => {
                let digit = ch.to_digit(16).ok_or("invalid Unicode escape")?;
                let unit = (unit << 4) | digit as u16;
                if n < 3 {
                    *self = Hex(high, unit, n + 1);
                    None
                } else if high.is_none() && (0xd800..=0xdbff).contains(&unit) {
                    *self = High(unit);
                    None
                } else {
                    let mut chars = char::decode_utf16(high.into_iter().chain([unit]));
                    Some(
                        chars
                            .next()
                            .unwrap()
                            .map_err(|_| "invalid Unicode surrogate")?,
                    )
                }
            }
            _ => return Err("invalid JSON string".into()),
        };
        Ok(decoded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PREFIX: &str = r#"{"messages":[{},{"version":"1.0","updateComponents":{"surfaceId":"report","components":[{"id":"summary","component":"Narrative","text":""#;

    #[test]
    fn emits_only_complete_scalars_then_an_empty_close_and_next_component() {
        let mut decoder = ToolArguments::default();
        assert_eq!(decoder.push(PREFIX).unwrap(), [json!({})]);
        assert!(decoder.take_narrative_events().is_empty());
        let body = r#"中\"\\\/\b\f\n\r\t\u4e2d\uD83D\uDE00"#;
        let mut output = String::new();
        for ch in body.chars() {
            assert!(decoder.push(&ch.to_string()).unwrap().is_empty());
            for event in decoder.take_narrative_events() {
                assert!(!event.closed);
                assert_eq!(event.message_index, 1);
                assert_eq!(event.surface_id, "report");
                assert_eq!(event.component_id, "summary");
                assert_eq!(event.text.chars().count(), 1);
                output.push_str(&event.text);
            }
        }
        assert_eq!(output, "中\"\\/\x08\x0c\n\r\t中😀");
        let end = r#""},{"component":"Narrative","id":"two","text":"二段"}]}}]}"#;
        assert_eq!(decoder.push(end).unwrap().len(), 1);
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 2);
        assert!(events[0].closed && events[0].text.is_empty());
        assert!(events[1].closed && events[1].text == "二段" && events[1].component_id == "two");
        let args = serde_json::from_str(&format!("{PREFIX}{body}{end}")).unwrap();
        decoder.finish(&args).unwrap();
    }

    #[test]
    fn groups_text_by_push_and_distinguishes_adjacent_messages() {
        let mut decoder = ToolArguments::default();
        decoder.push(PREFIX).unwrap();
        decoder.push(r#"甲乙\uD83D"#).unwrap();
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].text, "甲乙");
        assert!(!events[0].closed);

        let delta = r#"\uDE00"}]}},{"updateComponents":{"surfaceId":"report","components":[{"id":"two","component":"Narrative","text":"下一条"#;
        assert_eq!(decoder.push(delta).unwrap().len(), 1);
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 2);
        assert!(events[0].closed && events[0].message_index == 1 && events[0].text == "😀");
        assert!(!events[1].closed && events[1].message_index == 2 && events[1].text == "下一条");
    }

    #[test]
    fn defers_unknown_order_and_ignores_nested_lookalikes() {
        let input = r#"{"messages":[
            {"createSurface":{"surfaceId":"s","components":[{"id":"x","component":"Narrative","text":"a"}]}},
            {"updateComponents":{"components":[{"id":"x","component":"Narrative","text":"b"}],"surfaceId":"s"}},
            {"updateComponents":{"surfaceId":"s","components":[
                {"text":"c","id":"x","component":"Narrative"},
                {"id":"x","component":"Text","text":"d"},
                {"id":"x","component":"Narrative","nested":{"text":"e"}},
                {"nested":{"id":"x","component":"Narrative","text":"f"}}
            ]}}
        ]}"#;
        let mut decoder = ToolArguments::default();
        assert_eq!(decoder.push(input).unwrap().len(), 3);
        assert!(decoder.take_narrative_events().is_empty());
        decoder
            .finish(&serde_json::from_str(input).unwrap())
            .unwrap();
    }

    #[test]
    fn discards_events_from_malformed_delta() {
        for input in [
            r#"x\uD800x"#,
            r#"x\uDC00"#,
            r#"x\q"#,
            r#"x","text":"dup"#,
            "x\n",
        ] {
            let mut decoder = ToolArguments::default();
            decoder.push(PREFIX).unwrap();
            assert!(decoder.push(input).is_err());
            assert!(decoder.take_narrative_events().is_empty());
        }
    }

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
