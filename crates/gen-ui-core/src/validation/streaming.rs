use serde_json::Value;

use super::{PreparedBatch, SurfaceState, SurfaceValidator};
use crate::{A2uiMessage, CoreError, ErrorCode, ValidationConfig, parse_message};

/// One atomic stream of up to 1024 createSurface/updateComponents messages for a single surface.
/// A smaller policy message limit wins. Dropping the session cancels it.
/// Parsing and integrity checks are always strict, whatever the validator's own defaults allow.
#[derive(Debug)]
pub struct StreamingSurfaceSession {
    surface_id: String,
    validator: SurfaceValidator,
    batch: PreparedBatch,
    count: usize,
    preview: Option<SurfaceState>,
    pending: Vec<CoreError>,
    failed: Vec<CoreError>,
}

impl StreamingSurfaceSession {
    #[must_use]
    pub fn new(validator: &SurfaceValidator, surface_id: &str) -> Self {
        let mut validator = validator.clone();
        let batch = PreparedBatch {
            surfaces: std::mem::take(&mut validator.surfaces),
            next_rev: validator.last_rev + 1,
            base_generation: validator.generation.clone(),
        };
        Self {
            surface_id: surface_id.to_owned(),
            validator,
            batch,
            count: 0,
            preview: None,
            pending: Vec::new(),
            failed: Vec::new(),
        }
    }

    /// Stages a complete wire message. Any rejected message invalidates the whole session.
    pub fn push_message(&mut self, message: &Value) -> Result<(), Vec<CoreError>> {
        if self.failed.is_empty()
            && let Err(errors) = self.stage(message)
        {
            self.failed = errors;
            self.preview = None;
        }
        if !self.failed.is_empty() {
            return Err(self.failed.clone());
        }
        Ok(())
    }

    fn stage(&mut self, message: &Value) -> Result<(), Vec<CoreError>> {
        const MAX_MESSAGES: usize = 1024;
        let limit = self
            .validator
            .policy
            .max_messages
            .map_or(MAX_MESSAGES, |n| n.min(MAX_MESSAGES));
        if self.count >= limit {
            return Err(vec![CoreError::policy(
                ErrorCode::MaxMessagesExceeded,
                "",
                format!("Stream exceeds {limit} messages"),
            )]);
        }
        let pointer = format!("/{}", self.count);
        let parsed = parse_message(message, &pointer)?;
        let mut errors = Vec::new();
        let strict = ValidationConfig::strict();
        match parsed {
            A2uiMessage::CreateSurface(p) if p.surface_id == self.surface_id => {
                self.validator.apply_create_surface(
                    p,
                    &format!("{pointer}/createSurface"),
                    self.batch.next_rev,
                    strict,
                    false,
                    &mut self.batch.surfaces,
                    &mut errors,
                );
            }
            A2uiMessage::UpdateComponents(p) if p.surface_id == self.surface_id => {
                self.validator.apply_update_components(
                    p,
                    &format!("{pointer}/updateComponents"),
                    self.batch.next_rev,
                    strict,
                    false,
                    &mut self.batch.surfaces,
                    &mut errors,
                );
            }
            _ => {
                let error = CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    "Expected createSurface or updateComponents targeting the streaming surface",
                );
                return Err(vec![error.with_surface_id(&self.surface_id)]);
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }
        self.count += 1;
        let surface = &self.batch.surfaces[&self.surface_id];
        // Empty surfaces are valid A2UI containers, but a stream must yield a drawable root.
        if surface.components.is_empty() {
            self.pending = vec![
                CoreError::validation(
                    ErrorCode::MissingRoot,
                    "/components",
                    "The stream has no root component yet",
                )
                .with_surface_id(&self.surface_id),
            ];
            return Ok(());
        }
        let integrity = self.validator.run_surface_topology(surface, strict, true);
        if integrity.is_empty() {
            self.preview = Some(surface.clone());
        } else if integrity.iter().any(|err| {
            !matches!(
                err.code,
                ErrorCode::MissingRoot | ErrorCode::DanglingReference | ErrorCode::OrphanComponent
            )
        }) {
            return Err(integrity);
        }
        self.pending = integrity;
        Ok(())
    }

    /// The last complete snapshot. Unresolved references never reach the reader.
    #[must_use]
    pub fn preview(&self) -> Option<&SurfaceState> {
        self.preview.as_ref()
    }

    /// Publishes exactly one revision if the final snapshot is complete and the base is current.
    pub fn finish(self, validator: &mut SurfaceValidator) -> Result<u64, Vec<CoreError>> {
        if !self.failed.is_empty() {
            return Err(self.failed);
        }
        if self.count == 0 {
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                "",
                "Cannot commit an empty stream",
            )]);
        }
        if !self.pending.is_empty() {
            return Err(self.pending);
        }
        validator
            .commit_prepared(self.batch)
            .map_err(|err| vec![err])
    }
}
