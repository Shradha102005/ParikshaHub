import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  evalApi,
  type AnswerKeyVersionDto,
  type Recruitment,
  type ScanBatchDto,
  type ScanUploadSheetDto,
  type ScanningHubDto,
} from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

async function computeFileSha256(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function AdminEvaluationPage() {
  const [adminSecret, setAdminSecret] = useState('');
  const [recruitments, setRecruitments] = useState<Recruitment[]>([]);
  const [selectedExamId, setSelectedExamId] = useState('');

  // Scanning Hub & Batch State
  const [hubs, setHubs] = useState<ScanningHubDto[]>([]);
  const [newHubCode, setNewHubCode] = useState('HUB-HYD-01');
  const [newHubName, setNewHubName] = useState('Hyderabad Central Scanning Hub');
  const [scanBatches, setScanBatches] = useState<ScanBatchDto[]>([]);
  const [activeBatchDetail, setActiveBatchDetail] = useState<{
    batch: ScanBatchDto;
    uploadedSequences: number[];
    missingSequences: number[];
    sheets: ScanUploadSheetDto[];
  } | null>(null);
  const [manualReviewSheets, setManualReviewSheets] = useState<ScanUploadSheetDto[]>([]);

  // Batch create/resume form
  const [batchHubCode, setBatchHubCode] = useState('HUB-HYD-01');
  const [hubApiKey, setHubApiKey] = useState('');
  const [batchShiftCode, setBatchShiftCode] = useState('SHIFT-1');
  const [batchIdempotencyKey, setBatchIdempotencyKey] = useState('');
  const [batchExpectedCount, setBatchExpectedCount] = useState(1);

  // Sheet upload form
  const [sheetClientId, setSheetClientId] = useState('SHEET-001');
  const [sheetSequence, setSheetSequence] = useState(1);
  const [sheetRefNo, setSheetRefNo] = useState('');
  const [sheetFile, setSheetFile] = useState<File | null>(null);
  const [sheetResponsesJson, setSheetResponsesJson] = useState('{"1":"A","2":"B"}');

  // Manual review resolve inputs
  const [resolvingSheetId, setResolvingSheetId] = useState<string | null>(null);
  const [reviewResolvedBy, setReviewResolvedBy] = useState('operator-admin');
  const [reviewNotes, setReviewNotes] = useState('');
  const [reviewResponsesJson, setReviewResponsesJson] = useState('{"1":"A","2":"B"}');

  // Answer keys, Scoring & Results
  const [answerKeyVersions, setAnswerKeyVersions] = useState<AnswerKeyVersionDto[]>([]);
  const [keyShiftCode, setKeyShiftCode] = useState('SHIFT-1');
  const [keyTotalQuestions, setKeyTotalQuestions] = useState(2);
  const [keyJson, setKeyJson] = useState(
    '[{"questionNumber":1,"correctOptions":["A"],"isDropped":false},{"questionNumber":2,"correctOptions":["B"],"isDropped":false}]',
  );
  const [keyChangeSummary, setKeyChangeSummary] = useState('Revised answer key updates');

  const [scoringBatches, setScoringBatches] = useState<
    Array<{
      id: string;
      batchType: 'INITIAL' | 'RESCORING';
      answerKeyVersion: number;
      status: string;
      totalJobs: number;
      completedJobs: number;
      failedJobs: number;
      requestedAt: string;
    }>
  >([]);
  const [resultsOverview, setResultsOverview] = useState<Awaited<
    ReturnType<typeof evalApi.adminGetResultsOverview>
  > | null>(null);
  const [publishAtInput, setPublishAtInput] = useState('');
  const [deptFailCount, setDeptFailCount] = useState(0);
  const [deptSubmissions, setDeptSubmissions] = useState<
    Array<{
      id: string;
      resultVersion: number;
      referenceNumber: string;
      rawMarks: number;
      normalisedMarks: number;
      selectedJobPosts: Array<{
        postCode: string;
        postName: string;
        departmentName: string;
        preferenceOrder: number;
      }> | null;
      deliveryStatus: string;
      attempts: number;
      lastError: string | null;
    }>
  >([]);

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    void api
      .listRecruitments()
      .then((res) => {
        setRecruitments(res.recruitments);
        if (res.recruitments[0]) {
          setSelectedExamId(res.recruitments[0].id);
        }
      })
      .catch(setError);
  }, []);

  const loadEvaluationConsole = async (examIdOverride?: string) => {
    const secret = adminSecret.trim();
    const examId = examIdOverride ?? selectedExamId;
    if (!secret || !examId) return;
    setError(null);
    setBusy(true);
    try {
      const [hubsRes, batchesRes, reviewRes, keysRes, scoreRes, resOverview, deptCfgRes, deptSubRes] =
        await Promise.all([
          evalApi.adminListHubs(secret),
          evalApi.adminListScanBatches(examId, secret),
          evalApi.adminListSheetsByStatus(examId, 'MANUAL_REVIEW_REQUIRED', secret),
          evalApi.adminListAnswerKeys(examId, secret),
          evalApi.adminListScoringBatches(examId, secret),
          evalApi.adminGetResultsOverview(examId, secret),
          evalApi.adminGetDepartmentConfig(secret),
          evalApi.adminListDepartmentSubmissions(examId, secret),
        ]);
      setHubs(hubsRes.hubs);
      if (hubsRes.hubs[0]) {
        setBatchHubCode(hubsRes.hubs[0].hubCode);
      }
      setScanBatches(batchesRes.batches);
      setManualReviewSheets(reviewRes.sheets);
      setAnswerKeyVersions(keysRes.versions);
      setScoringBatches(scoreRes.batches);
      setResultsOverview(resOverview);
      setDeptFailCount(deptCfgRes.config.failNextRequests);
      setDeptSubmissions(deptSubRes.submissions);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterHub = async (e: React.FormEvent) => {
    e.preventDefault();
    const secret = adminSecret.trim();
    if (!secret) return;
    setError(null);
    setBusy(true);
    try {
      const res = await evalApi.adminRegisterHub(
        { hubCode: newHubCode.trim().toUpperCase(), hubName: newHubName.trim() },
        secret,
      );
      if (res.apiKey) {
        setHubApiKey(res.apiKey);
        setBatchHubCode(res.hub.hubCode);
      }
      setStatusMessage(
        res.alreadyExists
          ? `Scanning hub ${res.hub.hubCode} already registered. Use Rotate Key if you need a new Hub API key.`
          : `Registered scanning hub ${res.hub.hubCode}. One-time Hub API Key generated and loaded below: ${res.apiKey}`,
      );
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleRotateHubKey = async (hubCode: string) => {
    const secret = adminSecret.trim();
    if (!secret) return;
    setError(null);
    setBusy(true);
    try {
      const res = await evalApi.adminRotateHubKey(hubCode, secret);
      setHubApiKey(res.apiKey);
      setBatchHubCode(res.hub.hubCode);
      setStatusMessage(`Rotated API Key for ${res.hub.hubCode} (one-time key loaded): ${res.apiKey}`);
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleCreateOrResumeBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = hubApiKey.trim();
    if (!key || !selectedExamId || !batchIdempotencyKey.trim()) return;
    setError(null);
    setBusy(true);
    try {
      const res = await evalApi.adminCreateOrResumeBatch(
        {
          hubCode: batchHubCode.trim().toUpperCase(),
          examId: selectedExamId,
          shiftCode: batchShiftCode.trim(),
          idempotencyKey: batchIdempotencyKey.trim(),
          expectedSheetCount: Number(batchExpectedCount) || 1,
        },
        key,
      );
      setActiveBatchDetail({
        batch: res.batch,
        uploadedSequences: res.uploadedSequences,
        missingSequences: res.missingSequences,
        sheets: res.sheets,
      });
      setStatusMessage(res.message);
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleUploadSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = hubApiKey.trim();
    if (!key || !activeBatchDetail || !sheetFile) return;
    setError(null);
    setBusy(true);
    try {
      const sha256 = await computeFileSha256(sheetFile);
      const fd = new FormData();
      fd.set('file', sheetFile);
      fd.set('clientSheetId', sheetClientId.trim());
      fd.set('sheetSequence', String(sheetSequence));
      fd.set('expectedSha256', sha256);
      if (sheetRefNo.trim()) {
        fd.set('referenceNumber', sheetRefNo.trim());
      }
      if (sheetResponsesJson.trim()) {
        fd.set('explicitResponses', sheetResponsesJson.trim());
      }

      const uploadRes = await evalApi.adminUploadScanSheet(activeBatchDetail.batch.id, fd, key);
      const refreshed = await evalApi.adminGetScanBatch(activeBatchDetail.batch.id, key, true);
      setActiveBatchDetail(refreshed);
      setStatusMessage(
        uploadRes.duplicateSheet
          ? `Sheet ${sheetClientId} already uploaded (skipped redundant transfer).`
          : `Uploaded & checksum-verified sheet ${sheetClientId}.`,
      );
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleCompleteBatch = async (batchId: string) => {
    const key = hubApiKey.trim();
    if (!key) return;
    setError(null);
    setBusy(true);
    try {
      const res = await evalApi.adminCompleteScanBatch(batchId, key);
      const detail = await evalApi.adminGetScanBatch(batchId, key, true);
      setActiveBatchDetail(detail);
      setStatusMessage(
        `${res.message} (Ingested ${res.answerSheetsCreated} sheet(s), queued ${res.scoringJobsQueued} scoring job(s))`,
      );
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleResolveManualReview = async (sheetId: string) => {
    const secret = adminSecret.trim();
    if (!secret) return;
    setError(null);
    setBusy(true);
    try {
      const parsedResponses = JSON.parse(reviewResponsesJson) as Record<string, string | null>;
      await evalApi.adminResolveManualReview(
        sheetId,
        {
          resolvedBy: reviewResolvedBy.trim(),
          notes: reviewNotes.trim() || undefined,
          responses: parsedResponses,
        },
        secret,
      );
      setResolvingSheetId(null);
      setStatusMessage(`Resolved manual review for sheet ${sheetId.slice(0, 8)} and ingested.`);
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handlePublishAnswerKey = async (mode: 'provisional' | 'revise') => {
    const secret = adminSecret.trim();
    if (!secret || !selectedExamId) return;
    setError(null);
    setBusy(true);
    try {
      const parsedQuestions = JSON.parse(keyJson) as Array<{
        questionNumber: number;
        correctOptions: string[];
        isDropped?: boolean;
        changeReason?: string;
      }>;
      if (mode === 'provisional') {
        await evalApi.adminPublishProvisionalKey(
          {
            examId: selectedExamId,
            changeSummary: 'Provisional Answer Key v1 published via Admin Console',
            publishedBy: 'operator-admin',
            papers: [
              {
                shiftCode: keyShiftCode.trim(),
                totalQuestions: Number(keyTotalQuestions) || parsedQuestions.length,
                questions: parsedQuestions,
              },
            ],
          },
          secret,
        );
        setStatusMessage('Published Provisional Answer Key v1.');
      } else {
        await evalApi.adminReviseAnswerKey(
          selectedExamId,
          {
            changeSummary: keyChangeSummary.trim() || 'Answer key revision published',
            publishedBy: 'operator-admin',
            papers: [
              {
                shiftCode: keyShiftCode.trim(),
                totalQuestions: Number(keyTotalQuestions) || parsedQuestions.length,
                questions: parsedQuestions,
              },
            ],
            autoTriggerRescoring: true,
          },
          secret,
        );
        setStatusMessage(
          'Published Revised Answer Key and triggered re-scoring across affected sheets.',
        );
      }
      await loadEvaluationConsole();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="card">
        <h1>Scanning Hub, Evaluation & Results Console</h1>
        <p className="muted">
          Manage district scanning hubs, resumable sheet uploads, manual reviews, answer-key
          revisions, re-scoring batches, shift normalisation, and result publication.
        </p>

        <ErrorBanner error={error} />
        {statusMessage && (
          <div className="alert alert-info" role="status">
            {statusMessage}
          </div>
        )}

        <div className="field">
          <label htmlFor="eval-admin-secret">Admin Secret Header (x-admin-secret)</label>
          <input
            id="eval-admin-secret"
            type="password"
            value={adminSecret}
            onChange={(e) => setAdminSecret(e.target.value)}
            placeholder="Enter EXAMINATION_ADMIN_SECRET / PAYMENT_ADMIN_SECRET"
          />
        </div>

        <div className="field">
          <label htmlFor="eval-exam-select">Examination</label>
          <select
            id="eval-exam-select"
            value={selectedExamId}
            onChange={(e) => setSelectedExamId(e.target.value)}
          >
            {recruitments.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title} ({r.status})
              </option>
            ))}
          </select>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={busy || !adminSecret.trim() || !selectedExamId}
            onClick={() => void loadEvaluationConsole()}
          >
            Load Scanning & Evaluation Data
          </button>
          <Link to="/admin/admit-cards" className="btn btn-secondary">
            Back to Allocation & Admit Cards
          </Link>
        </div>
      </div>

      {adminSecret.trim() && (
        <div className="card">
          <h2>1. Scanning Hubs & Resumable Batch Uploads</h2>
          <form onSubmit={(e) => void handleRegisterHub(e)} style={{ marginBottom: '1rem' }}>
            <div className="field">
              <label htmlFor="hub-code">Hub Code</label>
              <input
                id="hub-code"
                value={newHubCode}
                onChange={(e) => setNewHubCode(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="hub-name">Hub Name</label>
              <input
                id="hub-name"
                value={newHubName}
                onChange={(e) => setNewHubName(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-secondary" disabled={busy}>
              Register / Verify Scanning Hub
            </button>
          </form>

          {hubs.length > 0 && (
            <div style={{ marginBottom: '0.85rem' }}>
              <p className="muted">Active Hubs:</p>
              <div className="btn-row" style={{ flexWrap: 'wrap' }}>
                {hubs.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void handleRotateHubKey(h.hubCode)}
                  >
                    Rotate Key: {h.hubCode}
                  </button>
                ))}
              </div>
            </div>
          )}

          <form
            onSubmit={(e) => void handleCreateOrResumeBatch(e)}
            style={{
              border: '1px solid #e2e8f0',
              borderRadius: 6,
              padding: '0.85rem',
              marginBottom: '1rem',
            }}
          >
            <h3>Create or Resume Scanning Batch</h3>
            <div className="field">
              <label htmlFor="batch-hub">Hub Code</label>
              <input
                id="batch-hub"
                value={batchHubCode}
                onChange={(e) => setBatchHubCode(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="batch-hub-key">Scanning Hub API Key (Authorization: Hub &lt;key&gt;)</label>
              <input
                id="batch-hub-key"
                type="password"
                value={hubApiKey}
                onChange={(e) => setHubApiKey(e.target.value)}
                placeholder="Register or rotate a hub key above"
              />
            </div>
            <div className="field">
              <label htmlFor="batch-shift">Shift Code</label>
              <input
                id="batch-shift"
                value={batchShiftCode}
                onChange={(e) => setBatchShiftCode(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="batch-idem">Batch Idempotency Key</label>
              <input
                id="batch-idem"
                required
                value={batchIdempotencyKey}
                onChange={(e) => setBatchIdempotencyKey(e.target.value)}
                placeholder="e.g., HUB-HYD-01-SHIFT1-BATCH-01"
              />
            </div>
            <div className="field">
              <label htmlFor="batch-count">Expected Sheet Count</label>
              <input
                id="batch-count"
                type="number"
                min={1}
                value={batchExpectedCount}
                onChange={(e) => setBatchExpectedCount(Number(e.target.value))}
              />
            </div>
            <button type="submit" className="btn" disabled={busy}>
              Create / Resume Batch
            </button>
          </form>

          {activeBatchDetail && (
            <div
              style={{
                border: '1px solid #cbd5e1',
                borderRadius: 6,
                padding: '0.85rem',
                marginBottom: '1rem',
              }}
            >
              <h3>
                Active Batch <code>{activeBatchDetail.batch.id.slice(0, 8)}</code> (
                {activeBatchDetail.batch.status})
              </h3>
              <p className="muted">
                Uploaded: {activeBatchDetail.batch.uploadedSheetCount} /{' '}
                {activeBatchDetail.batch.expectedSheetCount} | Missing sequences:{' '}
                {activeBatchDetail.missingSequences.length > 0
                  ? activeBatchDetail.missingSequences.join(', ')
                  : 'None'}
                {activeBatchDetail.batch.duplicateSubmissionCount > 0
                  ? ` | Duplicate requests detected: ${activeBatchDetail.batch.duplicateSubmissionCount}`
                  : ''}
              </p>

              <form onSubmit={(e) => void handleUploadSheet(e)} style={{ marginBottom: '0.85rem' }}>
                <div className="field">
                  <label htmlFor="sheet-client-id">Client Sheet ID</label>
                  <input
                    id="sheet-client-id"
                    value={sheetClientId}
                    onChange={(e) => setSheetClientId(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="sheet-seq">Sheet Sequence #</label>
                  <input
                    id="sheet-seq"
                    type="number"
                    min={1}
                    value={sheetSequence}
                    onChange={(e) => setSheetSequence(Number(e.target.value))}
                  />
                </div>
                <div className="field">
                  <label htmlFor="sheet-ref">Candidate Reference Number (e.g. PH-2026-...)</label>
                  <input
                    id="sheet-ref"
                    value={sheetRefNo}
                    onChange={(e) => setSheetRefNo(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="sheet-resp">Extracted OMR Responses JSON</label>
                  <input
                    id="sheet-resp"
                    value={sheetResponsesJson}
                    onChange={(e) => setSheetResponsesJson(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="sheet-file">Scanned Answer Sheet File (PNG/JPEG/PDF)</label>
                  <input
                    id="sheet-file"
                    type="file"
                    accept="image/png,image/jpeg,application/pdf"
                    onChange={(e) => setSheetFile(e.target.files?.[0] ?? null)}
                  />
                </div>
                <div className="btn-row">
                  <button type="submit" className="btn btn-secondary" disabled={busy || !sheetFile}>
                    Upload Sheet with SHA-256 Check
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void handleCompleteBatch(activeBatchDetail.batch.id)}
                  >
                    Complete & Ingest Batch
                  </button>
                </div>
              </form>
            </div>
          )}

          {scanBatches.length > 0 && (
            <table className="kv-table">
              <thead>
                <tr>
                  <th>Hub / Key</th>
                  <th>Shift</th>
                  <th>Status</th>
                  <th>Uploaded / Expected</th>
                  <th>Ingested / Review / Failed</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {scanBatches.map((b) => (
                  <tr key={b.id}>
                    <td>
                      {b.hubCode} / <code>{b.idempotencyKey}</code>
                    </td>
                    <td>{b.shiftCode}</td>
                    <td>{b.status}</td>
                    <td>
                      {b.uploadedSheetCount} / {b.expectedSheetCount}
                    </td>
                    <td>
                      {b.ingestedSheetCount} / {b.manualReviewCount} / {b.failedSheetCount}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void evalApi
                            .adminGetScanBatch(b.id, adminSecret.trim())
                            .then(setActiveBatchDetail)
                            .catch(setError)
                        }
                      >
                        Inspect / Resume
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {manualReviewSheets.length > 0 && (
        <div className="card">
          <h2>Manual Review Queue ({manualReviewSheets.length})</h2>
          <table className="kv-table">
            <thead>
              <tr>
                <th>Sheet ID</th>
                <th>Reference #</th>
                <th>Reason</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {manualReviewSheets.map((s) => (
                <tr key={s.id}>
                  <td>
                    <code>{s.clientSheetId}</code>
                  </td>
                  <td>{s.referenceNumber ?? '—'}</td>
                  <td>{s.manualReviewReason ?? 'Manual check required'}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setResolvingSheetId(s.id)}
                    >
                      Verify & Resolve
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {resolvingSheetId && (
            <div style={{ marginTop: '1rem' }}>
              <div className="field">
                <label htmlFor="rev-by">Verified By</label>
                <input
                  id="rev-by"
                  value={reviewResolvedBy}
                  onChange={(e) => setReviewResolvedBy(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="rev-notes">Notes</label>
                <input
                  id="rev-notes"
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="rev-resp">Verified OMR Responses JSON</label>
                <input
                  id="rev-resp"
                  value={reviewResponsesJson}
                  onChange={(e) => setReviewResponsesJson(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => void handleResolveManualReview(resolvingSheetId)}
              >
                Approve & Ingest Sheet
              </button>
            </div>
          )}
        </div>
      )}

      {adminSecret.trim() && (
        <div className="card">
          <h2>2. Answer Keys, Scoring & Re-scoring</h2>
          <div className="field">
            <label htmlFor="key-shift">Shift Code</label>
            <input
              id="key-shift"
              value={keyShiftCode}
              onChange={(e) => setKeyShiftCode(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="key-total">Total Questions in Shift Paper (150 for full exam)</label>
            <input
              id="key-total"
              type="number"
              min={1}
              max={500}
              value={keyTotalQuestions}
              onChange={(e) => setKeyTotalQuestions(Number(e.target.value))}
            />
          </div>
          <div className="field">
            <label htmlFor="key-json">Questions JSON Array</label>
            <textarea
              id="key-json"
              rows={4}
              value={keyJson}
              onChange={(e) => setKeyJson(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="key-summary">Revision Summary</label>
            <input
              id="key-summary"
              value={keyChangeSummary}
              onChange={(e) => setKeyChangeSummary(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ marginBottom: '1rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void handlePublishAnswerKey('provisional')}
            >
              Publish Provisional v1
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handlePublishAnswerKey('revise')}
            >
              Publish Revised Key & Auto-Rescore
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || !selectedExamId}
              onClick={() =>
                void evalApi
                  .adminTriggerScoring(selectedExamId, adminSecret.trim())
                  .then(() => loadEvaluationConsole())
                  .catch(setError)
              }
            >
              Trigger Scoring Batch
            </button>
          </div>

          {answerKeyVersions.length > 0 && (
            <table className="kv-table" style={{ marginBottom: '1rem' }}>
              <thead>
                <tr>
                  <th>Version</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Shifts</th>
                  <th>Summary</th>
                </tr>
              </thead>
              <tbody>
                {answerKeyVersions.map((v) => (
                  <tr key={v.id}>
                    <td>v{v.versionNumber}</td>
                    <td>{v.keyType}</td>
                    <td>{v.status}</td>
                    <td>{v.papers.map((p) => `${p.shiftCode} (${p.totalQuestions}Q)`).join(', ')}</td>
                    <td>{v.changeSummary ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {scoringBatches.length > 0 && (
            <table className="kv-table">
              <thead>
                <tr>
                  <th>Batch Type</th>
                  <th>Key Version</th>
                  <th>Status</th>
                  <th>Completed / Total</th>
                  <th>Failed</th>
                </tr>
              </thead>
              <tbody>
                {scoringBatches.map((sb) => (
                  <tr key={sb.id}>
                    <td>{sb.batchType}</td>
                    <td>v{sb.answerKeyVersion}</td>
                    <td>{sb.status}</td>
                    <td>
                      {sb.completedJobs} / {sb.totalJobs}
                    </td>
                    <td>{sb.failedJobs}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {resultsOverview && (
        <div className="card">
          <h2>3. Normalisation & Result Publication</h2>
          <p>
            Readiness:{' '}
            <strong>{resultsOverview.readiness.ready ? 'READY' : 'BLOCKED'}</strong>
            {resultsOverview.readiness.blockers.length > 0
              ? ` — Blockers: ${resultsOverview.readiness.blockers.join('; ')}`
              : ''}
          </p>
          {resultsOverview.normalisationRun && (
            <p className="muted">
              Normalisation v{resultsOverview.normalisationRun.normalisationVersion} (Key v
              {resultsOverview.normalisationRun.answerKeyVersion}): Overall Mean ={' '}
              <strong>{resultsOverview.normalisationRun.overallMean}</strong>, StdDev ={' '}
              <strong>{resultsOverview.normalisationRun.overallStdDev}</strong> (
              {resultsOverview.normalisationRun.totalCandidates} candidates)
            </p>
          )}
          {resultsOverview.publication && (
            <p className="muted">
              Publication: <strong>{resultsOverview.publication.status}</strong> (Result v
              {resultsOverview.publication.resultVersion})
            </p>
          )}

          <div className="field">
            <label htmlFor="publish-at">Optional Scheduled Publish ISO Time (blank = now)</label>
            <input
              id="publish-at"
              value={publishAtInput}
              onChange={(e) => setPublishAtInput(e.target.value)}
              placeholder="2026-12-06T18:00:00Z"
            />
          </div>
          <div className="btn-row" style={{ marginBottom: '1rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                void evalApi
                  .adminNormaliseExam(selectedExamId, adminSecret.trim())
                  .then(() => loadEvaluationConsole())
                  .catch(setError)
              }
            >
              Compute Normalisation
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || !resultsOverview.readiness.ready}
              onClick={() =>
                void evalApi
                  .adminPublishResults(
                    selectedExamId,
                    publishAtInput.trim() || undefined,
                    adminSecret.trim(),
                  )
                  .then(() => loadEvaluationConsole())
                  .catch(setError)
              }
            >
              Publish / Schedule Results
            </button>
          </div>

          {resultsOverview.results.length > 0 && (
            <table className="kv-table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Shift</th>
                  <th>Raw (Prev)</th>
                  <th>Normalised (Prev)</th>
                  <th>Key / Norm</th>
                  <th>Revision Note</th>
                </tr>
              </thead>
              <tbody>
                {resultsOverview.results.map((r) => (
                  <tr key={r.applicationId}>
                    <td>
                      <code>{r.referenceNumber}</code>
                    </td>
                    <td>{r.shiftCode}</td>
                    <td>
                      {r.rawMarks}
                      {r.previousRawMarks !== null ? ` (${r.previousRawMarks})` : ''}
                    </td>
                    <td>
                      {r.normalisedMarks}
                      {r.previousNormalisedMarks !== null
                        ? ` (${r.previousNormalisedMarks})`
                        : ''}
                    </td>
                    <td>
                      v{r.answerKeyVersion} / v{r.normalisationVersion}
                    </td>
                    <td>{r.revisionDeltaReason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {selectedExamId && resultsOverview && (
        <div className="card">
          <h2>Department Merit List Handoff Simulator</h2>
          <p className="muted">
            Dispatches final merit list entries (with candidate Job Post preferences) to the
            simulated Department portal. Pending injected 503 failures: <strong>{deptFailCount}</strong>.
          </p>
          <div className="btn-row" style={{ marginBottom: '1rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                void evalApi
                  .adminUpdateDepartmentConfig(1, adminSecret.trim())
                  .then(() => loadEvaluationConsole())
                  .catch(setError)
              }
            >
              Inject 1 Department 503 Failure
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                void evalApi
                  .adminHandoffDepartmentMerit(selectedExamId, adminSecret.trim())
                  .then((res) => {
                    setStatusMessage(
                      `Handoff v${res.resultVersion}: ${res.deliveredCount} delivered, ${res.failedCount} failed.`,
                    );
                    return loadEvaluationConsole();
                  })
                  .catch((err) => {
                    setError(err);
                    return loadEvaluationConsole();
                  })
              }
            >
              Dispatch Merit List to Department
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                void evalApi
                  .adminRetryDepartmentHandoff(selectedExamId, adminSecret.trim())
                  .then((res) => {
                    setStatusMessage(
                      `Retried ${res.retriedCount} handoff(s); ${res.deliveredCount} delivered.`,
                    );
                    return loadEvaluationConsole();
                  })
                  .catch(setError)
              }
            >
              Retry Failed Department Handoffs
            </button>
          </div>

          {deptSubmissions.length > 0 && (
            <table className="kv-table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Result v</th>
                  <th>Normalised</th>
                  <th>Selected Posts</th>
                  <th>Delivery</th>
                  <th>Attempts</th>
                </tr>
              </thead>
              <tbody>
                {deptSubmissions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <code>{s.referenceNumber}</code>
                    </td>
                    <td>v{s.resultVersion}</td>
                    <td>{s.normalisedMarks}</td>
                    <td>
                      {s.selectedJobPosts?.map((p) => p.postCode).join(', ') || '—'}
                    </td>
                    <td>{s.deliveryStatus}</td>
                    <td>{s.attempts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
