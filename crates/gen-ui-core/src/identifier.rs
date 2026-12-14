//! UAX #31 Unicode identifier checks and `@` directive key helpers for A2UI v1.0.

use unicode_ident::{is_xid_continue, is_xid_start};

/// Returns `true` when `name` is a valid UAX #31 identifier (`[XID_Start _][XID_Continue]*`).
#[must_use]
pub fn is_valid_uax31_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first == '_' || is_xid_start(first)) {
        return false;
    }
    chars.all(is_xid_continue)
}

/// Returns `true` when `name` (optionally prefixed with `@`) is a valid UAX #31 identifier.
#[must_use]
pub fn is_valid_uax31_identifier_with_optional_at(name: &str, allow_leading_at: bool) -> bool {
    let candidate = if allow_leading_at {
        name.strip_prefix('@').unwrap_or(name)
    } else {
        name
    };
    is_valid_uax31_identifier(candidate)
}

/// Returns `true` when `key` starts with a single reserved `@` (not escaped `@@`).
#[must_use]
pub fn is_single_at_key(key: &str) -> bool {
    key.starts_with('@') && !key.starts_with("@@")
}

/// Unescapes a literal `@@...` key to `@...` per A2UI v1.0 prefix doubling.
#[must_use]
pub fn unescape_at_key(key: &str) -> &str {
    if key.starts_with("@@") {
        &key[1..]
    } else {
        key
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uax31_identifiers_accept_ascii_and_unicode() {
        assert!(is_valid_uax31_identifier("root"));
        assert!(is_valid_uax31_identifier("_private_1"));
        assert!(is_valid_uax31_identifier("标题_1"));
        assert!(!is_valid_uax31_identifier(""));
        assert!(!is_valid_uax31_identifier("1abc"));
        assert!(!is_valid_uax31_identifier("bad-key"));
        assert!(!is_valid_uax31_identifier("@index"));
        assert!(is_valid_uax31_identifier_with_optional_at("@index", true));
        assert!(!is_valid_uax31_identifier_with_optional_at("@", true));
    }

    #[test]
    fn at_key_helpers_match_a2ui_prefix_doubling() {
        assert!(is_single_at_key("@"));
        assert!(is_single_at_key("@path"));
        assert!(!is_single_at_key("@@path"));
        assert!(!is_single_at_key("path"));
        assert_eq!(unescape_at_key("@@path"), "@path");
        assert_eq!(unescape_at_key("@@@x"), "@@x");
        assert_eq!(unescape_at_key("plain"), "plain");
    }
}
