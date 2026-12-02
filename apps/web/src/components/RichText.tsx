import { Fragment, type ReactNode } from 'react';
import { parseRichText, type Inline } from '@gridworks/shared';

function inline(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Fragment key={i}>{n.text}</Fragment>;
      case 'bold':
        return <strong key={i}>{inline(n.children)}</strong>;
      case 'italic':
        return <em key={i}>{inline(n.children)}</em>;
      case 'code':
        return <code key={i}>{n.text}</code>;
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">
            {inline(n.children)}
          </a>
        );
    }
  });
}

/** Renders the markdown subset parsed by `parseRichText`; never injects HTML. */
export function RichText({ text }: { text: string }) {
  const blocks = parseRichText(text);
  if (!blocks.length) return <p className="muted">Empty text widget.</p>;
  return (
    <div className="richtext">
      {blocks.map((b, i) => {
        if (b.t === 'p') return <p key={i}>{inline(b.children)}</p>;
        if (b.t === 'h') {
          const H = `h${b.level + 2}` as 'h3' | 'h4' | 'h5';
          return <H key={i}>{inline(b.children)}</H>;
        }
        const L = b.t === 'ul' ? 'ul' : 'ol';
        return (
          <L key={i}>
            {b.items.map((it, j) => (
              <li key={j}>{inline(it)}</li>
            ))}
          </L>
        );
      })}
    </div>
  );
}
