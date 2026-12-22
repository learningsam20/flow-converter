import { useState } from 'react';
import { Check, Copy, RefreshCw, ShieldCheck, Tag, X } from 'lucide-react';
import type { VisualNodeData } from '../api/client';

interface InspectorDrawerProps {
  node: VisualNodeData | null;
  onClose: () => void;
}

function renderKeyValueEntries(obj: unknown): Array<[string, string]> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)]);
}

export function InspectorDrawer({ node, onClose }: InspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'json'>('overview');
  const [copied, setCopied] = useState(false);

  if (!node) return null;

  const details = node.details ?? {};
  const valuesObj = details.values ?? details.config ?? details;
  const metadataObj = details.metadata;
  const valueEntries = renderKeyValueEntries(valuesObj);
  const metadataEntries = renderKeyValueEntries(metadataObj);
  const rawJson = JSON.stringify(details, null, 2);

  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(rawJson);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <aside className="inspector-drawer" aria-label="Node inspector">
      <div className="inspector-header">
        <div className="inspector-header-meta">
          <span className={`tech-pill tech-${node.provider}`}>{node.badge}</span>
          <h3 className="inspector-title">{node.label}</h3>
          {node.subtitle && <p className="inspector-subtitle">{node.subtitle}</p>}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close inspector">
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="inspector-tabs" role="tablist" aria-label="Inspector views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={`inspector-tab ${activeTab === 'overview' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Values &amp; Metadata
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'json'}
          className={`inspector-tab ${activeTab === 'json' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('json')}
        >
          Raw JSON
        </button>
        <button
          type="button"
          className="inspector-copy-btn"
          onClick={() => void copyJson()}
          title="Copy node definition JSON"
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>

      {activeTab === 'overview' ? (
        <div className="inspector-scroll">
          {node.authBadge && (
            <div className="inspector-auth-card">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <div className="inspector-auth-title">Identity &amp; Authentication</div>
                <div className="inspector-auth-mode">{node.authBadge}</div>
              </div>
            </div>
          )}

          {node.resilienceBadge && (
            <div className="inspector-resilience-card">
              <RefreshCw size={16} aria-hidden="true" />
              <div>
                <div className="inspector-auth-title">Retry &amp; Timeout Policy</div>
                <div className="inspector-auth-mode">{node.resilienceBadge}</div>
              </div>
            </div>
          )}

          {valueEntries.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">Node Values &amp; Parameters</div>
              <dl className="inspector-kv-list">
                {valueEntries.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {metadataEntries.length > 0 && (
            <div className="inspector-section">
              <div className="inspector-section-label">
                <Tag size={12} aria-hidden="true" /> Metadata
              </div>
              <dl className="inspector-kv-list">
                {metadataEntries.map(([k, v]) => (
                  <div key={k} className="inspector-kv-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      ) : (
        <pre className="inspector-code" role="region" aria-label="Selected node JSON definition" tabIndex={0}>
          <code>{rawJson}</code>
        </pre>
      )}
    </aside>
  );
}
