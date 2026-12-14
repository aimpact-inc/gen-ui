//! A2UI v1.0 reactive Data Model with RFC 6901 JSON Pointer resolution,
//! auto-vivification of missing paths, and `null` key deletion.

use serde_json::{Map, Value};

use crate::error::{CoreError, ErrorCode};
use crate::pointer::parse_pointer;

/// Returns `true` when `segment` is a canonical non-negative RFC 6901 array index (`0` or `[1-9][0-9]*`).
#[must_use]
pub fn is_array_index(segment: &str) -> bool {
    if segment == "0" {
        return true;
    }
    let bytes = segment.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_digit()
        && bytes[0] != b'0'
        && bytes.iter().all(u8::is_ascii_digit)
}

/// Pure-Rust A2UI v1.0 surface Data Model.
#[derive(Debug, Clone, PartialEq)]
pub struct DataModel {
    root: Value,
}

impl Default for DataModel {
    fn default() -> Self {
        Self::new()
    }
}

impl DataModel {
    /// Creates an empty object-rooted Data Model (`{}`).
    #[must_use]
    pub fn new() -> Self {
        Self {
            root: Value::Object(Map::new()),
        }
    }

    /// Creates a Data Model initialized with `initial` (must be an object; falls back to empty `{}`).
    #[must_use]
    pub fn from_object(initial: Map<String, Value>) -> Self {
        Self {
            root: Value::Object(initial),
        }
    }

    /// Returns a reference to the root JSON value.
    #[must_use]
    pub fn root(&self) -> &Value {
        &self.root
    }

    /// Clones a JSON snapshot of the Data Model root.
    #[must_use]
    pub fn snapshot(&self) -> Value {
        self.root.clone()
    }

    /// Resolves an RFC 6901 JSON Pointer against the Data Model.
    pub fn get(&self, path: &str) -> Result<Option<&Value>, CoreError> {
        let segments = parse_pointer(path)?;
        if segments.is_empty() {
            return Ok(Some(&self.root));
        }
        let mut cur = &self.root;
        for seg in &segments {
            match cur {
                Value::Array(arr) => {
                    if !is_array_index(seg) {
                        return Ok(None);
                    }
                    let Ok(idx) = seg.parse::<usize>() else {
                        return Ok(None);
                    };
                    match arr.get(idx) {
                        Some(v) => cur = v,
                        None => return Ok(None),
                    }
                }
                Value::Object(map) => match map.get(seg) {
                    Some(v) => cur = v,
                    None => return Ok(None),
                },
                _ => return Ok(None),
            }
        }
        Ok(Some(cur))
    }

