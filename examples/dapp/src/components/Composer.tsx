import type { FileInput } from '@voidwirexyz/msg-sdk';
import { useRef, useState } from 'react';

/** Spec 7.2 bundle limit, less room for the envelope and framing. */
export const MAX_ATTACHMENT_BYTES = 4_900_000;

export async function readFiles(list: FileList | null): Promise<FileInput[]> {
  return Promise.all([...(list ?? [])].map(async (f) => ({ name: f.name, mime: f.type || 'application/octet-stream', bytes: new Uint8Array(await f.arrayBuffer()) })));
}

export function FilePicker({ files, setFiles, disabled }: { files: FileInput[]; setFiles: (f: FileInput[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const total = files.reduce((n, f) => n + f.bytes.length, 0);
  return (
    <>
      <label className={`button ${disabled ? 'disabled' : ''}`}>
        📎 Attach
        <input
          ref={input}
          type="file"
          multiple
          hidden
          disabled={disabled}
          onChange={async (e) => {
            setFiles(await readFiles(e.target.files));
            if (input.current) input.current.value = '';
          }}
        />
      </label>
      {files.map((f) => (
        <span key={f.name} className="pill">
          {f.name} ({Math.ceil(f.bytes.length / 1024)} KB)
          <button className="x" title="Remove" onClick={() => setFiles(files.filter((x) => x !== f))}>
            ×
          </button>
        </span>
      ))}
      {total > MAX_ATTACHMENT_BYTES && <span className="bad-text small">Over the 5 MB per-message limit.</span>}
    </>
  );
}

export const filesTooBig = (files: FileInput[]) => files.reduce((n, f) => n + f.bytes.length, 0) > MAX_ATTACHMENT_BYTES;

type Props = {
  placeholder: string;
  submitLabel: string;
  disabled?: boolean;
  disabledReason?: string;
  autoFocus?: boolean;
  onSend: (text: string, files: FileInput[]) => Promise<unknown>;
  onCancel?: () => void;
};

/** A comment box: text plus optional files. Ctrl/Cmd+Enter sends. */
export function Composer({ placeholder, submitLabel, disabled, disabledReason, autoFocus, onSend, onCancel }: Props) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<FileInput[]>([]);
  const [sending, setSending] = useState(false);
  const blocked = disabled || sending || filesTooBig(files) || (!text.trim() && files.length === 0);

  const submit = async () => {
    if (blocked) return;
    setSending(true);
    try {
      await onSend(text.trim(), files);
      setText('');
      setFiles([]);
    } catch {
      // the forum shows the error
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="composer">
      <textarea
        value={text}
        placeholder={disabled ? disabledReason : placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
          if (e.key === 'Escape') onCancel?.();
        }}
      />
      <div className="row">
        <FilePicker files={files} setFiles={setFiles} disabled={disabled} />
        <span className="spacer" />
        {onCancel && (
          <button className="ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="primary" onClick={() => void submit()} disabled={blocked}>
          {sending ? 'Encrypting…' : submitLabel}
        </button>
      </div>
    </div>
  );
}
