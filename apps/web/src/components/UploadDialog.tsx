import { useEffect, useRef, useState, type DragEvent } from 'react';
import { FileUp, X } from 'lucide-react';

interface UploadDialogProps {
  open: boolean;
  onClose: () => void;
  onUpload: (file: File) => Promise<void>;
}

export function UploadDialog({ open, onClose, onUpload }: UploadDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      setError(null);
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setUploading(true);
    try {
      await onUpload(file);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    void handleFile(file);
  };

  return (
    <dialog
      ref={dialogRef}
      className="upload-dialog"
      aria-labelledby="upload-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="dialog-header">
        <h2 id="upload-dialog-title">Upload Input Workflow</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close upload dialog">
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <p className="dialog-desc">
        Upload a <strong>React Flow</strong> or <strong>Argo Workflow</strong> file (<code>.json</code>,{' '}
        <code>.yaml</code>, <code>.yml</code>). It will be validated and saved into <code>input/</code>.
      </p>

      <div
        className={`dropzone ${dragging ? 'is-dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <FileUp size={28} aria-hidden="true" className="dropzone-icon" />
        <p className="dropzone-label">
          {uploading ? 'Validating & uploading...' : 'Drag and drop workflow file here'}
        </p>
        <button
          type="button"
          className="btn-secondary"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          Browse Files
        </button>
        <input
          ref={inputRef}
          type="file"
          accept=".json,.yaml,.yml"
          className="sr-only"
          onChange={(e) => void handleFile(e.target.files?.[0])}
        />
      </div>

      {error && (
        <div className="dialog-error" role="alert">
          {error}
        </div>
      )}
    </dialog>
  );
}
