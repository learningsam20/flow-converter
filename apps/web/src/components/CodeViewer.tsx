import { useMemo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

interface CodeViewerProps {
  content: string;
  language: 'json' | 'yaml';
  fontSize: number;
  ariaLabel: string;
}

function highlightLine(line: string, language: 'json' | 'yaml'): ReactNode {
  if (language === 'json') {
    // Match JSON key-value or standalone tokens cleanly
    const keyMatch = line.match(/^(\s*)("[^"]+")(\s*:\s*)(.*)$/);
    if (keyMatch) {
      const [, indent, key, colon, rest] = keyMatch;
      return (
        <>
          {indent}
          <span className="tok-key">{key}</span>
          <span className="tok-punct">{colon}</span>
          {highlightValue(rest)}
        </>
      );
    }
    return highlightValue(line);
  }

  // YAML highlighting
  const commentIdx = line.search(/\s+#|^\s*#/);
  const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : '';

  const yamlKeyMatch = codePart.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/);
  if (yamlKeyMatch) {
    const [, prefix, key, colon, val] = yamlKeyMatch;
    return (
      <>
        <span className="tok-punct">{prefix}</span>
        <span className="tok-key">{key}</span>
        <span className="tok-punct">{colon}</span>
        {highlightValue(val)}
        {commentPart && <span className="tok-comment">{commentPart}</span>}
      </>
    );
  }

  return (
    <>
      {highlightValue(codePart)}
      {commentPart && <span className="tok-comment">{commentPart}</span>}
    </>
  );
}

function highlightValue(raw: string): ReactNode {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (trimmed.includes('${') || trimmed.includes('@{') || trimmed.includes('{{')) {
    return <span className="tok-expr">{raw}</span>;
  }
  if (/^"[^"]*",?$/.test(trimmed)) {
    return <span className="tok-str">{raw}</span>;
  }
  if (/^(true|false|null),?$/.test(trimmed)) {
    return <span className="tok-bool">{raw}</span>;
  }
  if (/^-?\d+(\.\d+)?,?$/.test(trimmed)) {
    return <span className="tok-num">{raw}</span>;
  }
  return <span className="tok-plain">{raw}</span>;
}

export function CodeViewer({ content, language, fontSize, ariaLabel }: CodeViewerProps) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => content.split('\n'), [content]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API unavailable in restricted context
    }
  };

  return (
    <div className="code-viewer-wrap">
      <div className="code-floating-actions">
        <span className="code-lang-tag">{language.toUpperCase()} · {lines.length} lines</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => void handleCopy()}
          aria-label="Copy workflow code"
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>

      <pre
        className="code-viewer"
        role="region"
        aria-label={ariaLabel}
        tabIndex={0}
        style={{ fontSize: `${fontSize}px` }}
      >
        <code>
          {lines.map((line, idx) => (
            <div key={idx} className="code-line">
              <span className="code-gutter" aria-hidden="true">
                {idx + 1}
              </span>
              <span className="code-text">{highlightLine(line, language)}</span>
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}
