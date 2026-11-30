/**
 * renderMarkdown.tsx
 * Lightweight Markdown → React element renderer for Elunè AI summaries.
 * Supports: ## headings, **bold**, *italic*, - / * / 1. lists, blank-line paragraphs.
 * Does NOT use any external library.
 */
import React from 'react';

type InlineToken = { type: 'bold' | 'italic' | 'text'; content: string };

function parseInline(text: string): React.ReactNode[] {
  const result: React.ReactNode[] = [];
  // Match **bold** or *italic*
  const regex = /(\*\*(.+?)\*\*|\*(.+?)\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) result.push(text.slice(last, m.index));
    if (m[0].startsWith('**')) {
      result.push(<strong key={key++} className="font-semibold text-[#2C2421]">{m[2]}</strong>);
    } else {
      result.push(<em key={key++} className="italic">{m[3]}</em>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) result.push(text.slice(last));
  return result;
}

type Block =
  | { kind: 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'hr' }
  | { kind: 'p'; text: string };

function tokenize(raw: string): Block[] {
  const lines = raw.split('\n');
  const blocks: Block[] = [];
  let ulItems: string[] = [];
  let olItems: string[] = [];

  const flushUl = () => { if (ulItems.length) { blocks.push({ kind: 'ul', items: [...ulItems] }); ulItems = []; } };
  const flushOl = () => { if (olItems.length) { blocks.push({ kind: 'ol', items: [...olItems] }); olItems = []; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Headings
    if (/^#{1}\s/.test(trimmed) && !trimmed.startsWith('##')) {
      flushUl(); flushOl();
      blocks.push({ kind: 'h1', text: trimmed.replace(/^#+\s*/, '') });
      continue;
    }
    if (/^##\s/.test(trimmed) && !trimmed.startsWith('###')) {
      flushUl(); flushOl();
      blocks.push({ kind: 'h2', text: trimmed.replace(/^#+\s*/, '') });
      continue;
    }
    if (/^###/.test(trimmed)) {
      flushUl(); flushOl();
      blocks.push({ kind: 'h3', text: trimmed.replace(/^#+\s*/, '') });
      continue;
    }

    // HR
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushUl(); flushOl();
      blocks.push({ kind: 'hr' });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s/.test(trimmed)) {
      flushOl();
      ulItems.push(trimmed.replace(/^[-*+]\s+/, ''));
      continue;
    }

    // Ordered list
    if (/^\d+\.\s/.test(trimmed)) {
      flushUl();
      olItems.push(trimmed.replace(/^\d+\.\s+/, ''));
      continue;
    }

    // Blank line — flush lists, don't add a paragraph
    if (!trimmed) {
      flushUl(); flushOl();
      continue;
    }

    // Regular paragraph text
    flushUl(); flushOl();
    // Merge continuation lines
    let text = trimmed;
    while (i + 1 < lines.length) {
      const next = lines[i + 1].trim();
      if (!next || /^(#{1,6}|[-*+]|\d+\.|-{3,})/.test(next)) break;
      text += ' ' + next;
      i++;
    }
    blocks.push({ kind: 'p', text });
  }
  flushUl(); flushOl();
  return blocks;
}

export function renderMarkdown(raw: string): React.ReactNode {
  if (!raw) return null;
  const blocks = tokenize(raw);
  return (
    <div className="elune-summary-body space-y-3">
      {blocks.map((block, i) => {
        switch (block.kind) {
          case 'h1':
            return (
              <h2 key={i} className="font-serif-literata text-base font-bold text-[#2C2421] mt-4 first:mt-0 leading-snug border-b border-[#F2ECE1] pb-1.5">
                {parseInline(block.text)}
              </h2>
            );
          case 'h2':
            return (
              <h3 key={i} className="font-serif-literata text-sm font-bold text-[#2C2421] mt-3 first:mt-0 leading-snug">
                {parseInline(block.text)}
              </h3>
            );
          case 'h3':
            return (
              <h4 key={i} className="text-xs font-bold text-[#8C7355] uppercase tracking-wide mt-2">
                {parseInline(block.text)}
              </h4>
            );
          case 'ul':
            return (
              <ul key={i} className="space-y-1 pl-4">
                {block.items.map((item, j) => (
                  <li key={j} className="text-xs text-[#2C2421] leading-relaxed flex gap-2">
                    <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-[#8C7355] shrink-0" />
                    <span>{parseInline(item)}</span>
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={i} className="space-y-1 pl-4 list-none">
                {block.items.map((item, j) => (
                  <li key={j} className="text-xs text-[#2C2421] leading-relaxed flex gap-2">
                    <span className="shrink-0 font-mono text-[#8C7355] font-semibold text-[10px] mt-0.5">
                      {j + 1}.
                    </span>
                    <span>{parseInline(item)}</span>
                  </li>
                ))}
              </ol>
            );
          case 'hr':
            return <div key={i} className="border-t border-[#E8DFD3] my-2" />;
          case 'p':
            return (
              <p key={i} className="text-xs text-[#2C2421] leading-relaxed">
                {parseInline(block.text)}
              </p>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
