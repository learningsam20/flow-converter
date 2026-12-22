import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, CheckCircle2, AlertCircle, Download, Upload, Workflow, X } from 'lucide-react';
import {
  convertInputFile,
  fetchFilesList,
  fetchInputFile,
  fetchOutputFile,
  getDownloadUrl,
  uploadWorkflowFile,
  type DataFormat,
  type TargetCloud,
  type ValidationReport,
  type VisualGraph,
  type VisualNodeData,
  type WorkflowFileMeta,
} from './api/client';
import { InspectorDrawer } from './components/InspectorDrawer';
import { UploadDialog } from './components/UploadDialog';
import { ValidationDialog } from './components/ValidationDialog';
import { WorkflowPane } from './components/WorkflowPane';

const TARGET_MATRIX: Array<{ cloud: TargetCloud; label: string }> = [
  { cloud: 'azure', label: 'Azure · Logic Apps (WDL)' },
  { cloud: 'aws', label: 'AWS · Step Functions (ASL)' },
  { cloud: 'gcp', label: 'GCP · Cloud Workflows' },
];

export function App() {
  const [inputFiles, setInputFiles] = useState<WorkflowFileMeta[]>([]);
  const [outputFiles, setOutputFiles] = useState<WorkflowFileMeta[]>([]);
  const [selectedInput, setSelectedInput] = useState('');
  const [selectedOutput, setSelectedOutput] = useState('');

  const [inputGraph, setInputGraph] = useState<VisualGraph | null>(null);
  const [inputContent, setInputContent] = useState('');
  const [outputGraph, setOutputGraph] = useState<VisualGraph | null>(null);
  const [outputContent, setOutputContent] = useState('');
  const [outputValidation, setOutputValidation] = useState<ValidationReport | null>(null);

  const [targetCloud, setTargetCloud] = useState<TargetCloud>('azure');
  const [outputFormat, setOutputFormat] = useState<DataFormat>('json');
  const [expandedSide, setExpandedSide] = useState<'none' | 'input' | 'output'>('none');
  const [splitPct, setSplitPct] = useState(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [validationOpen, setValidationOpen] = useState(false);
  const [inspectedNode, setInspectedNode] = useState<VisualNodeData | null>(null);

  const [loadingInput, setLoadingInput] = useState(false);
  const [loadingOutput, setLoadingOutput] = useState(false);
  const [converting, setConverting] = useState(false);
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const workspaceRef = useRef<HTMLElement>(null);

  const showToast = useCallback((kind: 'info' | 'error', text: string) => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const refreshFiles = useCallback(async (preferredInput?: string, preferredOutput?: string) => {
    const list = await fetchFilesList();
    setInputFiles(list.input);
    setOutputFiles(list.output);

    setSelectedInput((prev) => {
      if (preferredInput && list.input.some((f) => f.name === preferredInput)) return preferredInput;
      if (prev && list.input.some((f) => f.name === prev)) return prev;
      return list.input[0]?.name ?? '';
    });

    setSelectedOutput((prev) => {
      if (preferredOutput && list.output.some((f) => f.name === preferredOutput)) return preferredOutput;
      if (prev && list.output.some((f) => f.name === prev)) return prev;
      return list.output[0]?.name ?? '';
    });
  }, []);

  useEffect(() => {
    void refreshFiles().catch((err) => {
      showToast('error', (err as Error).message);
    });
  }, [refreshFiles, showToast]);

  useEffect(() => {
    if (!selectedInput) {
      setInputGraph(null);
      setInputContent('');
      return;
    }
    setLoadingInput(true);
    void fetchInputFile(selectedInput)
      .then((res) => {
        setInputGraph(res.visualGraph);
        setInputContent(res.content);
      })
      .catch((err) => {
        showToast('error', `Failed to load input: ${(err as Error).message}`);
      })
      .finally(() => setLoadingInput(false));
  }, [selectedInput, showToast]);

  useEffect(() => {
    if (!selectedOutput) {
      setOutputGraph(null);
      setOutputContent('');
      setOutputValidation(null);
      return;
    }
    setLoadingOutput(true);
    void fetchOutputFile(selectedOutput)
      .then((res) => {
        setOutputGraph(res.visualGraph);
        setOutputContent(res.content);
        setOutputValidation(res.validation ?? null);
      })
      .catch((err) => {
        showToast('error', `Failed to load output: ${(err as Error).message}`);
      })
      .finally(() => setLoadingOutput(false));
  }, [selectedOutput, showToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (inspectedNode) setInspectedNode(null);
        else if (expandedSide !== 'none') setExpandedSide('none');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expandedSide, inspectedNode]);

  // Draggable vertical split divider
  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (e: PointerEvent) => {
      const rect = workspaceRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplitPct(Math.max(24, Math.min(76, pct)));
    };
    const onUp = () => setIsDraggingSplit(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [isDraggingSplit]);

  const handleCloudChange = (cloud: TargetCloud) => {
    setTargetCloud(cloud);
    setOutputFormat(cloud === 'gcp' ? 'yaml' : 'json');
  };

  const handleUpload = async (file: File) => {
    const res = await uploadWorkflowFile(file);
    await refreshFiles(res.filename);
    showToast('info', `Uploaded ${res.filename} (${res.sourceFormat.toUpperCase()} · ${res.dataFormat.toUpperCase()})`);
  };

  const handleConvert = async () => {
    if (!selectedInput) return;
    setConverting(true);
    try {
      const res = await convertInputFile({
        inputFilename: selectedInput,
        targetCloud,
        outputFormat,
      });
      await refreshFiles(selectedInput, res.outputFilename);
      setSelectedOutput(res.outputFilename);
      setOutputGraph(res.outputGraph);
      setOutputContent(res.outputContent);
      setOutputValidation(res.validation);
      showToast(
        res.validation.valid ? 'info' : 'error',
        `Transformed to ${res.outputFilename} (${res.validation.passedCount}/${res.validation.totalCount} checks passed)`,
      );
    } catch (err) {
      showToast('error', `Conversion failed: ${(err as Error).message}`);
    } finally {
      setConverting(false);
    }
  };

  const handleDownload = () => {
    if (!selectedOutput) return;
    const link = document.createElement('a');
    link.href = getDownloadUrl(selectedOutput);
    link.download = selectedOutput;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const workspaceColumns =
    expandedSide === 'none' ? `${splitPct}% 10px ${100 - splitPct}%` : '1fr';

  return (
    <div className="studio-shell">
      <header className="studio-topbar">
        <div className="brand-block">
          <div className="brand-icon">
            <Workflow size={18} aria-hidden="true" />
          </div>
          <div>
            <h1 className="brand-title">FlowConverter Studio</h1>
            <p className="brand-subtitle">Cross-Cloud Workflow Orchestration &amp; Verification</p>
          </div>
        </div>

        <div className="toolbar-actions">
          <button type="button" className="btn-secondary" onClick={() => setUploadOpen(true)}>
            <Upload size={14} aria-hidden="true" />
            <span>Upload Input</span>
          </button>

          <div className="pipeline-control-pill">
            <label htmlFor="target-platform-select" className="pill-label">
              Target
            </label>
            <select
              id="target-platform-select"
              className={`pill-select target-${targetCloud}`}
              value={targetCloud}
              onChange={(e) => handleCloudChange(e.target.value as TargetCloud)}
              aria-label="Target cloud platform and service"
            >
              {TARGET_MATRIX.map((t) => (
                <option key={t.cloud} value={t.cloud}>
                  {t.label}
                </option>
              ))}
            </select>

            <span className="pill-divider" aria-hidden="true" />

            <label htmlFor="output-format-select" className="sr-only">
              Output format
            </label>
            <select
              id="output-format-select"
              className="pill-select pill-format"
              value={outputFormat}
              onChange={(e) => setOutputFormat(e.target.value as DataFormat)}
              aria-label="Output format"
            >
              <option value="json">JSON</option>
              <option value="yaml">YAML</option>
            </select>
          </div>

          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleConvert()}
            disabled={!selectedInput || converting}
          >
            <ArrowRightLeft size={14} aria-hidden="true" />
            <span>{converting ? 'Transforming...' : 'Transform'}</span>
          </button>

          <button
            type="button"
            className="btn-secondary"
            onClick={handleDownload}
            disabled={!selectedOutput}
            title="Download converted workflow artifact"
          >
            <Download size={14} aria-hidden="true" />
            <span>Download</span>
          </button>
        </div>
      </header>

      <main
        ref={workspaceRef}
        className={`studio-workspace layout-${expandedSide} ${isDraggingSplit ? 'is-resizing' : ''}`}
        style={{ gridTemplateColumns: workspaceColumns }}
      >
        {expandedSide !== 'output' && (
          <WorkflowPane
            side="input"
            title="Source Workflow"
            files={inputFiles}
            selectedFilename={selectedInput}
            onSelectFilename={setSelectedInput}
            graph={inputGraph}
            rawContent={inputContent}
            isLoading={loadingInput}
            isExpanded={expandedSide === 'input'}
            onToggleExpand={() => setExpandedSide((prev) => (prev === 'input' ? 'none' : 'input'))}
            onSelectNode={setInspectedNode}
          />
        )}

        {expandedSide === 'none' && (
          <div
            className="split-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize input and output panes (double-click to reset)"
            tabIndex={0}
            onPointerDown={() => setIsDraggingSplit(true)}
            onDoubleClick={() => setSplitPct(50)}
          >
            <span className="split-grip" aria-hidden="true" />
          </div>
        )}

        {expandedSide !== 'input' && (
          <WorkflowPane
            side="output"
            title="Cloud-Native Output"
            files={outputFiles}
            selectedFilename={selectedOutput}
            onSelectFilename={setSelectedOutput}
            graph={outputGraph}
            rawContent={outputContent}
            validation={outputValidation}
            onOpenValidation={() => setValidationOpen(true)}
            isLoading={loadingOutput}
            isExpanded={expandedSide === 'output'}
            onToggleExpand={() => setExpandedSide((prev) => (prev === 'output' ? 'none' : 'output'))}
            onSelectNode={setInspectedNode}
          />
        )}

        <InspectorDrawer node={inspectedNode} onClose={() => setInspectedNode(null)} />
      </main>

      {toast && (
        <div className={`studio-toast ${toast.kind === 'error' ? 'is-error' : 'is-info'}`} role="status">
          {toast.kind === 'error' ? (
            <AlertCircle size={16} aria-hidden="true" />
          ) : (
            <CheckCircle2 size={16} aria-hidden="true" />
          )}
          <span>{toast.text}</span>
          <button type="button" className="toast-close" onClick={() => setToast(null)} aria-label="Dismiss notification">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <UploadDialog open={uploadOpen} onClose={() => setUploadOpen(false)} onUpload={handleUpload} />
      <ValidationDialog
        open={validationOpen}
        report={outputValidation}
        filename={selectedOutput}
        onClose={() => setValidationOpen(false)}
      />
    </div>
  );
}

export default App;
