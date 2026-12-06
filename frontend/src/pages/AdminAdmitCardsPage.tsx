import { useEffect, useState } from 'react';
import {
  api,
  examApi,
  type AdminRecruitmentSummary,
  type AdmitCardBatchDto,
  type AdmitCardFailureDto,
  type AdmitCardJobDto,
  type DistrictOption,
  type ExaminationCentreSummary,
  type ExaminationLifecycleStatus,
  type Recruitment,
} from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function AdminAdmitCardsPage() {
  const [adminSecret, setAdminSecret] = useState('');
  const [recruitments, setRecruitments] = useState<Recruitment[]>([]);
  const [adminRecruitments, setAdminRecruitments] = useState<AdminRecruitmentSummary[] | null>(
    null,
  );
  const [selectedExamId, setSelectedExamId] = useState('');

  // Create recruitment inline form
  const [showCreateRec, setShowCreateRec] = useState(false);
  const [newRecTitle, setNewRecTitle] = useState('');
  const [newRecVacancies, setNewRecVacancies] = useState(100);
  const [newRecFee, setNewRecFee] = useState(500);

  // Schedule & centre setup
  const [districts, setDistricts] = useState<DistrictOption[]>([]);
  const [centres, setCentres] = useState<ExaminationCentreSummary[]>([]);
  const [examDate, setExamDate] = useState('2026-10-18');
  const [shift, setShift] = useState('Forenoon (09:30 AM - 12:30 PM)');
  const [showCreateCentre, setShowCreateCentre] = useState(false);
  const [newCentreName, setNewCentreName] = useState('');
  const [newCentreCode, setNewCentreCode] = useState('');
  const [newCentreDistrictId, setNewCentreDistrictId] = useState('');
  const [newCentreAddress, setNewCentreAddress] = useState('');
  const [newCentreCapacity, setNewCentreCapacity] = useState(50);

  // Allocation + admit card state
  const [allocationSummary, setAllocationSummary] = useState<{
    lifecycleStatus: ExaminationLifecycleStatus;
    totalEligible: number;
    allocatedCount: number;
    unallocatedCount: number;
    pendingCount: number;
    examDate?: string | null;
    shift?: string | null;
  } | null>(null);
  const [batches, setBatches] = useState<AdmitCardBatchDto[]>([]);
  const [selectedBatch, setSelectedBatch] = useState<{
    batch: AdmitCardBatchDto;
    jobs: AdmitCardJobDto[];
  } | null>(null);
  const [failures, setFailures] = useState<AdmitCardFailureDto[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    void Promise.all([api.listRecruitments(), api.listDistricts()])
      .then(([recRes, distRes]) => {
        setRecruitments(recRes.recruitments);
        if (recRes.recruitments[0]) {
          setSelectedExamId(recRes.recruitments[0].id);
        }
        setDistricts(distRes.districts);
        const hyd = distRes.districts.find((d) => d.name === 'Hyderabad') ?? distRes.districts[0];
        if (hyd) {
          setNewCentreDistrictId(hyd.id);
        }
      })
      .catch((err) => setError(err));
  }, []);

  const loadOperatorOverview = async (examIdOverride?: string) => {
    const secret = adminSecret.trim();
    const targetExamId = examIdOverride ?? selectedExamId;
    if (!secret) return;
    setError(null);
    setBusy(true);
    try {
      const [recRes, centreRes] = await Promise.all([
        api.adminListRecruitments(secret, false),
        examApi.adminListCentres(secret),
      ]);
      setAdminRecruitments(recRes.recruitments);
      setCentres(centreRes.centres);

      const resolvedExamId =
        targetExamId && recRes.recruitments.some((r) => r.id === targetExamId)
          ? targetExamId
          : (recRes.recruitments[0]?.id ?? targetExamId);

      if (resolvedExamId && resolvedExamId !== selectedExamId) {
        setSelectedExamId(resolvedExamId);
      }

      if (resolvedExamId) {
        const [summaryRes, batchesRes, failuresRes] = await Promise.all([
          examApi.adminGetAllocationSummary(resolvedExamId, secret),
          examApi.adminListAdmitCardBatches(resolvedExamId, secret),
          examApi.adminListFailures(resolvedExamId, secret),
        ]);
        setAllocationSummary({
          lifecycleStatus: summaryRes.lifecycleStatus,
          totalEligible: summaryRes.totalEligible,
          allocatedCount: summaryRes.allocatedCount,
          unallocatedCount: summaryRes.unallocatedCount,
          pendingCount: summaryRes.pendingCount,
          examDate: summaryRes.examDate,
          shift: summaryRes.shift,
        });
        if (summaryRes.examDate) setExamDate(summaryRes.examDate);
        if (summaryRes.shift) setShift(summaryRes.shift);
        setBatches(batchesRes.batches);
        setFailures(failuresRes.failures);
        if (batchesRes.batches[0]) {
          const detail = await examApi.adminGetBatchDetail(batchesRes.batches[0].id, secret);
          setSelectedBatch(detail);
        } else {
          setSelectedBatch(null);
        }
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRecruitment = async (e: React.FormEvent) => {
    e.preventDefault();
    const secret = adminSecret.trim();
    if (!secret || !newRecTitle.trim()) return;
    setError(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      const res = await api.adminCreateRecruitment(
        {
          title: newRecTitle.trim(),
          totalVacancies: Number(newRecVacancies) || 100,
          examinationFee: Number(newRecFee) || 0,
          status: 'OPEN',
        },
        secret,
      );
      setNewRecTitle('');
      setShowCreateRec(false);
      setSelectedExamId(res.recruitment.id);
      setStatusMessage(`Created genuine OPEN recruitment "${res.recruitment.title}".`);
      await loadOperatorOverview(res.recruitment.id);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleToggleRecruitmentStatus = async (rec: AdminRecruitmentSummary) => {
    const secret = adminSecret.trim();
    if (!secret) return;
    const nextStatus = rec.status === 'OPEN' ? 'CLOSED' : 'OPEN';
    setError(null);
    setBusy(true);
    try {
      await api.adminUpdateRecruitmentStatus(rec.id, nextStatus, secret);
      setStatusMessage(`Updated "${rec.title}" status to ${nextStatus}.`);
      await loadOperatorOverview(rec.id);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleSaveSchedule = async () => {
    const secret = adminSecret.trim();
    if (!secret || !selectedExamId) return;
    setError(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      await examApi.adminUpsertExamSchedule(
        selectedExamId,
        { examDate: examDate.trim() || null, shift: shift.trim() || null },
        secret,
      );
      setStatusMessage(`Saved examination schedule (${examDate} / ${shift}).`);
      await loadOperatorOverview();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleCreateCentre = async (e: React.FormEvent) => {
    e.preventDefault();
    const secret = adminSecret.trim();
    if (!secret || !newCentreName.trim() || !newCentreCode.trim() || !newCentreDistrictId) return;
    setError(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      const res = await examApi.adminCreateCentre(
        {
          centreName: newCentreName.trim(),
          centreCode: newCentreCode.trim().toUpperCase(),
          districtId: newCentreDistrictId,
          fullAddress: newCentreAddress.trim(),
          totalSeatCapacity: Number(newCentreCapacity) || 50,
          accessibilityFacilities: {
            wheelchairAccess: true,
            groundFloorAvailable: true,
            scribeRoomSupport: true,
            accessibleWashroom: true,
          },
        },
        secret,
      );
      setNewCentreName('');
      setNewCentreCode('');
      setNewCentreAddress('');
      setShowCreateCentre(false);
      setStatusMessage(`Added centre ${res.centre.centreCode} (${res.centre.centreName}).`);
      await loadOperatorOverview();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleRunAllocation = async () => {
    const secret = adminSecret.trim();
    if (!selectedExamId || !secret) return;
    setError(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      const res = await examApi.adminRunAllocation(selectedExamId, secret);
      setStatusMessage(
        `Allocation run finished (${res.lifecycleStatus}): ${res.allocatedCount} allocated, ${res.unallocatedCount} unallocated out of ${res.totalEligible} eligible submitted applications.`,
      );
      await loadOperatorOverview();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleTriggerGeneration = async () => {
    const secret = adminSecret.trim();
    if (!selectedExamId || !secret) return;
    setError(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      const res = await examApi.adminTriggerAdmitCards(selectedExamId, secret);
      setStatusMessage(
        res.idempotentReplay
          ? `Returned existing batch ${res.batch.id} (${res.batch.status}).`
          : `Queued admit card batch ${res.batch.id} with ${res.jobsCreated} job(s).`,
      );
      await loadOperatorOverview();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const handleRecoverBatch = async (batchId: string) => {
    const secret = adminSecret.trim();
    if (!secret) return;
    setError(null);
    setBusy(true);
    try {
      const res = await examApi.adminRecoverBatch(batchId, secret);
      setStatusMessage(
        `Recovery scan: ${res.incompleteJobsFound} incomplete job(s), re-enqueued ${res.enqueuedCount}.`,
      );
      await loadOperatorOverview();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const selectableRecruitments: Recruitment[] = adminRecruitments ?? recruitments;

  return (
    <div>
      <div className="card">
        <h1>Admin Console: Recruitments, Allocation & Admit Cards</h1>
        <p className="muted">
          Authorized operator console to manage genuine recruitments, configure exam schedules &
          centres, trigger centre allocation, and monitor asynchronous admit-card generation.
        </p>

        <ErrorBanner error={error} />
        {statusMessage && (
          <div className="alert alert-info" role="status">
            {statusMessage}
          </div>
        )}

        <div className="field">
          <label htmlFor="admin-secret-input">Admin Secret Header (x-admin-secret)</label>
          <input
            id="admin-secret-input"
            type="password"
            value={adminSecret}
            onChange={(e) => setAdminSecret(e.target.value)}
            placeholder="Enter EXAMINATION_ADMIN_SECRET / PAYMENT_ADMIN_SECRET"
          />
        </div>

        <div className="field">
          <label htmlFor="exam-select">Selected Genuine Examination</label>
          <select
            id="exam-select"
            value={selectedExamId}
            onChange={(e) => setSelectedExamId(e.target.value)}
          >
            {selectableRecruitments.map((r) => (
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
            disabled={busy || !adminSecret.trim()}
            onClick={() => void loadOperatorOverview()}
          >
            Load Admin Overview
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy || !adminSecret.trim()}
            onClick={() => setShowCreateRec((v) => !v)}
          >
            {showCreateRec ? 'Cancel New Recruitment' : 'New Genuine Recruitment'}
          </button>
        </div>
      </div>

      {showCreateRec && (
        <div className="card">
          <h2>Create Genuine Recruitment</h2>
          <form onSubmit={(e) => void handleCreateRecruitment(e)}>
            <div className="field">
              <label htmlFor="new-rec-title">Recruitment Title</label>
              <input
                id="new-rec-title"
                required
                value={newRecTitle}
                onChange={(e) => setNewRecTitle(e.target.value)}
                placeholder="e.g., Telangana State Group-II Services 2026"
              />
            </div>
            <div className="field">
              <label htmlFor="new-rec-vacancies">Total Vacancies</label>
              <input
                id="new-rec-vacancies"
                type="number"
                min={1}
                value={newRecVacancies}
                onChange={(e) => setNewRecVacancies(Number(e.target.value))}
              />
            </div>
            <div className="field">
              <label htmlFor="new-rec-fee">Examination Fee (₹)</label>
              <input
                id="new-rec-fee"
                type="number"
                min={0}
                value={newRecFee}
                onChange={(e) => setNewRecFee(Number(e.target.value))}
              />
            </div>
            <button type="submit" className="btn" disabled={busy || !adminSecret.trim()}>
              Create OPEN Recruitment
            </button>
          </form>
        </div>
      )}

      {adminRecruitments && (
        <div className="card">
          <h2>Genuine Recruitments ({adminRecruitments.length})</h2>
          <p className="muted">
            Automated scenario test runs are excluded from candidate views and this default list.
          </p>
          <table className="kv-table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Status</th>
                <th>Submitted Apps</th>
                <th>Fee Settled / Waived</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {adminRecruitments.map((r) => (
                <tr key={r.id}>
                  <td>{r.title}</td>
                  <td>{r.status}</td>
                  <td>
                    {r.stats.submittedCount} submitted ({r.stats.draftCount} draft)
                  </td>
                  <td>
                    {r.stats.paymentSettledCount} settled ({r.stats.feeWaivedCount} waived)
                  </td>
                  <td>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void loadOperatorOverview(r.id)}
                      >
                        Select
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() => void handleToggleRecruitmentStatus(r)}
                      >
                        {r.status === 'OPEN' ? 'Close' : 'Reopen'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedExamId && adminSecret.trim() && (
        <div className="card">
          <h2>Examination Schedule, Centres & Allocation</h2>
          <div className="field">
            <label htmlFor="exam-date-input">Exam Date (YYYY-MM-DD)</label>
            <input
              id="exam-date-input"
              value={examDate}
              onChange={(e) => setExamDate(e.target.value)}
              placeholder="2026-10-18"
            />
          </div>
          <div className="field">
            <label htmlFor="exam-shift-input">Shift</label>
            <input
              id="exam-shift-input"
              value={shift}
              onChange={(e) => setShift(e.target.value)}
              placeholder="Forenoon (09:30 AM - 12:30 PM)"
            />
          </div>
          <div className="btn-row" style={{ marginBottom: '1rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void handleSaveSchedule()}
            >
              Save Schedule
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => setShowCreateCentre((v) => !v)}
            >
              {showCreateCentre ? 'Hide Add Centre' : 'Add Telangana Exam Centre'}
            </button>
          </div>

          {showCreateCentre && (
            <form
              onSubmit={(e) => void handleCreateCentre(e)}
              style={{
                border: '1px solid #e2e8f0',
                padding: '0.85rem',
                borderRadius: 6,
                marginBottom: '1rem',
              }}
            >
              <div className="field">
                <label htmlFor="centre-name">Centre Name</label>
                <input
                  id="centre-name"
                  required
                  value={newCentreName}
                  onChange={(e) => setNewCentreName(e.target.value)}
                  placeholder="Osmania University Examination Block A"
                />
              </div>
              <div className="field">
                <label htmlFor="centre-code">Centre Code</label>
                <input
                  id="centre-code"
                  required
                  value={newCentreCode}
                  onChange={(e) => setNewCentreCode(e.target.value)}
                  placeholder="HYD-OU-01"
                />
              </div>
              <div className="field">
                <label htmlFor="centre-district">Telangana District</label>
                <select
                  id="centre-district"
                  value={newCentreDistrictId}
                  onChange={(e) => setNewCentreDistrictId(e.target.value)}
                >
                  {districts.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.code})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="centre-address">Full Address</label>
                <input
                  id="centre-address"
                  required
                  value={newCentreAddress}
                  onChange={(e) => setNewCentreAddress(e.target.value)}
                  placeholder="Amberpet, Hyderabad, Telangana 500007"
                />
              </div>
              <div className="field">
                <label htmlFor="centre-capacity">Seat Capacity</label>
                <input
                  id="centre-capacity"
                  type="number"
                  min={1}
                  value={newCentreCapacity}
                  onChange={(e) => setNewCentreCapacity(Number(e.target.value))}
                />
              </div>
              <button type="submit" className="btn" disabled={busy}>
                Save Examination Centre
              </button>
            </form>
          )}

          {centres.length > 0 && (
            <p className="muted" style={{ marginBottom: '0.75rem' }}>
              Active genuine centres registered:{' '}
              <strong>{centres.filter((c) => c.isActive).length}</strong> (total capacity{' '}
              {centres
                .filter((c) => c.isActive)
                .reduce((sum, c) => sum + c.totalSeatCapacity, 0)}{' '}
              seats)
            </p>
          )}

          {allocationSummary && (
            <table className="kv-table" style={{ marginBottom: '1rem' }}>
              <tbody>
                <tr>
                  <th>Allocation Lifecycle</th>
                  <td>
                    <span className="badge badge-pending">
                      {allocationSummary.lifecycleStatus}
                    </span>
                  </td>
                </tr>
                <tr>
                  <th>Submitted Eligible Applications</th>
                  <td>{allocationSummary.totalEligible}</td>
                </tr>
                <tr>
                  <th>Allocated Candidates</th>
                  <td>
                    <strong>{allocationSummary.allocatedCount}</strong>
                  </td>
                </tr>
                <tr>
                  <th>Pending / Unallocated</th>
                  <td>
                    {allocationSummary.pendingCount} pending / {allocationSummary.unallocatedCount}{' '}
                    unallocated
                  </td>
                </tr>
              </tbody>
            </table>
          )}

          <div className="btn-row">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void handleRunAllocation()}
            >
              Trigger Centre Allocation
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handleTriggerGeneration()}
            >
              Trigger Admit Card Generation
            </button>
          </div>
        </div>
      )}

      {batches.length > 0 && (
        <div className="card">
          <h2>Admit Card Generation Batches</h2>
          <table className="kv-table">
            <thead>
              <tr>
                <th>Batch ID</th>
                <th>Status</th>
                <th>Completed / Total</th>
                <th>Failed</th>
                <th>Requested</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {batches.map((b) => (
                <tr key={b.id}>
                  <td>
                    <code>{b.id.slice(0, 8)}</code>
                  </td>
                  <td>{b.status}</td>
                  <td>
                    {b.completedJobs} / {b.totalJobs}
                  </td>
                  <td>{b.failedJobs}</td>
                  <td>{new Date(b.requestedAt).toLocaleString()}</td>
                  <td>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void examApi
                            .adminGetBatchDetail(b.id, adminSecret.trim())
                            .then(setSelectedBatch)
                            .catch(setError)
                        }
                      >
                        Inspect Jobs
                      </button>
                      {(b.status === 'QUEUED' || b.status === 'PROCESSING') && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleRecoverBatch(b.id)}
                        >
                          Recover Incomplete
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedBatch && (
        <div className="card">
          <h2>
            Batch Jobs (<code>{selectedBatch.batch.id.slice(0, 8)}</code> —{' '}
            {selectedBatch.batch.status})
          </h2>
          <table className="kv-table">
            <thead>
              <tr>
                <th>Application</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Admit Card #</th>
                <th>Last Error</th>
              </tr>
            </thead>
            <tbody>
              {selectedBatch.jobs.map((j) => (
                <tr key={j.id}>
                  <td>
                    <code>{j.applicationId.slice(0, 8)}</code>
                  </td>
                  <td>{j.status}</td>
                  <td>
                    {j.attempts} / {j.maxAttempts}
                  </td>
                  <td>{j.admitCardNumber ? <code>{j.admitCardNumber}</code> : '—'}</td>
                  <td>{j.lastError ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {failures.length > 0 && (
        <div className="card">
          <h2>Generation Failures</h2>
          <table className="kv-table">
            <thead>
              <tr>
                <th>Job ID</th>
                <th>Application</th>
                <th>Attempts</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {failures.map((f) => (
                <tr key={f.jobId}>
                  <td>
                    <code>{f.jobId.slice(0, 8)}</code>
                  </td>
                  <td>
                    <code>{f.applicationId}</code>
                  </td>
                  <td>
                    {f.attempts} / {f.maxAttempts}
                  </td>
                  <td>{f.lastError}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
