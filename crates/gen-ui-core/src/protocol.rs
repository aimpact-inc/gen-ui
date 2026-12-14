//! A2UI v1.0 wire envelope and message types (`createSurface`, `updateComponents`,
//! `updateDataModel`, `deleteSurface`, plus `callRendererFunction` and `agentFunctionResponse`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{CoreError, ErrorCode};
use crate::identifier::is_valid_uax31_identifier;
use crate::pointer::{
    MAX_GLOBAL_DEPTH, find_forbidden_data_path_segment, is_strict_json_pointer, join_pointer,
    validate_json_depth,
};
use crate::schema::describe_untrusted_value;

/// Pinned A2UI protocol version string.
pub const PROTOCOL_VERSION: &str = "1.0";

/// Reserved legacy bare mixin property names forbidden on v1.0 component instances.
pub const BARE_MIXIN_KEYS: &[&str] = &["catalogId", "metadata", "accessibility", "checks"];

/// Base `@`-prefixed component envelope keys (always permitted on components).
pub const COMPONENT_BASE_ENVELOPE_KEYS: &[&str] = &[
    "id",
    "component",
    "@catalogId",
    "@accessibility",
    "@metadata",
];

/// Component envelope keys when a component supports `@checks`.
pub const COMPONENT_CHECKABLE_ENVELOPE_KEYS: &[&str] = &[
    "id",
    "component",
    "@catalogId",
    "@accessibility",
    "@metadata",
    "@checks",
];

const CREATE_SURFACE_KEYS: &[&str] = &[
    "surfaceId",
    "catalogId",
    "sendDataModel",
    "components",
    "dataModel",
    "metadata",
];
const CREATE_SURFACE_KEYS_PERMISSIVE: &[&str] = &[
    "surfaceId",
    "catalogId",
    "sendDataModel",
    "components",
    "dataModel",
    "metadata",
    "theme",
];
const UPDATE_COMPONENTS_KEYS: &[&str] = &["surfaceId", "components"];
const UPDATE_DATA_MODEL_KEYS: &[&str] = &["surfaceId", "path", "value"];
const DELETE_SURFACE_KEYS: &[&str] = &["surfaceId"];
const CALL_RENDERER_FUNCTION_KEYS: &[&str] = &["surfaceId", "functionCallId", "callFunction"];

const fn default_strict_mode() -> bool {
    true
}

/// Wire-level message parsing options for [`parse_message_with_options`].
///
/// Defaults to strict A2UI v1.0 envelope checking (`strict_mode: true`), which rejects
/// legacy v0.9 properties such as `createSurface.theme`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseMessageOptions {
    /// When `true` (default), enforces strict A2UI v1.0 wire keys (rejects `createSurface.theme`).
    /// When `false` (permissive mode), accepts and drops `createSurface.theme` with zero errors
    /// so v1.0 surfaces remain theme-independent; all other unexpected keys still fail closed.
    #[serde(default = "default_strict_mode")]
    pub strict_mode: bool,
}

impl Default for ParseMessageOptions {
    fn default() -> Self {
        Self::strict()
    }
}

impl ParseMessageOptions {
    /// Strict A2UI v1.0 wire parsing (`strict_mode: true`, rejects `createSurface.theme`).
    #[must_use]
    pub const fn strict() -> Self {
        Self { strict_mode: true }
    }

    /// Permissive A2UI v1.0 wire parsing (`strict_mode: false`, drops `createSurface.theme`).
    #[must_use]
    pub const fn permissive() -> Self {
        Self { strict_mode: false }
    }
}

/// Parsed A2UI v1.0 agent-to-renderer message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum A2uiMessage {
    CreateSurface(CreateSurfacePayload),
    UpdateComponents(UpdateComponentsPayload),
    UpdateDataModel(UpdateDataModelPayload),
    DeleteSurface(DeleteSurfacePayload),
    CallRendererFunction(CallRendererFunctionPayload),
    AgentFunctionResponse(Value),
}

