import { useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ExternalArrowIcon } from "./Icons";

interface MarkdownRendererProps {
  content: string;
}

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:")
  );
}

/**
 * Parse inline markdown safely into React nodes (zero dangerouslySetInnerHTML).
 * Handles: **bold**, *italic*, ~~strike~~, `code`, [label](url).
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\[[^\]]+\]\([^)]+\)|(?<!\*)\*(?!\s)[^*]+?(?<!\s)\*(?!\*))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-[#09090b]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key} className="text-[#71717a] line-through">
          {token.slice(2, -2)}
        </del>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="font-mono-data rounded-[5px] border border-[#dcdce2] bg-[#f1f1f3] px-1.5 py-[1px] text-[12px] text-[#09090b]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch && isSafeUrl(linkMatch[2])) {
        nodes.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 text-[#1d4ed8] underline decoration-[#1d4ed8]/30 underline-offset-2 transition-colors hover:text-[#09090b] hover:decoration-[#09090b]"
          >
            <span>{linkMatch[1]}</span>
            <ExternalArrowIcon className="h-3 w-3 shrink-0 opacity-70" />
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-[#27272a]">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const lineCount = code ? code.split("\n").length : 0;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div className="surface-ide my-4 overflow-hidden">
      <div className="flex items-center justify-between border-b border-[#252a34] bg-[#161920] px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="font-mono-data rounded-[4px] border border-[#2c3340] bg-[#1c202a] px-1.5 py-[1px] text-[10.5px] font-medium text-[#cbd2de]">
            {lang || "text"}
          </span>
          {lineCount > 1 && (
            <span className="font-mono-data text-[10.5px] text-[#8b93a5]">
              {lineCount}L
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? "Code copied" : "Copy code"}
          className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
            copied
              ? "border-[#1f5132] bg-[#122a1c] text-[#4ade80]"
              : "border-transparent text-[#8b93a5] hover:border-[#2c3340] hover:bg-[#1f2430] hover:text-[#e4e7ec]"
          }`}
        >
          {copied ? (
            <>
              <CheckIcon className="h-3 w-3" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <CopyIcon className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="font-mono-data overflow-x-auto bg-[#0f1115] px-3.5 py-3 text-[12px] leading-[1.6] text-[#e4e7ec]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownRenderer({ content }: MarkdownRendererProps) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <CodeBlock key={`code-${i}`} lang={lang} code={codeLines.join("\n")} />,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="my-5 border-[#e4e4e7]" />);
      i++;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      if (level === 1) {
        blocks.push(
          <h1
            key={`h1-${i}`}
            className="mt-6 mb-2.5 border-b border-[#e4e4e7] pb-2 text-[20px] font-semibold tracking-[-0.025em] text-[#09090b] first:mt-0"
          >
            {renderInline(text, `h1-${i}`)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={`h2-${i}`}
            className="mt-5 mb-1.5 text-[16px] font-semibold tracking-[-0.02em] text-[#09090b] first:mt-0"
          >
            {renderInline(text, `h2-${i}`)}
          </h2>,
        );
      } else if (level === 3) {
        blocks.push(
          <h3
            key={`h3-${i}`}
            className="mt-4 mb-1 text-[14px] font-semibold tracking-[-0.015em] text-[#09090b] first:mt-0"
          >
            {renderInline(text, `h3-${i}`)}
          </h3>,
        );
      } else {
        blocks.push(
          <h4
            key={`h4-${i}`}
            className="mt-4 mb-1 text-[11.5px] font-semibold tracking-[0.04em] text-[#52525b] uppercase first:mt-0"
          >
            {renderInline(text, `h4-${i}`)}
          </h4>,
        );
      }
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="my-3.5 rounded-r-md border-l-2 border-[#09090b]/25 bg-[#f6f6f7] py-2 pr-3 pl-3.5 text-[13px] leading-relaxed text-[#52525b]"
        >
          {renderInline(quoteLines.join(" "), `bq-${i}`)}
        </blockquote>,
      );
      continue;
    }

    // Markdown table
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]+\|?$/.test(lines[i + 1].trim())
    ) {
      const splitRow = (r: string) =>
        r
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(line);
      const alignments = splitRow(lines[i + 1]).map((cell) => {
        if (cell.startsWith(":") && cell.endsWith(":")) return "text-center";
        if (cell.endsWith(":")) return "text-right";
        return "text-left";
      });
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push(
        <div
          key={`tbl-${i}`}
          className="surface-card my-4 overflow-x-auto"
        >
          <table className="w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e4e7] bg-[#f6f6f7]">
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className={`px-3 py-2 text-[11px] font-semibold tracking-[0.02em] text-[#52525b] ${
                      alignments[hi] || "text-left"
                    }`}
                  >
                    {renderInline(h, `th-${i}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#ececef]">
              {rows.map((row, ri) => (
                <tr key={ri} className="transition-colors hover:bg-[#f6f6f7]/70">
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className={`px-3 py-2 text-[12.5px] text-[#27272a] tabular-nums ${
                        alignments[ci] || "text-left"
                      }`}
                    >
                      {renderInline(cell, `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: Array<{ indent: number; text: string }> = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const raw = lines[i];
        const leadingSpaces = raw.match(/^\s*/)?.[0].length ?? 0;
        const text = raw.replace(/^\s*[-*•]\s+/, "");
        items.push({ indent: leadingSpaces >= 2 ? 1 : 0, text });
        i++;
      }
      blocks.push(
        <ul
          key={`ul-${i}`}
          className="my-3 space-y-1 text-[13.5px] leading-[1.6]"
        >
          {items.map((item, idx) => (
            <li
              key={idx}
              className={`flex items-start gap-2 text-[#27272a] ${
                item.indent > 0 ? "ml-4" : ""
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-[8.5px] h-1.5 w-1.5 shrink-0 rounded-full ${
                  item.indent > 0
                    ? "border border-[#71717a] bg-transparent"
                    : "bg-[#52525b]"
                }`}
              />
              <span className="min-w-0 flex-1">
                {renderInline(item.text, `ul-${i}-${idx}`)}
              </span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i++;
      }
      blocks.push(
        <ol
          key={`ol-${i}`}
          className="my-3 list-decimal space-y-1 pl-5 text-[13.5px] leading-[1.6] text-[#27272a] marker:font-mono marker:text-[12px] marker:text-[#71717a]"
        >
          {items.map((text, idx) => (
            <li key={idx}>{renderInline(text, `ol-${i}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith(">") &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <p
        key={`p-${i}`}
        className="my-3 text-[13.5px] leading-[1.6] text-[#27272a] first:mt-0 last:mb-0"
      >
        {renderInline(paraLines.join(" "), `p-${i}`)}
      </p>,
    );
  }

  return <div className="markdown-body">{blocks}</div>;
}
