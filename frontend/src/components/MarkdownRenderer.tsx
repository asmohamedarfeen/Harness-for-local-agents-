import { useState, type ReactNode } from "react";
import { CheckIcon } from "./Icons";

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
 * Handles: **bold**, *italic*, `code`, [label](url).
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|(?<!\*)\*(?!\s)[^*]+?(?<!\s)\*(?!\*))/g;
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
        <strong key={key} className="font-semibold text-[#111111]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="font-mono-data rounded border border-[#eaeaea] bg-[#f4f3ef] px-1.5 py-0.5 text-[12px] text-[#111111]"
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
            className="text-[#1f6c9f] underline decoration-[#1f6c9f]/40 underline-offset-2 hover:decoration-[#1f6c9f]"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-[#2f3437]">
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
    <div className="my-4 overflow-hidden rounded-lg border border-[#eaeaea] bg-[#fbfbfa]">
      <div className="flex items-center justify-between border-b border-[#eaeaea] bg-[#f4f3ef] px-3.5 py-1.5">
        <span className="font-mono-data text-[10px] font-medium uppercase tracking-[0.08em] text-[#787774]">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="btn-press inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[#55544f] hover:bg-white hover:text-[#111111]"
        >
          {copied ? (
            <>
              <CheckIcon className="h-3 w-3 text-[#346538]" />
              <span className="text-[#346538]">Copied</span>
            </>
          ) : (
            <span>Copy</span>
          )}
        </button>
      </div>
      <pre className="font-mono-data overflow-x-auto p-4 text-[12px] leading-relaxed text-[#2f3437]">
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
      blocks.push(<hr key={`hr-${i}`} className="my-6 border-[#eaeaea]" />);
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
            className="font-editorial mt-6 mb-3 border-b border-[#eaeaea] pb-2 text-[26px] text-[#111111] first:mt-0"
          >
            {renderInline(text, `h1-${i}`)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={`h2-${i}`}
            className="mt-7 mb-2.5 text-[18px] font-semibold tracking-[-0.015em] text-[#111111] first:mt-0"
          >
            {renderInline(text, `h2-${i}`)}
          </h2>,
        );
      } else {
        blocks.push(
          <h3
            key={`h3-${i}`}
            className="mt-5 mb-2 text-[15px] font-semibold text-[#111111] first:mt-0"
          >
            {renderInline(text, `h3-${i}`)}
          </h3>,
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
          className="my-4 border-l-2 border-[#d8d7d2] bg-[#fbfbfa] py-2 pl-4 pr-3 text-[14px] italic text-[#55544f]"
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
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push(
        <div
          key={`tbl-${i}`}
          className="my-4 overflow-x-auto rounded-lg border border-[#eaeaea]"
        >
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-[#eaeaea] bg-[#f4f3ef]">
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className="px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.05em] text-[#55544f]"
                  >
                    {renderInline(h, `th-${i}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#eaeaea] bg-white">
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci} className="px-3.5 py-2.5 text-[#2f3437]">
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

    // Unordered list (supports nested indentation)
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
        <ul key={`ul-${i}`} className="my-3 space-y-1.5 text-[14.5px] leading-relaxed">
          {items.map((item, idx) => (
            <li
              key={idx}
              className={`flex items-start gap-2.5 text-[#2f3437] ${
                item.indent > 0 ? "ml-5" : ""
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full ${
                  item.indent > 0 ? "border border-[#9b9a97] bg-transparent" : "bg-[#111111]"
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
          className="my-3 list-decimal space-y-1.5 pl-5 text-[14.5px] leading-relaxed text-[#2f3437] marker:font-medium marker:text-[#111111]"
        >
          {items.map((text, idx) => (
            <li key={idx}>{renderInline(text, `ol-${i}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (combine consecutive non-special lines)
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
        className="my-3 text-[14.5px] leading-[1.68] text-[#2f3437] first:mt-0 last:mb-0"
      >
        {renderInline(paraLines.join(" "), `p-${i}`)}
      </p>,
    );
  }

  return <div className="markdown-body">{blocks}</div>;
}