impl A2uiMessage {
    /// Returns the target `surfaceId` carried by this message, if any.
    #[must_use]
    pub fn surface_id(&self) -> Option<&str> {
        match self {
            Self::CreateSurface(p) => Some(&p.surface_id),
            Self::UpdateComponents(p) => Some(&p.surface_id),
            Self::UpdateDataModel(p) => Some(&p.surface_id),
            Self::DeleteSurface(p) => Some(&p.surface_id),
            Self::CallRendererFunction(p) => p.surface_id.as_deref(),
            Self::AgentFunctionResponse(_) => None,
        }
    }

    /// Serializes back into the canonical A2UI v1.0 wire envelope JSON object.
    #[must_use]
    pub fn to_wire_value(&self) -> Value {
        let mut env = Map::new();
        env.insert(
            "version".to_owned(),
            Value::String(PROTOCOL_VERSION.to_owned()),
        );
        match self {
            Self::CreateSurface(p) => {
                env.insert(
                    "createSurface".to_owned(),
                    serde_json::to_value(p).unwrap_or(Value::Null),
                );
            }
            Self::UpdateComponents(p) => {
                env.insert(
                    "updateComponents".to_owned(),
                    serde_json::to_value(p).unwrap_or(Value::Null),
                );
            }
            Self::UpdateDataModel(p) => {
                env.insert(
                    "updateDataModel".to_owned(),
                    serde_json::to_value(p).unwrap_or(Value::Null),
                );
            }
            Self::DeleteSurface(p) => {
                env.insert(
                    "deleteSurface".to_owned(),
                    serde_json::to_value(p).unwrap_or(Value::Null),
                );
            }
            Self::CallRendererFunction(p) => {
                env.insert(
                    "callRendererFunction".to_owned(),
                    serde_json::to_value(p).unwrap_or(Value::Null),
                );
            }
            Self::AgentFunctionResponse(v) => {
                env.insert("agentFunctionResponse".to_owned(), v.clone());
            }
        }
        Value::Object(env)
    }
}

/// Body of `createSurface`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSurfacePayload {
    pub surface_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_data_model: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub components: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_model: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

/// Body of `updateComponents`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateComponentsPayload {
    pub surface_id: String,
    pub components: Vec<Value>,
}

/// Body of `updateDataModel`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDataModelPayload {
    pub surface_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub value: Value,
}

/// Body of `deleteSurface`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSurfacePayload {
    pub surface_id: String,
}

/// Body of `callRendererFunction`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRendererFunctionPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface_id: Option<String>,
    pub function_call_id: String,
    pub call_function: Map<String, Value>,
}

/// Parsed view of an A2UI v1.0 component JSON object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ComponentInstance {
    pub id: String,
    pub component: String,
    #[serde(
        rename = "@catalogId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub catalog_id: Option<String>,
    /// Full component JSON object (including `@` envelope fields and component properties).
    pub raw: Map<String, Value>,
}

impl ComponentInstance {
    /// Returns a property value from the underlying JSON object.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.raw.get(key)
    }

    /// Parses a component object's identity envelope (`id`, `component`, optional `@catalogId`).
    pub fn from_object(map: &Map<String, Value>, pointer: &str) -> Result<Self, CoreError> {
        let id = map
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "id"),
                    "Component is missing a valid string 'id'",
                )
            })?;
        let component = map
            .get("component")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "component"),
                    "Component is missing a valid string 'component' type",
                )
            })?;
        let catalog_id = match map.get("@catalogId") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            Some(_) => {
                return Err(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "@catalogId"),
                    format!(
                        "Component '{id}' has an invalid '@catalogId' (must be a non-empty string)"
                    ),
                ));
            }
        };
        Ok(Self {
            id: id.to_owned(),
            component: component.to_owned(),
            catalog_id,
            raw: map.clone(),
        })
    }
}