    /// Updates `path` in the Data Model, auto-vivifying missing intermediate containers.
    ///
    /// Per A2UI v1.0, writing `Value::Null` with `preserve_null = false` deletes an object key
    /// while preserving array slot indices (writing `Value::Null` into array elements).
    pub fn set(&mut self, path: &str, value: Value, preserve_null: bool) -> Result<(), CoreError> {
        let segments = parse_pointer(path)?;
        let deleting = value.is_null() && !preserve_null;

        if segments.is_empty() {
            self.root = if deleting {
                Value::Object(Map::new())
            } else {
                value
            };
            return Ok(());
        }

        if deleting && self.get(path)?.is_none() {
            return Ok(());
        }

        if !self.root.is_object() && !self.root.is_array() {
            return Err(CoreError::data(
                ErrorCode::DataModelError,
                path,
                format!("Cannot set path '{path}' through a primitive root value"),
            ));
        }

        let mut cur = &mut self.root;
        for i in 0..(segments.len() - 1) {
            let seg = &segments[i];
            let next_seg = &segments[i + 1];
            match cur {
                Value::Array(arr) => {
                    if !is_array_index(seg) {
                        return Err(CoreError::data(
                            ErrorCode::DataModelError,
                            path,
                            format!(
                                "Cannot set path '{path}': non-numeric segment '{seg}' on array"
                            ),
                        ));
                    }
                    let idx: usize = seg.parse().map_err(|_| {
                        CoreError::data(
                            ErrorCode::DataModelError,
                            path,
                            format!("Array index overflow at segment '{seg}'"),
                        )
                    })?;
                    if idx >= arr.len() {
                        arr.resize(idx + 1, Value::Null);
                    }
                    if arr[idx].is_null() {
                        arr[idx] = if is_array_index(next_seg) {
                            Value::Array(Vec::new())
                        } else {
                            Value::Object(Map::new())
                        };
                    } else if !arr[idx].is_object() && !arr[idx].is_array() {
                        return Err(CoreError::data(
                            ErrorCode::DataModelError,
                            path,
                            format!(
                                "Cannot set path '{path}' through primitive value at segment '{seg}'"
                            ),
                        ));
                    }
                    cur = &mut arr[idx];
                }
                Value::Object(map) => {
                    let needs_create = match map.get(seg) {
                        None | Some(Value::Null) => true,
                        Some(Value::Object(_)) | Some(Value::Array(_)) => false,
                        Some(_) => {
                            return Err(CoreError::data(
                                ErrorCode::DataModelError,
                                path,
                                format!(
                                    "Cannot set path '{path}' through primitive value at segment '{seg}'"
                                ),
                            ));
                        }
                    };
                    if needs_create {
                        let container = if is_array_index(next_seg) {
                            Value::Array(Vec::new())
                        } else {
                            Value::Object(Map::new())
                        };
                        map.insert(seg.clone(), container);
                    }
                    cur = map.get_mut(seg).expect("inserted or existing");
                }
                _ => {
                    return Err(CoreError::data(
                        ErrorCode::DataModelError,
                        path,
                        format!(
                            "Cannot set path '{path}' through primitive value at segment '{seg}'"
                        ),
                    ));
                }
            }
        }

        let last_seg = &segments[segments.len() - 1];
        match cur {
            Value::Array(arr) => {
                if !is_array_index(last_seg) {
                    return Err(CoreError::data(
                        ErrorCode::DataModelError,
                        path,
                        format!(
                            "Cannot set path '{path}': non-numeric segment '{last_seg}' on array"
                        ),
                    ));
                }
                let idx: usize = last_seg.parse().map_err(|_| {
                    CoreError::data(
                        ErrorCode::DataModelError,
                        path,
                        format!("Array index overflow at segment '{last_seg}'"),
                    )
                })?;
                if idx >= arr.len() {
                    arr.resize(idx + 1, Value::Null);
                }
                arr[idx] = if deleting { Value::Null } else { value };
            }
            Value::Object(map) => {
                if deleting {
                    map.remove(last_seg);
                } else {
                    map.insert(last_seg.clone(), value);
                }
            }
            _ => {
                return Err(CoreError::data(
                    ErrorCode::DataModelError,
                    path,
                    format!("Cannot set path '{path}' through a primitive value"),
                ));
            }
        }

        Ok(())
    }

    /// Removes the value at `path` (equivalent to `set(path, Value::Null, false)`).
    pub fn delete(&mut self, path: &str) -> Result<(), CoreError> {
        self.set(path, Value::Null, false)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn data_model_auto_vivifies_objects_and_arrays() {
        let mut model = DataModel::new();
        model
            .set("/form/user/email", json!("jane@example.com"), false)
            .unwrap();
        assert_eq!(
            model.get("/form/user/email").unwrap(),
            Some(&json!("jane@example.com"))
        );

        model.set("/items/1/title", json!("Second"), false).unwrap();
        assert_eq!(model.get("/items/0").unwrap(), Some(&Value::Null));
        assert_eq!(model.get("/items/1/title").unwrap(), Some(&json!("Second")));
    }

    #[test]
    fn data_model_deletes_object_keys_on_null_and_preserves_array_slots() {
        let mut model = DataModel::new();
        model.set("/a/b", json!(1), false).unwrap();
        model.set("/a/b", Value::Null, false).unwrap();
        assert_eq!(model.get("/a/b").unwrap(), None);

        model.set("/arr/0", json!("x"), false).unwrap();
        model.set("/arr/1", json!("y"), false).unwrap();
        model.set("/arr/0", Value::Null, false).unwrap();
        assert_eq!(model.get("/arr/0").unwrap(), Some(&Value::Null));
        assert_eq!(model.get("/arr/1").unwrap(), Some(&json!("y")));
    }

    #[test]
    fn data_model_rejects_forbidden_segments_and_primitive_traversal() {
        let mut model = DataModel::new();
        assert_eq!(
            model
                .set("/__proto__/polluted", json!(true), false)
                .unwrap_err()
                .code,
            ErrorCode::ForbiddenPathSegment
        );
        model.set("/scalar", json!(42), false).unwrap();
        assert_eq!(
            model
                .set("/scalar/child", json!(1), false)
                .unwrap_err()
                .code,
            ErrorCode::DataModelError
        );
    }
}
