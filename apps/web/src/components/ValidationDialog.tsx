import { useEffect, useRef } from 'react';
import { AlertTriangle, CheckCircle2, X, XCircle } from 'lucide-react';
import type { ValidationReport } from '../api/client';

interface ValidationDialogProps {
  open: boolean;
  report: ValidationReport | null;
  filename: string;
  onClose: () => void;
}

export function ValidationDialog({ open, report, filename, onClose }: ValidationDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="upload-dialog validation-dialog"
      aria-labelledby="validation-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="dialog-header">
        <h2 id="validation-dialog-title">Cloud-Native Verification Report</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close validation report">
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {report ? (
        <>
          <p className="dialog-desc">
            Structural, orchestration, and schema verification for <code>{filename}</code> ({report.cloud.toUpperCase()}):
            {' '}<strong>{report.passedCount}/{report.totalCount}</strong> checks passed.
          </p>
          <ul className="validation-list">
            {report.checks.map((c) => (
              <li key={c.id} className={`validation-item status-${c.status}`}>
                <span className="validation-icon">
                  {c.status === 'pass' ? (
                    <CheckCircle2 size={16} aria-hidden="true" />
                  ) : c.status === 'warn' ? (
                    <AlertTriangle size={16} aria-hidden="true" />
                  ) : (
                    <XCircle size={16} aria-hidden="true" />
                  )}
                </span>
                <div>
                  <div className="validation-item-label">{c.label}</div>
                  <div className="validation-item-detail">{c.detail}</div>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="dialog-desc">Select or convert an output workflow to inspect its validation checks.</p>
      )}
    </dialog>
  );
}