/// Validates an A2UI v1.0 metadata envelope (`{ extensions?: { <UAX#31>: any } }`).
pub fn validate_envelope_metadata(
    value: &Value,
    pointer: &str,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
    let Some(map) = value.as_object() else {
        errors.push(
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "metadata must be an object",
            )
            .with_opt_surface_id(surface_id),
        );
        return;
    };
    for key in map.keys() {
        if key != "extensions" {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, key),
                    format!("Unexpected metadata key \"{key}\" (only \"extensions\" is allowed)"),
                )
                .with_opt_surface_id(surface_id),
            );
        }
    }
    if let Some(ext) = map.get("extensions") {
        let ext_ptr = join_pointer(pointer, "extensions");
        let Some(ext_map) = ext.as_object() else {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    ext_ptr,
                    "metadata.extensions must be an object",
                )
                .with_opt_surface_id(surface_id),
            );
            return;
        };
        for key in ext_map.keys() {
            if !is_valid_uax31_identifier(key) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(&ext_ptr, key),
                        format!(
                            "Invalid extension key \"{key}\": must be a valid UAX #31 identifier"
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }
    }
}

/// Extracts a flat array of A2UI v1.0 wire messages from a raw JSON payload, explicitly
/// rejecting wrapped `{ "messages": [...] }` containers and non-array inputs.
pub fn parse_message_batch(raw: &Value) -> Result<&[Value], CoreError> {
    if let Some(arr) = raw.as_array() {
        return Ok(arr.as_slice());
    }
    if raw
        .as_object()
        .is_some_and(|map| map.contains_key("messages"))
    {
        return Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            "",
            "Wrapped {\"messages\": [...]} envelopes are not supported in strict A2UI v1.0; expected a flat array of A2UI v1.0 messages",
        ));
    }
    Err(CoreError::validation(
        ErrorCode::SchemaInvalid,
        "",
        "Expected a flat array of A2UI v1.0 messages",
    ))
}

/// Parses and validates the wire envelope of one A2UI v1.0 message using strict defaults
/// ([`ParseMessageOptions::strict`], which rejects legacy `createSurface.theme`).
pub fn parse_message(value: &Value, pointer: &str) -> Result<A2uiMessage, Vec<CoreError>> {
    parse_message_with_options(value, pointer, ParseMessageOptions::strict())
}

/// Parses and validates the wire envelope of one A2UI v1.0 message with explicit [`ParseMessageOptions`].
///
/// In permissive mode (`options.strict_mode == false`), `createSurface.theme` is accepted and
/// dropped with zero errors so v1.0 surfaces remain theme-independent; all other unexpected keys
/// still fail closed.
pub fn parse_message_with_options(
    value: &Value,
    pointer: &str,
    options: ParseMessageOptions,
) -> Result<A2uiMessage, Vec<CoreError>> {
    let Some(map) = value.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            "Each message must be an object",
        )]);
    };

    match map.get("version") {
        None => {
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "version"),
                "Missing required version field",
            )]);
        }
        Some(Value::String(v)) if v == PROTOCOL_VERSION => {}
        Some(Value::String(v)) => {
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "version"),
                format!("Unsupported protocol version '{v}' (expected \"1.0\")"),
            )]);
        }
        Some(other) => {
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "version"),
                format!(
                    "Unsupported protocol version {} (expected \"1.0\")",
                    describe_untrusted_value(other)
                ),
            )]);
        }
    }

    let op_keys: Vec<&String> = map.keys().filter(|k| k.as_str() != "version").collect();
    if op_keys.len() != 1 {
        let msg = if op_keys.len() > 1 {
            format!(
                "Message contains multiple conflicting update actions: must contain exactly one v1.0 operation key, got {op_keys:?}"
            )
        } else {
            "Message envelope must contain exactly one v1.0 operation key, got []".to_owned()
        };
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            msg,
        )]);
    }

    if let Err(err) = validate_json_depth(value, MAX_GLOBAL_DEPTH, pointer) {
        return Err(vec![err]);
    }

    let op = op_keys[0].as_str();
    let body = &map[op];
    let op_ptr = join_pointer(pointer, op);

    match op {
        "createSurface" => {
            parse_create_surface(body, &op_ptr, options).map(A2uiMessage::CreateSurface)
        }
        "updateComponents" => {
            parse_update_components(body, &op_ptr).map(A2uiMessage::UpdateComponents)
        }
        "updateDataModel" => {
            parse_update_data_model(body, &op_ptr).map(A2uiMessage::UpdateDataModel)
        }
        "deleteSurface" => parse_delete_surface(body, &op_ptr).map(A2uiMessage::DeleteSurface),
        "callRendererFunction" => {
            parse_call_renderer_function(body, &op_ptr).map(A2uiMessage::CallRendererFunction)
        }
        "agentFunctionResponse" => Ok(A2uiMessage::AgentFunctionResponse(body.clone())),
        other => Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("action '{other}' is not supported in protocol version 1.0"),
        )]),
    }
}

