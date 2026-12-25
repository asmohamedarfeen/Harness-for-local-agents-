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
        <strong key={key} className="font-semibold text-[#141310]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key} className="text-[#6f6b61] line-through">
          {token.slice(2, -2)}
        </del>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="font-mono-data rounded border border-[#e4e1d8] bg-[#f2f0ea] px-1.5 py-[1px] text-[12px] text-[#141310]"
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
            className="inline-flex items-center gap-0.5 text-[#1b5073] underline decoration-[#1b5073]/35 underline-offset-2 transition-colors hover:text-[#141310] hover:decoration-[#141310]"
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
        <em key={key} className="italic text-[#2d2b26]">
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
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div className="my-5 overflow-hidden rounded-[10px] border border-[#e4e1d8] bg-[#f8f7f3]">
      <div className="flex items-center justify-between border-b border-[#e4e1d8] bg-[#f2f0ea] px-3.5 py-1.5">
        <span className="font-mono-data inline-flex items-center rounded border border-[#e4e1d8] bg-white px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.07em] text-[#5c5950]">
          {lang || "text"}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? "Code copied" : "Copy code"}
          className="btn-press inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-[#5c5950] hover:bg-white hover:text-[#141310]"
        >
          {copied ? (
            <>
              <CheckIcon className="h-3.5 w-3.5 text-[#23533a]" />
              <span className="text-[#23533a]">Copied</span>
            </>
          ) : (
            <>
              <CopyIcon className="h-3.5 w-3.5" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="font-mono-data overflow-x-auto p-4 text-[12px] leading-[1.6] text-[#2d2b26]">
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
      blocks.push(<hr key={`hr-${i}`} className="my-7 border-[#e4e1d8]" />);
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
            className="font-editorial mt-8 mb-3.5 border-b border-[#e4e1d8] pb-2.5 text-[28px] text-[#141310] first:mt-0"
          >
            {renderInline(text, `h1-${i}`)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={`h2-${i}`}
            className="mt-7 mb-2 text-[19px] font-semibold tracking-[-0.018em] text-[#141310] first:mt-0"
          >
            {renderInline(text, `h2-${i}`)}
          </h2>,
        );
      } else if (level === 3) {
        blocks.push(
          <h3
            key={`h3-${i}`}
            className="mt-6 mb-1.5 text-[15px] font-semibold tracking-[-0.01em] text-[#141310] first:mt-0"
          >
            {renderInline(text, `h3-${i}`)}
          </h3>,
        );
      } else {
        blocks.push(
          <h4
            key={`h4-${i}`}
            className="mt-5 mb-1 text-[13px] font-semibold uppercase tracking-[0.04em] text-[#5c5950] first:mt-0"
          >
            {renderInline(text, `h4-${i}`)}
          </h4>,
        );
      }
      i++;
      continue;
    }

    // Blockquote — subtle inset container with typographic quote mark (no colored side bar)
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="surface-inset my-5 flex gap-3 px-4 py-3.5 text-[14px] leading-relaxed text-[#2d2b26]"
        >
          <span
            aria-hidden="true"
            className="font-editorial -mt-0.5 select-none text-[26px] leading-none text-[#6f6b61]"
          >
            &ldquo;
          </span>
          <span className="min-w-0 flex-1 italic">
            {renderInline(quoteLines.join(" "), `bq-${i}`)}
          </span>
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
          className="my-5 overflow-x-auto rounded-[10px] border border-[#e4e1d8] bg-white"
        >
          <table className="font-mono-data w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e1d8] bg-[#f2f0ea]">
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className={`px-3.5 py-2.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[#5c5950] ${
                      alignments[hi] || "text-left"
                    }`}
                  >
                    {renderInline(h, `th-${i}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e1d8]">
              {rows.map((row, ri) => (
                <tr
                  key={ri}
                  className="transition-colors hover:bg-[#f8f7f3]"
                >
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className={`px-3.5 py-2.5 font-sans text-[13px] text-[#2d2b26] tabular-nums ${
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
        <ul
          key={`ul-${i}`}
          className="my-3.5 space-y-1.5 text-[14.5px] leading-[1.65]"
        >
          {items.map((item, idx) => (
            <li
              key={idx}
              className={`flex items-start gap-2.5 text-[#2d2b26] ${
                item.indent > 0 ? "ml-5" : ""
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-[10px] h-1.5 w-1.5 shrink-0 rounded-full ${
                  item.indent > 0
                    ? "border border-[#6f6b61] bg-transparent"
                    : "bg-[#141310]"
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
          className="my-3.5 list-decimal space-y-1.5 pl-5 text-[14.5px] leading-[1.65] text-[#2d2b26] marker:font-mono marker:text-[12px] marker:font-medium marker:text-[#5c5950]"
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
        className="my-3.5 text-[14.5px] leading-[1.7] text-[#2d2b26] first:mt-0 last:mb-0"
      >
        {renderInline(paraLines.join(" "), `p-${i}`)}
      </p>,
    );
  }

  return <div className="markdown-body">{blocks}</div>;
}
