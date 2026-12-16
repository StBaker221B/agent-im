import { useMemo } from "react";

const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/;
const ORDERED_ITEM = /^\s*\d+\.\s+/;

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableStart(lines, index) {
  return lines[index]?.includes("|") && TABLE_SEP.test(lines[index + 1] ?? "");
}

function startsBlock(lines, index) {
  const line = lines[index];
  if (!line.trim()) return true;
  if (/^```/.test(line)) return true;
  if (/^(#{1,6})\s+/.test(line)) return true;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (LIST_ITEM.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseBlocks(text) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (/^```/.test(line)) {
      const buffer = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) {
        buffer.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", text: buffer.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const buffer = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buffer.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", text: buffer.join("\n") });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const ordered = ORDERED_ITEM.test(line);
      const items = [];
      while (i < lines.length) {
        if (ordered !== ORDERED_ITEM.test(lines[i])) break;
        const item = LIST_ITEM.exec(lines[i]);
        if (!item) break;
        items.push(item[1]);
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    const buffer = [line];
    i += 1;
    while (i < lines.length && !startsBlock(lines, i)) {
      buffer.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "p", text: buffer.join("\n") });
  }
  return blocks;
}

function renderPlainInline(text, keyPrefix) {
  const parts = [];
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index}`;
    index += 1;
    if (token.startsWith("**")) {
      parts.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`")) {
      parts.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link && /^(https?:|mailto:)/i.test(link[2])) {
        parts.push(
          <a key={key} href={link[2]} target="_blank" rel="noreferrer noopener">
            {link[1]}
          </a>,
        );
      } else {
        parts.push(token);
      }
    }
    last = match.index + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderInline(text, pattern, keyPrefix) {
  if (!pattern) return renderPlainInline(text, keyPrefix);
  const parts = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) {
      parts.push(...renderPlainInline(text.slice(last, match.index), `${keyPrefix}-t${index}`));
    }
    parts.push(
      <span className="mention" key={`${keyPrefix}-m${index}`}>
        {match[0]}
      </span>,
    );
    index += 1;
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push(...renderPlainInline(text.slice(last), `${keyPrefix}-t${index}`));
  }
  return parts;
}

function renderBlock(block, index, pattern) {
  const key = `md-${index}`;
  if (block.type === "code") {
    return (
      <pre className="md-code" key={key}>
        <code>{block.text}</code>
      </pre>
    );
  }
  if (block.type === "heading") {
    const Tag = `h${Math.min(block.level, 6)}`;
    return (
      <Tag className="md-h" key={key}>
        {renderInline(block.text, pattern, `${key}-h`)}
      </Tag>
    );
  }
  if (block.type === "hr") return <hr key={key} />;
  if (block.type === "table") {
    return (
      <div className="md-table" key={key}>
        <table>
          <thead>
            <tr>
              {block.header.map((cell, cellIndex) => (
                <th key={`${key}-h-${cellIndex}`}>{renderInline(cell, pattern, `${key}-h-${cellIndex}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={`${key}-r-${rowIndex}`}>
                {block.header.map((_, cellIndex) => (
                  <td key={`${key}-r-${rowIndex}-${cellIndex}`}>
                    {renderInline(row[cellIndex] ?? "", pattern, `${key}-r-${rowIndex}-${cellIndex}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (block.type === "quote") {
    return <blockquote key={key}>{renderInline(block.text, pattern, `${key}-q`)}</blockquote>;
  }
  if (block.type === "list") {
    const Tag = block.ordered ? "ol" : "ul";
    return (
      <Tag key={key}>
        {block.items.map((item, itemIndex) => (
          <li key={`${key}-i-${itemIndex}`}>{renderInline(item, pattern, `${key}-i-${itemIndex}`)}</li>
        ))}
      </Tag>
    );
  }
  return <p key={key}>{renderInline(block.text, pattern, `${key}-p`)}</p>;
}

export default function MarkdownText({ text, pattern }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  if (!blocks.length) return null;
  return <div className="msg-md">{blocks.map((block, i) => renderBlock(block, i, pattern))}</div>;
}
