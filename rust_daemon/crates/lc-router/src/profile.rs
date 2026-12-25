//! Hardware profile parsing, validation, and auto-detection for `lc-router`.

use std::env;
use std::fs;
use std::path::Path;

use lc_core::LcError;
use lc_sovereignty::{validate_local_url, DEFAULT_ALLOWED_HOSTS};

/// Known hardware profile identifiers supported by LocalCodex.
const KNOWN_PROFILE_IDS: &[&str] = &["metal-24gb", "cuda-24gb", "cuda-48gb", "cuda-80gb"];

/// Logical model role routed by the hardware-aware scheduler.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelRole {
    Planner,
    Coder,
    Vision,
    Fast,
    Embedder,
}

impl ModelRole {
    /// Returns the lowercase canonical string name for this role.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Planner => "planner",
            Self::Coder => "coder",
            Self::Vision => "vision",
            Self::Fast => "fast",
            Self::Embedder => "embedder",
        }
    }

    /// Returns `true` for heavy VRAM-resident roles subject to swap locks.
    ///
    /// `Planner`, `Coder`, and `Vision` are heavy; `Fast` and `Embedder` are exempt.
    pub fn is_heavy(&self) -> bool {
        matches!(self, Self::Planner | Self::Coder | Self::Vision)
    }

    fn from_key(key: &str) -> Option<Self> {
        match key {
            "planner" => Some(Self::Planner),
            "coder" => Some(Self::Coder),
            "vision" => Some(Self::Vision),
            "fast" => Some(Self::Fast),
            "embedder" => Some(Self::Embedder),
            _ => None,
        }
    }
}

/// Memory residency policy governing heavy model eviction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwapPolicy {
    /// Only one heavy model (`Planner`, `Coder`, or `Vision`) may remain loaded at a time.
    SingleActiveHeavy,
    /// All models remain concurrently resident with zero swaps.
    ConcurrentResident,
}

impl SwapPolicy {
    /// Returns the canonical snake_case policy string.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::SingleActiveHeavy => "single_active_heavy",
            Self::ConcurrentResident => "concurrent_resident",
        }
    }

    fn from_yaml(value: &str) -> Result<Self, LcError> {
        match value {
            "single_active_heavy" => Ok(Self::SingleActiveHeavy),
            "concurrent_resident" => Ok(Self::ConcurrentResident),
            other => Err(LcError::Config(format!(
                "unsupported hardware.swap_policy '{other}'"
            ))),
        }
    }
}

/// Specification for a single model binding within a [`HardwareProfile`].
#[derive(Debug, Clone, PartialEq)]
pub struct ModelSpec {
    pub role: ModelRole,
    pub provider: String,
    pub base_url: Option<String>,
    pub model_id: String,
    pub context_limit: Option<u32>,
    pub tool_grammar: Option<String>,
    pub supports_tools: bool,
    pub supports_vision: bool,
    pub vram_gb: Option<f64>,
}

/// Full hardware profile parsed from `config/profiles/*.yaml`.
#[derive(Debug, Clone, PartialEq)]
pub struct HardwareProfile {
    pub profile_id: String,
    pub backend: String,
    pub swap_policy: SwapPolicy,
    pub max_concurrency: u32,
    pub prefix_caching: bool,
    pub models: Vec<ModelSpec>,
}

impl HardwareProfile {
    /// Returns the model specification assigned to `role`, if configured.
    pub fn model_for(&self, role: ModelRole) -> Option<&ModelSpec> {
        self.models.iter().find(|spec| spec.role == role)
    }
}

/// Detects the active hardware profile identifier.
///
/// Uses `HARDWARE_PROFILE` when it matches one of the known profile IDs; otherwise
/// selects `"metal-24gb"` on Apple Silicon macOS and defaults to `"metal-24gb"`.
pub fn detect_profile_id() -> &'static str {
    if let Ok(val) = env::var("HARDWARE_PROFILE") {
        let trimmed = val.trim();
        for &known in KNOWN_PROFILE_IDS {
            if trimmed == known {
                return known;
            }
        }
    }
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "metal-24gb"
    } else {
        "metal-24gb"
    }
}