fn check_allowed_keys(
    map: &Map<String, Value>,
    allowed: &[&str],
    op_name: &str,
    op_ptr: &str,
    errors: &mut Vec<CoreError>,
) {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, key),
                format!("Unexpected property \"{key}\" on {op_name}"),
            ));
        }
    }
}

fn parse_required_surface_id(
    map: &Map<String, Value>,
    op_name: &str,
    op_ptr: &str,
    errors: &mut Vec<CoreError>,
) -> Option<String> {
    match map.get("surfaceId") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::String(_)) => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, "surfaceId"),
                format!("{op_name}.surfaceId must be a non-empty string"),
            ));
            None
        }
        _ => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, "surfaceId"),
                format!("{op_name}.surfaceId must be a string (non-empty)"),
            ));
            None
        }
    }
}

fn parse_create_surface(
    body: &Value,
    op_ptr: &str,
    options: ParseMessageOptions,
) -> Result<CreateSurfacePayload, Vec<CoreError>> {
    let Some(map) = body.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            op_ptr,
            "createSurface must be an object",
        )]);
    };
    let mut errors = Vec::new();
    let allowed = if options.strict_mode {
        CREATE_SURFACE_KEYS
    } else {
        CREATE_SURFACE_KEYS_PERMISSIVE
    };
    check_allowed_keys(map, allowed, "createSurface", op_ptr, &mut errors);

    let Some(surface_id) = parse_required_surface_id(map, "createSurface", op_ptr, &mut errors)
    else {
        return Err(errors);
    };

    let catalog_id = match map.get("catalogId") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, "catalogId"),
                    "createSurface.catalogId must be a non-empty string",
                )
                .with_surface_id(&surface_id),
            );
            None
        }
    };

    let send_data_model = match map.get("sendDataModel") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, "sendDataModel"),
                    "createSurface.sendDataModel must be a boolean",
                )
                .with_surface_id(&surface_id),
            );
            None
        }
    };

    let data_model = match map.get("dataModel") {
        None => None,
        Some(Value::Object(obj)) => Some(obj.clone()),
        Some(_) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, "dataModel"),
                    "createSurface.dataModel must be an object",
                )
                .with_surface_id(&surface_id),
            );
            None
        }
    };

    let metadata = if let Some(meta) = map.get("metadata") {
        validate_envelope_metadata(
            meta,
            &join_pointer(op_ptr, "metadata"),
            Some(&surface_id),
            &mut errors,
        );
        Some(meta.clone())
    } else {
        None
    };

    let components = match map.get("components") {
        None => None,
        Some(Value::Array(arr)) if !arr.is_empty() => Some(arr.clone()),
        Some(_) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "/components",
                    "components must be a non-empty array",
                )
                .with_surface_id(&surface_id),
            );
            None
        }
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(CreateSurfacePayload {
        surface_id,
        catalog_id,
        send_data_model,
        components,
        data_model,
        metadata,
    })
}

