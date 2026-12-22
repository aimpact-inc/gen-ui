use gen_ui_core::json_deep_equal;
use serde_json::{Map, Value, json};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_MESSAGES: usize = 1024;
// serde_json's default 127 nested containers per message, plus the tool object and array.
const MAX_DEPTH: usize = 127 + 2;

#[derive(PartialEq)]
enum Phase {
    Open,
    First,
    Key,
    Colon,
    Value,
    Delimiter,
    Done,
    Failed,
}

/// Zero-based report template coordinates and the identities required at that slot.
#[derive(Debug, Clone)]
pub struct NarrativeTarget {
    pub message_index: usize,
    pub component_index: usize,
    pub surface_id: String,
    pub component_id: String,
}

#[derive(Debug, PartialEq)]
pub struct NarrativeEvent {
    pub message_index: usize,
    pub text: String,
    pub closed: bool,
    pub identity_pending: bool,
}

enum Slot<'a> {
    Other,
    Message,
    Update,
    Components,
    Component,
    Identity(&'a str),
    Text { identity_pending: bool },
}

struct Frame {
    value: Value,
    key: String,
}

/// Frames messages in one `{"messages":[...]}` tool call. The template selects
/// one preview slot, while completed wire fields must confirm its identity.
pub struct ToolArguments {
    target: NarrativeTarget,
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
    pub fn new(target: NarrativeTarget) -> Self {
        Self {
            target,
            phase: Phase::Open,
            bytes: 0,
            token: String::new(),
            quoted: false,
            escape: Escape::Plain,
            stack: Vec::new(),
            messages: Vec::new(),
            active: None,
            events: Vec::new(),
        }
    }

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
                text: std::mem::take(&mut active.text),
                closed: false,
                identity_pending: active.identity_pending,
            });
        }
        Ok(self.messages[start..].to_vec())
    }

    /// Drains only the most recent successful push. Closed events may carry empty text.
    pub fn take_narrative_events(&mut self) -> Vec<NarrativeEvent> {
        std::mem::take(&mut self.events)
    }

    fn slot(&self) -> Slot<'_> {
        if self.messages.len() != self.target.message_index {
            return Slot::Other;
        }
        let [_, _, message, rest @ ..] = self.stack.as_slice() else {
            return if self.stack.len() == 2 {
                Slot::Message
            } else {
                Slot::Other
            };
        };
        if message.key != "updateComponents" {
            return Slot::Other;
        }
        match rest {
            [] => Slot::Update,
            [update] if update.key == "surfaceId" => Slot::Identity(&self.target.surface_id),
            [update] if update.key == "components" => Slot::Components,
            [update, entries, tail @ ..]
                if update.key == "components"
                    && entries
                        .value
                        .as_array()
                        .is_some_and(|a| a.len() == self.target.component_index) =>
            {
                match tail {
                    [] => Slot::Component,
                    [entry] if entry.key == "id" => Slot::Identity(&self.target.component_id),
                    [entry] if entry.key == "component" => Slot::Identity("Narrative"),
                    [entry] if entry.key == "text" => Slot::Text {
                        identity_pending: update.value.get("surfaceId").is_none()
                            || entry.value.get("id").is_none()
                            || entry.value.get("component").is_none(),
                    },
                    _ => Slot::Other,
                }
            }
            _ => Slot::Other,
        }
    }

    fn begin_value(&mut self, ch: char) -> Result<(), String> {
        match self.slot() {
            Slot::Update | Slot::Component if ch != '{' => {
                return Err("expected narrative object".into());
            }
            Slot::Components if ch != '[' => return Err("expected narrative components".into()),
            Slot::Identity(_) | Slot::Text { .. } if ch != '"' => {
                return Err("expected narrative string".into());
            }
            Slot::Text { identity_pending } => {
                self.active = Some(NarrativeEvent {
                    message_index: self.target.message_index,
                    text: String::new(),
                    closed: false,
                    identity_pending,
                });
            }
            _ => {}
        }
        Ok(())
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
                self.begin_value(ch)?;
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
        let matches = match self.slot() {
            Slot::Identity(expected) => value.as_str() == Some(expected),
            Slot::Component => ["id", "component", "text"]
                .iter()
                .all(|key| value.get(*key).is_some()),
            Slot::Components => value.get(self.target.component_index).is_some(),
            Slot::Update => value.get("surfaceId").is_some() && value.get("components").is_some(),
            Slot::Message => value.get("updateComponents").is_some(),
            _ => true,
        };
        if !matches {
            return Err("missing or conflicting narrative target".into());
        }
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
        if self.messages.len() <= self.target.message_index {
            return Err("tool arguments ended before the narrative target".into());
        }
        // Pi re-serializes the arguments in JavaScript, so compare numbers by value (1.0 is 1).
        let streamed = json!({ "messages": self.messages });
        if !json_deep_equal(&streamed, authoritative) {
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

    const PREFIX: &str = r#"{"messages":[{},{"version":"1.0","updateComponents":{"surfaceId":"report","components":[{"id":"summary","component":"Narrative","text":""#;

    fn target() -> NarrativeTarget {
        NarrativeTarget {
            message_index: 1,
            component_index: 0,
            surface_id: "report".into(),
            component_id: "summary".into(),
        }
    }

    #[test]
    fn emits_only_complete_scalars_then_an_empty_close_and_ignores_next_component() {
        let mut decoder = ToolArguments::new(target());
        assert_eq!(decoder.push(PREFIX).unwrap(), [json!({})]);
        assert!(decoder.take_narrative_events().is_empty());
        let body = r#"中\"\\\/\b\f\n\r\t\u4e2d\uD83D\uDE00"#;
        let mut output = String::new();
        for ch in body.chars() {
            assert!(decoder.push(&ch.to_string()).unwrap().is_empty());
            for event in decoder.take_narrative_events() {
                assert!(!event.closed);
                assert!(!event.identity_pending);
                assert_eq!(event.message_index, 1);
                assert_eq!(event.text.chars().count(), 1);
                output.push_str(&event.text);
            }
        }
        assert_eq!(output, "中\"\\/\x08\x0c\n\r\t中😀");
        let end = r#""},{"component":"Narrative","id":"two","text":"二段"}]}}]}"#;
        assert_eq!(decoder.push(end).unwrap().len(), 1);
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert!(events[0].closed && events[0].text.is_empty());
        let args = serde_json::from_str(&format!("{PREFIX}{body}{end}")).unwrap();
        decoder.finish(&args).unwrap();
    }

    #[test]
    fn groups_text_by_push_and_distinguishes_adjacent_messages() {
        let mut decoder = ToolArguments::new(target());
        decoder.push(PREFIX).unwrap();
        decoder.push(r#"甲乙\uD83D"#).unwrap();
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].text, "甲乙");
        assert!(!events[0].closed);

        let delta = r#"\uDE00"}]}},{"updateComponents":{"surfaceId":"report","components":[{"id":"two","component":"Narrative","text":"下一条"#;
        assert_eq!(decoder.push(delta).unwrap().len(), 1);
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert!(events[0].closed && events[0].message_index == 1 && events[0].text == "😀");
    }

    #[test]
    fn only_the_bound_component_streams_even_with_identical_neighbors_and_nested_text() {
        let input = r#"{"messages":[
            {"updateComponents":{"surfaceId":"report","components":[{},{"id":"summary","component":"Narrative","text":"a"}]}},
            {"updateComponents":{"components":[
                {"id":"summary","component":"Narrative","text":"b"},
                {"nested":{"text":"c"},"text":"d","id":"summary","component":"Narrative"},
                {"nested":{"id":"summary","component":"Narrative","text":"e"}}
            ],"surfaceId":"report"}},
            {"createSurface":{"surfaceId":"report","components":[{"id":"summary","component":"Narrative","text":"f"}]}}
        ]}"#;
        let mut decoder = ToolArguments::new(NarrativeTarget {
            component_index: 1,
            ..target()
        });
        assert_eq!(decoder.push(input).unwrap().len(), 3);
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].text, "d");
        assert!(events[0].identity_pending && events[0].closed);
        decoder
            .finish(&serde_json::from_str(input).unwrap())
            .unwrap();
    }

    #[test]
    fn streams_before_the_quote_for_every_identity_field_order() {
        let id = r#""id":"summary""#;
        let kind = r#""component":"Narrative""#;
        let body = r#""text":"正文""#;
        for fields in [
            [id, kind, body],
            [kind, id, body],
            [id, body, kind],
            [kind, body, id],
            [body, id, kind],
            [body, kind, id],
        ] {
            for surface_first in [true, false] {
                let components = format!(r#""components":[{{{}}}]"#, fields.join(","));
                let surface = r#""surfaceId":"report""#;
                let update = if surface_first {
                    [surface, components.as_str()]
                } else {
                    [components.as_str(), surface]
                };
                let input = format!(
                    r#"{{"messages":[{{}},{{"updateComponents":{{{}}}}}]}}"#,
                    update.join(",")
                );
                let (head, tail) = input.split_once("文").unwrap();
                let mut decoder = ToolArguments::new(target());
                decoder.push(head).unwrap();
                let pending = !surface_first || fields[2] != body;
                let events = decoder.take_narrative_events();
                assert_eq!(events.len(), 1);
                let first = &events[0];
                assert_eq!(first.text, "正");
                assert_eq!(first.identity_pending, pending);
                assert!(!first.closed);
                decoder.push(&format!("文{tail}")).unwrap();
                let events = decoder.take_narrative_events();
                assert_eq!(events.len(), 1);
                assert!(events[0].closed && events[0].text == "文");
                assert_eq!(events[0].identity_pending, pending);
                decoder
                    .finish(&serde_json::from_str(&input).unwrap())
                    .unwrap();
            }
        }
    }

    #[test]
    fn rejects_conflicts_when_known_and_missing_fields_at_container_close() {
        let start = r#"{"messages":[{},{"updateComponents":{"#;
        for suffix in [
            r#""surfaceId":"wrong""#,
            r#""components":[{"component":"Text""#,
            r#""components":[{"id":"other""#,
            r#""components":[{"id":null"#,
            r#""components":[{"id":"summary","component":"Narrative","text":{}"#,
            r#""components":[{"id":"summary","component":"Narrative"}"#,
            r#""components":[]"#,
            r#""surfaceId":"report"}"#,
        ] {
            let mut decoder = ToolArguments::new(target());
            assert!(
                decoder.push(&format!("{start}{suffix}")).is_err(),
                "{suffix}"
            );
            assert!(decoder.take_narrative_events().is_empty());
        }
        for suffix in [
            r#"","id":"wrong""#,
            r#"","component":"Text""#,
            r#"","component":"Narrative"}"#,
            r#"","id":"summary"}"#,
            r#"","id":"summary","component":"Narrative"}],"surfaceId":"other""#,
            r#"","id":"summary","component":"Narrative"}]}"#,
        ] {
            let mut decoder = ToolArguments::new(target());
            decoder.push(start).unwrap();
            decoder.push(r#""components":[{"text":"preview"#).unwrap();
            assert_eq!(decoder.take_narrative_events()[0].text, "preview");
            assert!(decoder.push(suffix).is_err(), "{suffix}");
            assert!(decoder.take_narrative_events().is_empty());
            assert!(decoder.push("").is_err());
        }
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
            let mut decoder = ToolArguments::new(target());
            decoder.push(PREFIX).unwrap();
            assert!(decoder.push(input).is_err());
            assert!(decoder.take_narrative_events().is_empty());
        }
    }

    #[test]
    fn emits_each_object_at_its_closing_brace_across_character_boundaries() {
        let mut decoder = ToolArguments::new(target());
        let first =
            r#"{"text":"报表 \" } ] \\ \uD83D\uDE00","data":[true,null,-3,4,0.5,{"id":1}]}"#;
        let expected: Value = serde_json::from_str(first).unwrap();
        let mut entries = Vec::new();
        for ch in format!(r#" {{ "m\u0065ssages" : [ {first}"#).chars() {
            entries.extend(decoder.push(&ch.to_string()).unwrap());
        }
        assert_eq!(entries, std::slice::from_ref(&expected));
        let bound = json!({"updateComponents":{"surfaceId":"report","components":[
            {"id":"summary","component":"Narrative","text":"bound"}
        ]}});
        let trailing = format!(",{bound},{{}} ] }} \n");
        assert_eq!(decoder.push(&trailing).unwrap(), [bound.clone(), json!({})]);
        decoder
            .finish(&json!({"messages":[expected,bound,{}]}))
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
            let mut decoder = ToolArguments::new(target());
            assert!(decoder.push(bad).is_err(), "{bad}");
            assert!(decoder.finish(&json!({"messages":[{}]})).is_err());
        }
    }

    #[test]
    fn requires_complete_document_and_matching_tool_end() {
        let mut decoder = ToolArguments::new(target());
        decoder.push(r#"{"messages":[{}"#).unwrap();
        assert!(decoder.finish(&json!({"messages":[{}]})).is_err());

        let mut decoder = ToolArguments::new(target());
        decoder.push(r#"{"messages":[{}]}"#).unwrap();
        assert!(decoder.finish(&json!({"messages":[{}]})).is_err());

        for (fraction, accepted) in [(json!(1), true), (json!(2), false)] {
            let mut decoder = ToolArguments::new(target());
            decoder.push(PREFIX).unwrap();
            decoder.push(r#"x","fraction":1.0}]}}]}"#).unwrap();
            let end = json!({"messages":[{},{"version":"1.0","updateComponents":{
            "surfaceId":"report","components":[
                {"id":"summary","component":"Narrative","text":"x","fraction":fraction}
            ]}}]});
            assert_eq!(decoder.finish(&end).is_ok(), accepted);
        }

        let mut decoder = ToolArguments::new(target());
        decoder.push(PREFIX).unwrap();
        decoder.push(r#"streamed"}]}}]}"#).unwrap();
        assert!(
            decoder
                .finish(
                    &json!({"messages":[{},{"updateComponents":{"surfaceId":"report","components":[
                    {"id":"summary","component":"Narrative","text":"different"}
                ]},"version":"1.0"}]})
                )
                .is_err()
        );
    }

    #[test]
    fn enforces_cumulative_limits() {
        let mut decoder = ToolArguments::new(target());
        decoder.push("{").unwrap();
        assert!(decoder.push(&" ".repeat(MAX_BYTES)).is_err());

        let mut decoder = ToolArguments::new(NarrativeTarget {
            message_index: MAX_MESSAGES,
            ..target()
        });
        decoder.push(r#"{"messages":["#).unwrap();
        decoder.push(&"{},".repeat(MAX_MESSAGES)).unwrap();
        assert!(decoder.push("{}").is_err());
    }
}