#[derive(Default)]
struct ModelBuilder {
    role: Option<ModelRole>,
    provider: Option<String>,
    base_url: Option<String>,
    model_id: Option<String>,
    context_limit: Option<u32>,
    tool_grammar: Option<String>,
    supports_tools: bool,
    supports_vision: bool,
    vram_gb: Option<f64>,
}

impl ModelBuilder {
    fn new(role: ModelRole) -> Self {
        Self {
            role: Some(role),
            ..Self::default()
        }
    }

    fn finish(self) -> Result<ModelSpec, LcError> {
        let role = self
            .role
            .ok_or_else(|| LcError::Config("internal error: model builder missing role".into()))?;
        let provider = self.provider.ok_or_else(|| {
            LcError::Config(format!(
                "missing required field: models.{}.provider",
                role.as_str()
            ))
        })?;
        let model_id = self.model_id.ok_or_else(|| {
            LcError::Config(format!(
                "missing required field: models.{}.model_id",
                role.as_str()
            ))
        })?;

        Ok(ModelSpec {
            role,
            provider,
            base_url: self.base_url,
            model_id,
            context_limit: self.context_limit,
            tool_grammar: self.tool_grammar,
            supports_tools: self.supports_tools,
            supports_vision: self.supports_vision,
            vram_gb: self.vram_gb,
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Section {
    Root,
    Hardware,
    Models,
}

/// Strips an inline YAML comment outside of single/double quotes and trims whitespace.
fn strip_yaml_comment(raw: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_escaped = false;

    for (idx, ch) in raw.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single && !prev_escaped => in_double = !in_double,
            '#' if !in_single && !in_double => return raw[..idx].trim(),
            _ => {}
        }
        prev_escaped = in_double && ch == '\\' && !prev_escaped;
    }

    raw.trim()
}

/// Removes matching surrounding single or double quotes from a YAML scalar.
fn unquote_yaml(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

fn parse_bool(key: &str, value: &str) -> Result<bool, LcError> {
    match value {
        "true" | "True" | "TRUE" => Ok(true),
        "false" | "False" | "FALSE" => Ok(false),
        other => Err(LcError::Config(format!(
            "invalid boolean '{other}' for field '{key}'"
        ))),
    }
}

fn flush_model(
    current: &mut Option<ModelBuilder>,
    models: &mut Vec<ModelSpec>,
) -> Result<(), LcError> {
    if let Some(builder) = current.take() {
        models.push(builder.finish()?);
    }
    Ok(())
}

/// Parses a [`HardwareProfile`] from a YAML string using pure Rust `std`.
///
/// Validates every configured `base_url` against [`DEFAULT_ALLOWED_HOSTS`] via
/// [`lc_sovereignty::validate_local_url`] so external endpoints fail fast on load.
pub fn parse_hardware_profile(yaml: &str) -> Result<HardwareProfile, LcError> {
    let mut profile_id: Option<String> = None;
    let mut backend: Option<String> = None;
    let mut swap_policy: Option<SwapPolicy> = None;
    let mut max_concurrency: Option<u32> = None;
    let mut prefix_caching = false;
    let mut models: Vec<ModelSpec> = Vec::new();
    let mut current_model: Option<ModelBuilder> = None;
    let mut section = Section::Root;

    for raw_line in yaml.lines() {
        let stripped = strip_yaml_comment(raw_line);
        if stripped.is_empty() {
            continue;
        }

        let indent = raw_line.chars().take_while(|c| *c == ' ').count();

        if indent == 0 {
            flush_model(&mut current_model, &mut models)?;
            if let Some(rest) = stripped.strip_prefix("hardware:") {
                if rest.trim().is_empty() {
                    section = Section::Hardware;
                    continue;
                }
            }
            if let Some(rest) = stripped.strip_prefix("models:") {
                if rest.trim().is_empty() {
                    section = Section::Models;
                    continue;
                }
            }
            section = Section::Root;

            if let Some((key, value)) = stripped.split_once(':') {
                if key.trim() == "profile_id" {
                    let parsed = unquote_yaml(value);
                    if !parsed.is_empty() {
                        profile_id = Some(parsed);
                    }
                }
            }
            continue;
        }

        match section {
            Section::Root => {}
            Section::Hardware => {
                if let Some((key, value)) = stripped.split_once(':') {
                    let key = key.trim();
                    let val_str = unquote_yaml(value);
                    match key {
                        "backend" if !val_str.is_empty() => backend = Some(val_str),
                        "swap_policy" if !val_str.is_empty() => {
                            swap_policy = Some(SwapPolicy::from_yaml(&val_str)?);
                        }
                        "max_concurrency" if !val_str.is_empty() => {
                            let parsed = val_str.parse::<u32>().map_err(|e| {
                                LcError::Config(format!(
                                    "invalid hardware.max_concurrency '{val_str}': {e}"
                                ))
                            })?;
                            max_concurrency = Some(parsed);
                        }
                        "prefix_caching" if !val_str.is_empty() => {
                            prefix_caching = parse_bool("hardware.prefix_caching", &val_str)?;
                        }
                        _ => {}
                    }
                }
            }
            Section::Models => {
                if indent <= 2 {
                    flush_model(&mut current_model, &mut models)?;
                    if let Some((key, rest)) = stripped.split_once(':') {
                        if rest.trim().is_empty() {
                            let key = key.trim();
                            if let Some(role) = ModelRole::from_key(key) {
                                current_model = Some(ModelBuilder::new(role));
                            }
                        }
                    }
                    continue;
                }

                if let (Some(builder), Some((key, value))) =
                    (current_model.as_mut(), stripped.split_once(':'))
                {
                    let key = key.trim();
                    let val_str = unquote_yaml(value);
                    if val_str.is_empty() {
                        continue;
                    }
                    match key {
                        "provider" => builder.provider = Some(val_str),
                        "base_url" => {
                            validate_local_url(&val_str, DEFAULT_ALLOWED_HOSTS)?;
                            builder.base_url = Some(val_str);
                        }
                        "model_id" => builder.model_id = Some(val_str),
                        "context_limit" => {
                            let parsed = val_str.parse::<u32>().map_err(|e| {
                                LcError::Config(format!("invalid context_limit '{val_str}': {e}"))
                            })?;
                            builder.context_limit = Some(parsed);
                        }
                        "tool_grammar" => builder.tool_grammar = Some(val_str),
                        "supports_tools" => {
                            builder.supports_tools = parse_bool("supports_tools", &val_str)?;
                        }
                        "supports_vision" => {
                            builder.supports_vision = parse_bool("supports_vision", &val_str)?;
                        }
                        "vram_gb" => {
                            let parsed = val_str.parse::<f64>().map_err(|e| {
                                LcError::Config(format!("invalid vram_gb '{val_str}': {e}"))
                            })?;
                            builder.vram_gb = Some(parsed);
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    flush_model(&mut current_model, &mut models)?;

    let profile_id =
        profile_id.ok_or_else(|| LcError::Config("missing required field: profile_id".into()))?;
    let backend = backend
        .ok_or_else(|| LcError::Config("missing required field: hardware.backend".into()))?;
    let swap_policy = swap_policy
        .ok_or_else(|| LcError::Config("missing required field: hardware.swap_policy".into()))?;
    let max_concurrency = max_concurrency.ok_or_else(|| {
        LcError::Config("missing required field: hardware.max_concurrency".into())
    })?;

    Ok(HardwareProfile {
        profile_id,
        backend,
        swap_policy,
        max_concurrency,
        prefix_caching,
        models,
    })
}

/// Loads, parses, and validates a [`HardwareProfile`] from a YAML file on disk.
pub fn load_hardware_profile(path: &Path) -> Result<HardwareProfile, LcError> {
    let content = fs::read_to_string(path)
        .map_err(|e| LcError::Io(format!("failed to read profile '{}': {e}", path.display())))?;
    parse_hardware_profile(&content)
}
