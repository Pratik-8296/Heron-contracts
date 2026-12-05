import { useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { bytes } from '../lib/format';
import { Dialog, Field } from './ui';

const MAX = 10 * 1024 * 1024;

export function validatePdf(file: File): string | null {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return 'Only PDF files can be uploaded.';
  if (file.size > MAX) return `That file is ${bytes(file.size)}; the limit is 10 MB.`;
  return null;
}

export function DropZone({ file, onFile }: { file: File | null; onFile: (f: File) => void }) {
  const [over, setOver] = useState(false);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) onFile(f);
  };
  return (
    <label className={`drop ${over ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      <input type="file" accept="application/pdf,.pdf" hidden onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
      {file ? (
        <>
          <b>{file.name}</b>
          <span className="muted">{bytes(file.size)} · click to choose another file</span>
        </>
      ) : (
        <>
          <b>Drop a PDF here</b>
          <span className="muted">or click to choose one. Text-based PDFs up to 10 MB.</span>
        </>
      )}
    </label>
  );
}

export function UploadDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const close = () => {
    setFile(null);
    setRef('');
    setError(null);
    onClose();
  };
  const choose = (f: File) => {
    setError(validatePdf(f));
    setFile(f);
  };
  async function upload() {
    if (!file || validatePdf(file)) return;
    setBusy(true);
    try {
      const { id } = await api.upload<{ id: number }>('/contracts', file, { external_ref: ref.trim() });
      close();
      nav(`/contracts/${id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Upload a contract"
      description="We'll read the key terms from the PDF. You check them before submitting for legal review."
      footer={
        <>
          <button className="btn ghost" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={upload} disabled={!file || !!error || busy}>
            {busy ? 'Uploading…' : 'Upload'}
          </button>
        </>
      }
    >
      <div className="stack">
        <DropZone file={file} onFile={choose} />
        {error && <div className="error-text">{error}</div>}
        <Field label="External reference (optional)" hint="An ID from another system, e.g. a procurement request number.">
          <input className="input" value={ref} onChange={(e) => setRef(e.target.value)} maxLength={255} />
        </Field>
      </div>
    </Dialog>
  );
}
