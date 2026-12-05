import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  api,
  type ApplicationRecord,
  type DocumentType,
} from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

const DOCUMENT_SLOTS: Array<{
  type: DocumentType;
  label: string;
  required: boolean;
  hint: string;
}> = [
  {
    type: 'PHOTOGRAPH',
    label: 'Candidate Photograph',
    required: true,
    hint: 'JPEG or PNG, max 2 MB',
  },
  {
    type: 'IDENTITY_PROOF',
    label: 'Identity Proof',
    required: true,
    hint: 'PDF, JPEG, or PNG, max 5 MB',
  },
  {
    type: 'CATEGORY_CERTIFICATE',
    label: 'Category Certificate',
    required: false,
    hint: 'Optional — PDF, JPEG, or PNG, max 5 MB',
  },
  {
    type: 'DISABILITY_CERTIFICATE',
    label: 'Disability Certificate',
    required: false,
    hint: 'Optional — PDF, JPEG, or PNG, max 5 MB',
  },
];

export function DocumentUploadPage() {
  const { id } = useParams<{ id: string }>();
  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploadingType, setUploadingType] = useState<DocumentType | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const loadApplication = useCallback(async () => {
    if (!id) return;
    try {
      const res = await api.getApplication(id);
      setApplication(res.application);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadApplication();
  }, [loadApplication]);

  const handleFileChange = async (docType: DocumentType, file: File | undefined) => {
    if (!id || !file) return;
    setError(null);
    setSuccessMsg(null);
    setUploadingType(docType);
    try {
      await api.uploadDocument(id, docType, file);
      await loadApplication();
      setSuccessMsg(`${docType} uploaded successfully.`);
    } catch (err) {
      setError(err);
    } finally {
      setUploadingType(null);
    }
  };

  const handleDownload = async (docId: string, fileName: string) => {
    setError(null);
    try {
      await api.downloadDocument(docId, fileName);
    } catch (err) {
      setError(err);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading document upload view...</p>
      </div>
    );
  }

  const isDraft = application?.status === 'DRAFT';

  return (
    <div className="card">
      <h1>Application Document Upload</h1>
      {application && (
        <p className="muted">
          Recruitment: <strong>{application.recruitment.title}</strong>
        </p>
      )}

      {successMsg && (
        <div className="alert alert-success" role="status">
          {successMsg}
        </div>
      )}
      <ErrorBanner error={error} />

      {DOCUMENT_SLOTS.map((slot) => {
        const existing = application?.documents.find((d) => d.documentType === slot.type);
        return (
          <div
            key={slot.type}
            style={{
              border: '1px solid #e2e8f0',
              borderRadius: 6,
              padding: '0.9rem',
              marginBottom: '0.85rem',
            }}
          >
            <div>
              <strong>
                {slot.label} {slot.required ? '*' : ''}
              </strong>
              <div className="muted">{slot.hint}</div>
            </div>

            {existing ? (
              <div style={{ margin: '0.5rem 0' }}>
                Uploaded: <code>{existing.fileName}</code> ({Math.round(existing.fileSize / 1024)} KB,{' '}
                {existing.mimeType}){' '}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleDownload(existing.id, existing.fileName)}
                >
                  Download
                </button>
              </div>
            ) : (
              <div className="muted" style={{ margin: '0.4rem 0' }}>
                Not uploaded yet.
              </div>
            )}

            {isDraft && (
              <div>
                <input
                  type="file"
                  aria-label={`Upload ${slot.label}`}
                  disabled={uploadingType !== null}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    void handleFileChange(slot.type, file);
                    e.target.value = '';
                  }}
                />
                {uploadingType === slot.type && <span> Uploading...</span>}
              </div>
            )}
          </div>
        );
      })}

      {application && (
        <div className="btn-row">
          {isDraft && (
            <>
              <Link to={`/applications/${application.id}/edit`} className="btn btn-secondary">
                Back to Application Form
              </Link>
              <Link to={`/applications/${application.id}/review`} className="btn">
                Review & Submit Application
              </Link>
            </>
          )}
          <Link to={`/applications/${application.id}`} className="btn btn-secondary">
            View Application Status
          </Link>
        </div>
      )}
    </div>
  );
}