fn parse_update_components(
    body: &Value,
    op_ptr: &str,
) -> Result<UpdateComponentsPayload, Vec<CoreError>> {
    let Some(map) = body.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            op_ptr,
            "updateComponents must be an object",
        )]);
    };
    let mut errors = Vec::new();
    check_allowed_keys(
        map,
        UPDATE_COMPONENTS_KEYS,
        "updateComponents",
        op_ptr,
        &mut errors,
    );

    let Some(surface_id) =
        parse_required_surface_id(map, "updateComponents", op_ptr, &mut errors)
    else {
        return Err(errors);
    };

    let components = match map.get("components") {
        Some(Value::Array(arr)) if !arr.is_empty() => arr.clone(),
        _ => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "/components",
                    "components must be a non-empty array",
                )
                .with_surface_id(&surface_id),
            );
            Vec::new()
        }
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(UpdateComponentsPayload {
        surface_id,
        components,
    })
}

fn parse_update_data_model(
    body: &Value,
    op_ptr: &str,
) -> Result<UpdateDataModelPayload, Vec<CoreError>> {
    let Some(map) = body.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            op_ptr,
            "updateDataModel must be an object",
        )]);
    };
    let mut errors = Vec::new();
    check_allowed_keys(
        map,
        UPDATE_DATA_MODEL_KEYS,
        "updateDataModel",
        op_ptr,
        &mut errors,
    );

    let Some(surface_id) = parse_required_surface_id(map, "updateDataModel", op_ptr, &mut errors)
    else {
        return Err(errors);
    };

    let value = match map.get("value") {
        Some(v) => v.clone(),
        None => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, "value"),
                    "Missing required property \"value\" on updateDataModel",
                )
                .with_surface_id(&surface_id),
            );
            Value::Null
        }
    };

    let path = match map.get("path") {
        None => None,
        Some(Value::String(p)) => {
            if !is_strict_json_pointer(p, true) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::InvalidPointer,
                        join_pointer(op_ptr, "path"),
                        format!("Invalid path syntax: '{p}'"),
                    )
                    .with_surface_id(&surface_id),
                );
            } else if let Some(forbidden) = find_forbidden_data_path_segment(p) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::ForbiddenPathSegment,
                        join_pointer(op_ptr, "path"),
                        format!("Forbidden path segment '{forbidden}' in path '{p}'"),
                    )
                    .with_surface_id(&surface_id),
                );
            }
            Some(p.clone())
        }
        Some(other) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::InvalidPointer,
                    join_pointer(op_ptr, "path"),
                    format!("Invalid path syntax: {}", describe_untrusted_value(other)),
                )
                .with_surface_id(&surface_id),
            );
            None
        }
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(UpdateDataModelPayload {
        surface_id,
        path,
        value,
    })
}

fn parse_delete_surface(
    body: &Value,
    op_ptr: &str,
) -> Result<DeleteSurfacePayload, Vec<CoreError>> {
    let Some(map) = body.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            op_ptr,
            "deleteSurface must be an object",
        )]);
    };
    let mut errors = Vec::new();
    check_allowed_keys(
        map,
        DELETE_SURFACE_KEYS,
        "deleteSurface",
        op_ptr,
        &mut errors,
    );

    let Some(surface_id) = parse_required_surface_id(map, "deleteSurface", op_ptr, &mut errors)
    else {
        return Err(errors);
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(DeleteSurfacePayload { surface_id })
}

