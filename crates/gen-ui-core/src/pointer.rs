//! RFC 6901 JSON Pointer parsing, escaping, path resolution, and bounded JSON depth checks.

use serde_json::Value;

use crate::error::{CoreError, ErrorCode};

/// Global maximum JSON and component nesting depth enforced by A2UI v1.0.
pub const MAX_GLOBAL_DEPTH: usize = 50;

/// Data-path segments forbidden by A2UI v1.0 / `@a2ui/web_core` `DataModel.parsePath`.
pub const FORBIDDEN_DATA_PATH_SEGMENTS: &[&str] = &["__proto__", "constructor", "prototype"];

const LOCAL_DEFS_PREFIX: &str = "#/$defs/";

/// Escapes one RFC 6901 reference token (`~` -> `~0`, `/` -> `~1`).
#[must_use]
pub fn escape_pointer_token(token: &str) -> String {
    let mut out = String::with_capacity(token.len());
    for ch in token.chars() {
        match ch {
            '~' => out.push_str("~0"),
            '/' => out.push_str("~1"),
            other => out.push(other),
        }
    }
    out
}

/// Unescapes one RFC 6901 reference token (`~1` -> `/`, `~0` -> `~`), rejecting any invalid `~` escape.
pub fn unescape_pointer_token(token: &str) -> Result<String, CoreError> {
    let mut out = String::with_capacity(token.len());
    let mut chars = token.chars();
    while let Some(ch) = chars.next() {
        if ch == '~' {
            match chars.next() {
                Some('0') => out.push('~'),
                Some('1') => out.push('/'),
                _ => {
                    return Err(CoreError::validation(
                        ErrorCode::InvalidPointer,
                        "",
                        format!("Invalid JSON Pointer escape in token '{token}'"),
                    ));
                }
            }
        } else {
            out.push(ch);
        }
    }
    Ok(out)
}

/// Appends one escaped segment to a JSON Pointer.
#[must_use]
pub fn join_pointer(base: &str, token: &str) -> String {
    let escaped = escape_pointer_token(token);
    if base == "/" {
        format!("/{escaped}")
    } else {
        format!("{base}/{escaped}")
    }
}

/// Appends an array index segment to a JSON Pointer.
#[must_use]
pub fn join_index(base: &str, index: usize) -> String {
    if base == "/" {
        format!("/{index}")
    } else {
        format!("{base}/{index}")
    }
}

/// Ensures a data path begins with `/`.
#[must_use]
pub fn normalize_path(path: &str) -> String {
    if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("/{path}")
    }
}

