//! Compact tool catalog and read/mutating batch partitioning.

use std::fmt::Write as _;

use lc_policy::ToolRequest;

/// Concurrency/safety classification of a tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolSafety {
    ReadSafe,
    Mutating,
}

/// Static metadata describing an eager or lazily loaded tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolDef {
    pub name: &'static str,
    pub summary: &'static str,
    pub safety: ToolSafety,
    pub eager: bool,
}

/// Exact 6 core eager tools always present in the prompt.
pub const EAGER_TOOLS: &[ToolDef] = &[
    ToolDef {
        name: "fs.read",
        summary: "Read file contents from workspace.",
        safety: ToolSafety::ReadSafe,
        eager: true,
    },
    ToolDef {
        name: "fs.edit",
        summary: "Apply targeted patch edits to a file.",
        safety: ToolSafety::Mutating,
        eager: true,
    },
    ToolDef {
        name: "fs.write",
        summary: "Create or overwrite a workspace file.",
        safety: ToolSafety::Mutating,
        eager: true,
    },
    ToolDef {
        name: "fs.search",
        summary: "Search workspace files by pattern.",
        safety: ToolSafety::ReadSafe,
        eager: true,
    },
    ToolDef {
        name: "kb.search",
        summary: "Query local offline knowledge base.",
        safety: ToolSafety::ReadSafe,
        eager: true,
    },
    ToolDef {
        name: "tools.load",
        summary: "Load schema for a lazy domain tool.",
        safety: ToolSafety::ReadSafe,
        eager: true,
    },
];

/// Domain MCP tools discovered lazily via `tools.load`.
pub const LAZY_CATALOG: &[ToolDef] = &[
    ToolDef {
        name: "pdf.inspect",
        summary: "Inspect PDF page count and metadata.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "pdf.ocr_page",
        summary: "Run local OCR on a PDF page.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "pid.tile_image",
        summary: "Tile a P&ID drawing for inspection.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "vision.analyze_tile",
        summary: "Analyze a tiled image with local VLM.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "python.exec",
        summary: "Run Python inside --network none sandbox.",
        safety: ToolSafety::Mutating,
        eager: false,
    },
    ToolDef {
        name: "docx.create_from_template",
        summary: "Generate DOCX deliverable from template.",
        safety: ToolSafety::Mutating,
        eager: false,
    },
    ToolDef {
        name: "xlsx.build_workbook",
        summary: "Build XLSX spreadsheet deliverable.",
        safety: ToolSafety::Mutating,
        eager: false,
    },
    ToolDef {
        name: "libreoffice.to_pdf",
        summary: "Convert office document to PDF offline.",
        safety: ToolSafety::Mutating,
        eager: false,
    },
    ToolDef {
        name: "kb.overview",
        summary: "Inspect local knowledge base corpus overview and categories.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "kb.verify_citations",
        summary: "Verify generated claims against retrieved KB chunk citations.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
    ToolDef {
        name: "skill.read",
        summary: "Read a local skill specification.",
        safety: ToolSafety::ReadSafe,
        eager: false,
    },
];

/// Looks up a tool definition across both [`EAGER_TOOLS`] and [`LAZY_CATALOG`].
pub fn lookup_tool(name: &str) -> Option<&'static ToolDef> {
    let trimmed = name.trim();
    EAGER_TOOLS
        .iter()
        .chain(LAZY_CATALOG.iter())
        .find(|def| def.name == trimmed)
}

/// Returns `true` only for known [`ToolSafety::ReadSafe`] tools; unknown tools fail-closed.
pub fn is_read_safe_tool(name: &str) -> bool {
    matches!(lookup_tool(name), Some(def) if def.safety == ToolSafety::ReadSafe)
}

/// Renders a compact prompt catalog suitable for local 16K–24K context windows.
pub fn render_compact_catalog() -> String {
    let mut out = String::new();
    let _ = writeln!(out, "EAGER:");
    for tool in EAGER_TOOLS {
        let mode = match tool.safety {
            ToolSafety::ReadSafe => "R",
            ToolSafety::Mutating => "W",
        };
        let _ = writeln!(out, "- {} [{mode}]: {}", tool.name, tool.summary);
    }
    let _ = writeln!(out, "LAZY (load via tools.load):");
    for tool in LAZY_CATALOG {
        let mode = match tool.safety {
            ToolSafety::ReadSafe => "R",
            ToolSafety::Mutating => "W",
        };
        let _ = writeln!(out, "- {} [{mode}]: {}", tool.name, tool.summary);
    }
    out
}

/// Partitions a batch of tool requests into `(read_safe, mutating)`.
///
/// Read-safe calls may execute concurrently; mutating and unknown calls are grouped
/// for serial execution (fail-closed).
pub fn partition_batch<'a>(
    requests: &'a [ToolRequest],
) -> (Vec<&'a ToolRequest>, Vec<&'a ToolRequest>) {
    let mut read_safe = Vec::new();
    let mut mutating = Vec::new();

    for req in requests {
        if is_read_safe_tool(&req.tool_name) {
            read_safe.push(req);
        } else {
            mutating.push(req);
        }
    }

    (read_safe, mutating)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lazy_catalog_exposes_kb_overview_and_verify_citations() {
        for name in ["kb.overview", "kb.verify_citations"] {
            let def = lookup_tool(name).expect("lazy KB tool must be registered");
            assert!(!def.eager, "{name} should stay in LAZY_CATALOG");
            assert_eq!(def.safety, ToolSafety::ReadSafe);
            assert!(is_read_safe_tool(name));
        }

        let catalog = render_compact_catalog();
        assert!(catalog.contains("kb.overview [R]"));
        assert!(catalog.contains("kb.verify_citations [R]"));

        let batch = vec![
            ToolRequest::new("kb.overview", "{}"),
            ToolRequest::new("kb.verify_citations", "{}"),
            ToolRequest::new("unknown.tool", "{}"),
        ];
        let (reads, writes) = partition_batch(&batch);
        assert_eq!(reads.len(), 2);
        assert_eq!(writes.len(), 1);
    }
}