fn parse_call_renderer_function(
    body: &Value,
    op_ptr: &str,
) -> Result<CallRendererFunctionPayload, Vec<CoreError>> {
    let Some(map) = body.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            op_ptr,
            "callRendererFunction must be an object",
        )]);
    };
    let mut errors = Vec::new();
    check_allowed_keys(
        map,
        CALL_RENDERER_FUNCTION_KEYS,
        "callRendererFunction",
        op_ptr,
        &mut errors,
    );

    let surface_id = match map.get("surfaceId") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, "surfaceId"),
                "callRendererFunction.surfaceId must be a string",
            ));
            None
        }
    };

    let function_call_id = match map.get("functionCallId").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, "functionCallId"),
                "callRendererFunction.functionCallId must be a non-empty string",
            ));
            String::new()
        }
    };

    let call_function = match map.get("callFunction").and_then(Value::as_object) {
        Some(obj) => obj.clone(),
        None => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(op_ptr, "callFunction"),
                "callRendererFunction.callFunction must be an object",
            ));
            Map::new()
        }
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(CallRendererFunctionPayload {
        surface_id,
        function_call_id,
        call_function,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn create_surface_theme_rejected_in_strict_mode_and_dropped_in_permissive_mode() {
        let with_theme = json!({
            "version": "1.0",
            "createSurface": {
                "surfaceId": "adapter_surface",
                "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
                "theme": { "primaryColor": "#FF00AA" },
                "components": [
                    { "id": "root", "component": "Text", "text": "Theme Independent v1.0" }
                ]
            }
        });
        let without_theme = json!({
            "version": "1.0",
            "createSurface": {
                "surfaceId": "adapter_surface",
                "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
                "components": [
                    { "id": "root", "component": "Text", "text": "Theme Independent v1.0" }
                ]
            }
        });

        // Strict default rejects legacy `theme`.
        let err = parse_message(&with_theme, "").expect_err("strict mode must reject theme");
        assert_eq!(err[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(err[0].pointer, "/createSurface/theme");

        // Permissive mode accepts and drops `theme`, producing the exact same payload as none.
        let permissive =
            parse_message_with_options(&with_theme, "", ParseMessageOptions::permissive())
                .expect("permissive mode must drop theme with 0 errors");
        let canonical = parse_message(&without_theme, "").expect("valid without theme");
        assert_eq!(permissive, canonical);
        assert!(
            permissive
                .to_wire_value()
                .pointer("/createSurface/theme")
                .is_none()
        );
    }

    #[test]
    fn permissive_mode_still_rejects_other_unknown_create_surface_keys() {
        let bad = json!({
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s1",
                "theme": { "primaryColor": "#FF00AA" },
                "bogusField": true
            }
        });
        let err = parse_message_with_options(&bad, "", ParseMessageOptions::permissive())
            .expect_err("non-theme unknown property must still fail closed");
        assert_eq!(err.len(), 1);
        assert_eq!(err[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(err[0].pointer, "/createSurface/bogusField");
    }

    #[test]
    fn wire_envelope_diagnostics_and_batch_parser() {
        let missing_ver = json!({ "createSurface": { "surfaceId": "s1" } });
        let errs = parse_message(&missing_ver, "/0").unwrap_err();
        assert!(errs[0].message.contains("Missing required version field"));

        let bad_ver = json!({ "version": "v99.0", "createSurface": { "surfaceId": "s1" } });
        let errs = parse_message(&bad_ver, "/0").unwrap_err();
        assert!(
            errs[0]
                .message
                .contains("Unsupported protocol version 'v99.0'")
        );

        let multi_op = json!({
            "version": "1.0",
            "createSurface": { "surfaceId": "s1" },
            "deleteSurface": { "surfaceId": "s1" }
        });
        let errs = parse_message(&multi_op, "/0").unwrap_err();
        assert!(
            errs[0]
                .message
                .contains("Message contains multiple conflicting update actions")
        );

        let v08_op = json!({ "version": "1.0", "beginRendering": { "surfaceId": "s1" } });
        let errs = parse_message(&v08_op, "/0").unwrap_err();
        assert!(
            errs[0]
                .message
                .contains("action 'beginRendering' is not supported in protocol version 1.0")
        );

        let non_str_sid = json!({ "version": "1.0", "createSurface": { "surfaceId": 12345 } });
        let errs = parse_message(&non_str_sid, "/0").unwrap_err();
        assert!(errs[0].message.contains("surfaceId must be a string"));

        let wrapped = json!({ "messages": [] });
        let err = parse_message_batch(&wrapped).unwrap_err();
        assert_eq!(err.code, ErrorCode::SchemaInvalid);
        assert!(err.message.contains("messages"));

        let non_array = json!("not-an-array");
        assert!(parse_message_batch(&non_array).is_err());

        let flat = json!([{"version": "1.0"}]);
        assert_eq!(parse_message_batch(&flat).unwrap().len(), 1);
    }
}
