//! Hardware profile parsing, validation, and auto-detection for `lc-router`.

use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

use lc_core::LcError;
use lc_sovereignty::{validate_local_url, DEFAULT_ALLOWED_HOSTS};

/// Known hardware profile identifiers supported by LocalCodex.
const KNOWN_PROFILE_IDS: &[&str] = &[
    "metal-24gb",
    "cuda-8gb",
    "cuda-24gb",
    "cuda-48gb",
    "cuda-80gb",
];

/// Logical model role routed by the hardware-aware scheduler.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelRole {
    Planner,
    Coder,
    Vision,
    Ocr,
    Fast,
    Embedder,
    Heavy,
}

impl ModelRole {
    /// Returns the lowercase canonical string name for this role.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Planner => "planner",
            Self::Coder => "coder",
            Self::Vision => "vision",
            Self::Ocr => "ocr",
            Self::Fast => "fast",
            Self::Embedder => "embedder",
            Self::Heavy => "heavy",
        }
    }

    /// Returns `true` for heavy VRAM-resident roles subject to swap locks.
    ///
    /// `Planner`, `Coder`, `Vision`, and `Heavy` are heavy by default; `Ocr`, `Fast`, and
    /// `Embedder` are exempt unless overridden via `is_heavy: true` in the profile YAML.
    pub fn is_heavy(&self) -> bool {
        matches!(
            self,
            Self::Planner | Self::Coder | Self::Vision | Self::Heavy
        )
    }

    fn from_key(key: &str) -> Option<Self> {
        match key {
            "planner" => Some(Self::Planner),
            "coder" => Some(Self::Coder),
            "vision" => Some(Self::Vision),
            "ocr" => Some(Self::Ocr),
            "fast" => Some(Self::Fast),
            "embedder" => Some(Self::Embedder),
            "heavy" => Some(Self::Heavy),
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
    pub think: Option<bool>,
    pub is_heavy: Option<bool>,
}

impl ModelSpec {
    /// Returns whether this model is treated as heavy for swap-lock eviction.
    ///
    /// Uses the explicit `is_heavy` override from the profile YAML when set,
    /// otherwise falls back to [`ModelRole::is_heavy`].
    pub fn effective_is_heavy(&self) -> bool {
        self.is_heavy.unwrap_or_else(|| self.role.is_heavy())
    }
}

/// Full hardware profile parsed from `config/profiles/*.yaml`.
#[derive(Debug, Clone, PartialEq)]
pub struct HardwareProfile {
    pub profile_id: String,
    pub backend: String,
    pub memory_gb: Option<u32>,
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

/// Maps detected NVIDIA GPU VRAM in MiB to a LocalCodex CUDA profile ID.
pub fn select_profile_from_vram_mb(vram_mb: u64) -> &'static str {
    if vram_mb >= 70_000 {
        "cuda-80gb"
    } else if vram_mb >= 40_000 {
        "cuda-48gb"
    } else if vram_mb >= 20_000 {
        "cuda-24gb"
    } else {
        "cuda-8gb"
    }
}

/// Safely probes total VRAM (in MiB) from `nvidia-smi`, returning `None` if unavailable or invalid.
fn probe_nvidia_vram_mb() -> Option<u64> {
    let output = Command::new("nvidia-smi")
        .args(["--query-gpu=memory.total", "--format=csv,noheader,nounits"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout.lines().find_map(|line| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            None
        } else {
            trimmed.parse::<u64>().ok()
        }
    })
}

/// Detects the active hardware profile identifier.
///
/// Precedence:
/// 1. `HARDWARE_PROFILE` env var if it matches a known profile ID (trimmed).
/// 2. Apple Silicon macOS => `"metal-24gb"`.
/// 3. NVIDIA GPU VRAM via `nvidia-smi` => [`select_profile_from_vram_mb`].
/// 4. Windows fallback => `"cuda-8gb"`.
/// 5. macOS fallback => `"metal-24gb"`.
/// 6. General fallback => `"cuda-8gb"`.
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
        return "metal-24gb";
    }
    if let Some(vram_mb) = probe_nvidia_vram_mb() {
        return select_profile_from_vram_mb(vram_mb);
    }
    if cfg!(target_os = "windows") {
        return "cuda-8gb";
    }
    if cfg!(target_os = "macos") {
        return "metal-24gb";
    }
    "cuda-8gb"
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
    think: Option<bool>,
    is_heavy: Option<bool>,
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
            think: self.think,
            is_heavy: self.is_heavy,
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
    let mut memory_gb: Option<u32> = None;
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
                        "memory_gb" if !val_str.is_empty() => {
                            let parsed = val_str.parse::<u32>().map_err(|e| {
                                LcError::Config(format!(
                                    "invalid hardware.memory_gb '{val_str}': {e}"
                                ))
                            })?;
                            memory_gb = Some(parsed);
                        }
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
                        "think" => {
                            builder.think = Some(parse_bool("think", &val_str)?);
                        }
                        "is_heavy" => {
                            builder.is_heavy = Some(parse_bool("is_heavy", &val_str)?);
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
        memory_gb,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_profile_from_vram_mb_tiers() {
        assert_eq!(select_profile_from_vram_mb(4_096), "cuda-8gb");
        assert_eq!(select_profile_from_vram_mb(8_192), "cuda-8gb");
        assert_eq!(select_profile_from_vram_mb(19_999), "cuda-8gb");
        assert_eq!(select_profile_from_vram_mb(20_000), "cuda-24gb");
        assert_eq!(select_profile_from_vram_mb(24_576), "cuda-24gb");
        assert_eq!(select_profile_from_vram_mb(39_999), "cuda-24gb");
        assert_eq!(select_profile_from_vram_mb(40_000), "cuda-48gb");
        assert_eq!(select_profile_from_vram_mb(49_152), "cuda-48gb");
        assert_eq!(select_profile_from_vram_mb(69_999), "cuda-48gb");
        assert_eq!(select_profile_from_vram_mb(70_000), "cuda-80gb");
        assert_eq!(select_profile_from_vram_mb(81_920), "cuda-80gb");
    }

    #[test]
    fn parses_memory_gb_think_and_is_heavy() {
        let yaml = r#"
profile_id: cuda-8gb
hardware:
  backend: cuda
  memory_gb: 8
  swap_policy: single_active_heavy
  max_concurrency: 1
  prefix_caching: true
models:
  planner:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: qwen3:8b
    context_limit: 8192
    supports_tools: true
    think: true
    is_heavy: true
  fast:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: qwen3:4b
    context_limit: 4096
    supports_tools: true
    think: false
    is_heavy: true
  embedder:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: nomic-embed-text
    supports_tools: false
"#;

        let profile = parse_hardware_profile(yaml).expect("profile should parse");
        assert_eq!(profile.profile_id, "cuda-8gb");
        assert_eq!(profile.memory_gb, Some(8));

        let planner = profile.model_for(ModelRole::Planner).unwrap();
        assert_eq!(planner.context_limit, Some(8192));
        assert_eq!(planner.think, Some(true));
        assert_eq!(planner.is_heavy, Some(true));
        assert!(planner.effective_is_heavy());

        let fast = profile.model_for(ModelRole::Fast).unwrap();
        assert_eq!(fast.context_limit, Some(4096));
        assert_eq!(fast.think, Some(false));
        assert_eq!(fast.is_heavy, Some(true));
        assert!(fast.effective_is_heavy());

        let embedder = profile.model_for(ModelRole::Embedder).unwrap();
        assert_eq!(embedder.think, None);
        assert_eq!(embedder.is_heavy, None);
        assert!(!embedder.effective_is_heavy());
    }

    #[test]
    fn parses_ocr_and_heavy_roles_with_effective_is_heavy() {
        assert_eq!(ModelRole::Ocr.as_str(), "ocr");
        assert_eq!(ModelRole::Heavy.as_str(), "heavy");
        assert!(!ModelRole::Ocr.is_heavy());
        assert!(ModelRole::Heavy.is_heavy());
        assert_eq!(ModelRole::from_key("ocr"), Some(ModelRole::Ocr));
        assert_eq!(ModelRole::from_key("heavy"), Some(ModelRole::Heavy));

        let yaml = r#"
profile_id: metal-24gb
hardware:
  backend: metal
  memory_gb: 24
  swap_policy: single_active_heavy
  max_concurrency: 1
  prefix_caching: true
models:
  ocr:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: glm-ocr:q8_0
    supports_vision: true
    supports_tools: false
    is_heavy: false
  heavy:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: gemma4:26b
    supports_vision: true
    supports_tools: true
    is_heavy: true
"#;

        let profile = parse_hardware_profile(yaml).expect("profile with ocr and heavy should parse");
        let ocr = profile.model_for(ModelRole::Ocr).expect("ocr role present");
        assert_eq!(ocr.model_id, "glm-ocr:q8_0");
        assert!(!ocr.effective_is_heavy());

        let heavy = profile.model_for(ModelRole::Heavy).expect("heavy role present");
        assert_eq!(heavy.model_id, "gemma4:26b");
        assert!(heavy.effective_is_heavy());
    }
}