/// Resolves an absolute, relative, empty (`""`), or dot (`.`) A2UI data path against `context_path`.
#[must_use]
pub fn resolve_data_path(path: &str, context_path: &str) -> String {
    if path.is_empty() || path == "." {
        return normalize_path(context_path);
    }
    if path.starts_with('/') {
        return path.to_owned();
    }
    let base = normalize_path(context_path);
    if base == "/" {
        format!("/{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// Checks whether a single RFC 6901 reference token contains only valid characters and escapes.
#[must_use]
pub fn is_valid_pointer_token(token: &str) -> bool {
    let bytes = token.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' {
            return false;
        }
        if bytes[i] == b'~' {
            if i + 1 >= bytes.len() || (bytes[i + 1] != b'0' && bytes[i + 1] != b'1') {
                return false;
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    true
}

/// Returns the decoded `$defs` key named by `#/$defs/<token>`, or `None` if malformed.
#[must_use]
pub fn local_def_name(ref_str: &str) -> Option<String> {
    let token = ref_str.strip_prefix(LOCAL_DEFS_PREFIX)?;
    if !is_valid_pointer_token(token) {
        return None;
    }
    unescape_pointer_token(token).ok()
}

/// Checks strict RFC 6901 JSON Pointer syntax (leading `/` with valid `~0`/`~1` escapes).
#[must_use]
pub fn is_strict_json_pointer(path: &str, allow_empty: bool) -> bool {
    if path.is_empty() {
        return allow_empty;
    }
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    rest.split('/').all(is_valid_pointer_token)
}

/// Checks RFC 6901 JSON Pointer or A2UI relative data-binding path syntax.
#[must_use]
pub fn is_relaxed_data_path(path: &str) -> bool {
    if path.is_empty() {
        return true;
    }
    if let Some(rest) = path.strip_prefix('/') {
        rest.split('/').all(is_valid_pointer_token)
    } else {
        let mut parts = path.split('/');
        let Some(first) = parts.next() else {
            return false;
        };
        !first.is_empty() && is_valid_pointer_token(first) && parts.all(is_valid_pointer_token)
    }
}

/// Returns the first forbidden prototype-traversal segment decoded from `path`, if any.
#[must_use]
pub fn find_forbidden_data_path_segment(path: &str) -> Option<&'static str> {
    for raw in path.split('/') {
        if raw.is_empty() {
            continue;
        }
        let Ok(decoded) = unescape_pointer_token(raw) else {
            continue;
        };
        for &forbidden in FORBIDDEN_DATA_PATH_SEGMENTS {
            if decoded == forbidden {
                return Some(forbidden);
            }
        }
    }
    None
}

/// Parses an RFC 6901 JSON Pointer into decoded segments, rejecting bad escapes and forbidden segments.
pub fn parse_pointer(path: &str) -> Result<Vec<String>, CoreError> {
    let norm = normalize_path(path);
    if norm == "/" {
        return Ok(Vec::new());
    }
    let mut segments = Vec::new();
    for raw in norm[1..].split('/') {
        let decoded = unescape_pointer_token(raw).map_err(|_| {
            CoreError::data(
                ErrorCode::InvalidPointer,
                path,
                format!("Invalid JSON Pointer escape in path '{path}'"),
            )
        })?;
        if FORBIDDEN_DATA_PATH_SEGMENTS.contains(&decoded.as_str()) {
            return Err(CoreError::data(
                ErrorCode::ForbiddenPathSegment,
                path,
                format!("Forbidden path segment '{decoded}' in path '{path}'"),
            ));
        }
        segments.push(decoded);
    }
    Ok(segments)
}

/// Iteratively validates JSON nesting depth (`<= max_depth`) starting from `start_depth`,
/// and optionally validates `@path` syntax and forbidden prototype-traversal segments.
pub fn validate_json_depth_and_paths(
    root: &Value,
    start_depth: usize,
    max_depth: usize,
    base_pointer: &str,
    check_binding_paths: bool,
) -> Result<(), CoreError> {
    let mut stack: Vec<(&Value, usize, String)> =
        vec![(root, start_depth, base_pointer.to_owned())];
    while let Some((value, depth, ptr)) = stack.pop() {
        if depth > max_depth {
            return Err(CoreError::recursion(
                ptr,
                format!("Global recursion limit exceeded: Depth > {max_depth}"),
            ));
        }
        match value {
            Value::Array(items) => {
                for (i, item) in items.iter().enumerate().rev() {
                    stack.push((item, depth + 1, join_index(&ptr, i)));
                }
            }
            Value::Object(map) => {
                if check_binding_paths
                    && let Some(Value::String(raw)) = map.get("@path")
                {
                    if !is_relaxed_data_path(raw) {
                        return Err(CoreError::validation(
                            ErrorCode::InvalidPointer,
                            join_pointer(&ptr, "@path"),
                            format!("Invalid path syntax: '{raw}'"),
                        ));
                    }
                    if let Some(forbidden) = find_forbidden_data_path_segment(raw) {
                        return Err(CoreError::validation(
                            ErrorCode::ForbiddenPathSegment,
                            join_pointer(&ptr, "@path"),
                            format!("Forbidden path segment '{forbidden}' in path '{raw}'"),
                        ));
                    }
                }
                for (k, child) in map.iter().rev() {
                    stack.push((child, depth + 1, join_pointer(&ptr, k)));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Iteratively validates that JSON nesting depth does not exceed `max_depth`.
pub fn validate_json_depth(
    root: &Value,
    max_depth: usize,
    base_pointer: &str,
) -> Result<(), CoreError> {
    validate_json_depth_and_paths(root, 0, max_depth, base_pointer, false)
}

/// Returns `true` when `path` equals `prefix` (when prefix has no trailing `/`) or is nested under `prefix`.
#[must_use]
pub fn path_matches_prefix(path: &str, prefix: &str) -> bool {
    let norm_path = normalize_path(path);
    let norm_prefix = normalize_path(prefix);
    if norm_prefix == "/" {
        return true;
    }
    if norm_prefix.ends_with('/') {
        return norm_path.starts_with(&norm_prefix) && norm_path.len() > norm_prefix.len();
    }
    if norm_path == norm_prefix {
        return true;
    }
    norm_path
        .strip_prefix(&norm_prefix)
        .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6901_escape_and_parse() {
        assert_eq!(escape_pointer_token("a/b~c"), "a~1b~0c");
        assert_eq!(unescape_pointer_token("a~1b~0c").unwrap(), "a/b~c");
        assert!(unescape_pointer_token("bad~2").is_err());
        assert_eq!(parse_pointer("/").unwrap(), Vec::<String>::new());
        assert_eq!(parse_pointer("").unwrap(), Vec::<String>::new());
        assert_eq!(
            parse_pointer("/a/b~1c/~0d").unwrap(),
            vec!["a", "b/c", "~d"]
        );
        assert_eq!(
            parse_pointer("/__proto__/x").unwrap_err().code,
            ErrorCode::ForbiddenPathSegment
        );
    }

    #[test]
    fn pointer_syntax_and_prefix_matching() {
        assert!(is_strict_json_pointer("/a/b", false));
        assert!(!is_strict_json_pointer("", false));
        assert!(is_strict_json_pointer("", true));
        assert!(!is_strict_json_pointer("a/b", false));
        assert!(!is_strict_json_pointer("/bad/~2", false));
        assert!(is_relaxed_data_path("name"));
        assert!(is_relaxed_data_path("/user/name"));
        assert!(!is_relaxed_data_path("/user/~2"));
        assert!(path_matches_prefix("/ui/email", "/ui"));
        assert!(path_matches_prefix("/ui", "/ui"));
        assert!(!path_matches_prefix("/ui_extra/email", "/ui"));
    }

    #[test]
    fn depth_and_paths_enforces_start_depth_and_binding_paths() {
        use crate::error::ErrorCategory;
        use serde_json::json;

        let nested = json!({"a": {"b": 1}});
        assert!(validate_json_depth_and_paths(&nested, 0, 2, "", false).is_ok());
        let err = validate_json_depth_and_paths(&nested, 1, 2, "/root", false).unwrap_err();
        assert_eq!(err.category, ErrorCategory::RecursionError);
        assert_eq!(err.code, ErrorCode::MaxDepthExceeded);
        assert_eq!(err.pointer, "/root/a/b");

        let bad_escape = json!({"x": {"@path": "/bad/~2"}});
        assert!(validate_json_depth_and_paths(&bad_escape, 0, 50, "", false).is_ok());
        let err = validate_json_depth_and_paths(&bad_escape, 0, 50, "", true).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPointer);
        assert_eq!(err.pointer, "/x/@path");

        let forbidden = json!({"x": {"@path": "/a/__proto__/b"}});
        let err = validate_json_depth_and_paths(&forbidden, 0, 50, "", true).unwrap_err();
        assert_eq!(err.code, ErrorCode::ForbiddenPathSegment);
        assert_eq!(err.pointer, "/x/@path");

        let ok = json!({"x": {"@path": "relative/ok"}});
        assert!(validate_json_depth_and_paths(&ok, 0, 50, "", true).is_ok());
    }
}
