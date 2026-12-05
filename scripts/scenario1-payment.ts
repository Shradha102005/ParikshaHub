import { randomUUID } from 'node:crypto';

const API_URL = process.env.APPLICATION_SERVICE_URL ?? 'http://localhost:3001';
const DEFAULT_RECRUITMENT_ID = '11111111-1111-4111-8111-111111111101';

async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, options);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${path}: ${JSON.stringify(body)}`);
  }
  return body as T;
}

async function main(): Promise<void> {
  const tag = randomUUID().slice(0, 8);
  const email = `scenario1.${tag}@example.com`;
  const password = 'Scenario1Pass#2026';

  console.log('=== ParikshaHub Mandatory Scenario 1 Runner ===');
  console.log(`Target API: ${API_URL}`);

  // Seed/lookup open recruitment & Telangana districts
  const recRes = await apiFetch<{ recruitments: Array<{ id: string; status: string }> }>(
    '/recruitments?status=OPEN',
  );
  const recruitmentId =
    recRes.recruitments.find((r) => r.id === DEFAULT_RECRUITMENT_ID)?.id ??
    recRes.recruitments[0]?.id;
  if (!recruitmentId) {
    throw new Error('No OPEN recruitment found. Run npm run prisma:seed first.');
  }

  const distRes = await apiFetch<{ districts: Array<{ id: string; name: string }> }>(
    '/locations/districts',
  );
  if (distRes.districts.length < 3) {
    throw new Error('Expected seeded Telangana districts. Run npm run prisma:seed first.');
  }

  // Register & login candidate
  await apiFetch('/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'Scenario One Candidate' }),
  });
  const login = await apiFetch<{ accessToken: string }>('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${login.accessToken}`,
  };

  // Complete profile
  await apiFetch('/candidates/me', {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({
      fullName: 'Scenario One Candidate',
      dateOfBirth: '1999-04-12',
    }),
  });

  // Create draft application with 3 distinct Telangana districts
  const draft = await apiFetch<{ application: { id: string } }>('/applications', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      recruitmentId,
      districtPreferences: [
        { districtId: distRes.districts[0].id, preferenceRank: 1 },
        { districtId: distRes.districts[1].id, preferenceRank: 2 },
        { districtId: distRes.districts[2].id, preferenceRank: 3 },
      ],
    }),
  });
  const applicationId = draft.application.id;

  // Upload required documents
  const uploadDoc = async (docType: string, bytes: Uint8Array, fileName: string, mime: string) => {
    const form = new FormData();
    form.append('documentType', docType);
    form.append('file', new Blob([bytes], { type: mime }), fileName);
    const res = await fetch(`${API_URL}/applications/${applicationId}/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form,
    });
    if (!res.ok) {
      throw new Error(`Document upload failed: HTTP ${res.status}`);
    }
  };
  await uploadDoc('PHOTOGRAPH', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'photo.jpg', 'image/jpeg');
  await uploadDoc('IDENTITY_PROOF', new TextEncoder().encode('%PDF-1.4\n'), 'id.pdf', 'application/pdf');

  // Submit application
  const submitted = await apiFetch<{ application: { referenceNumber: string } }>(
    `/applications/${applicationId}/submit`,
    { method: 'POST', headers: authHeaders },
  );
  console.log(`1. Submitted application ${submitted.application.referenceNumber}`);

  // Step 1: Initiate payment
  const init = await apiFetch<{ payment: { id: string; status: string; amount: number } }>(
    `/applications/${applicationId}/payments`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': `scenario1-${tag}` },
      body: JSON.stringify({}),
    },
  );
  const paymentId = init.payment.id;
  console.log(`2. Initiated payment ${paymentId}: status=${init.payment.status}, amount=${init.payment.amount}`);

  // Step 2: Inject gateway timeout
  const timeout = await apiFetch<{ paymentStatus: string }>(
    `/simulator/payments/${paymentId}/timeout`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  );
  console.log(`3. Injected gateway timeout: paymentStatus=${timeout.paymentStatus}`);

  // Step 3: Deliver success callback
  const success1 = await apiFetch<{ webhookResult: { outcome: string } }>(
    `/simulator/payments/${paymentId}/success`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  );
  console.log(`4. Delivered first success callback: outcome=${success1.webhookResult.outcome}`);

  // Step 4: Deliver exact duplicate success callback
  const dup = await apiFetch<{ webhookResult: { outcome: string } }>(
    `/simulator/payments/${paymentId}/duplicate-callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'EXACT_DUPLICATE' }),
    },
  );
  console.log(`5. Delivered duplicate success callback: outcome=${dup.webhookResult.outcome}`);

  // Step 5: Deliver delayed (1 hour late) duplicate callback with new event ID
  const delayed = await apiFetch<{ webhookResult: { outcome: string } }>(
    `/simulator/payments/${paymentId}/duplicate-callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'NEW_EVENT_ID', status: 'SUCCESS', delayedSeconds: 3600 }),
    },
  );
  console.log(`6. Delivered 1-hour delayed callback: outcome=${delayed.webhookResult.outcome}`);

  // Step 6 & 7: Query final payment status & verify single payment in history
  const finalStatus = await apiFetch<{
    payment: { id: string; status: string; amount: number; callbackEvents: unknown[] };
  }>(`/applications/${applicationId}/payment`, { headers: authHeaders });

  const history = await apiFetch<{ payments: Array<{ id: string; status: string }> }>(
    '/payments',
    { headers: authHeaders },
  );

  if (finalStatus.payment.status !== 'SUCCESS') {
    throw new Error(`Expected final payment status SUCCESS, got ${finalStatus.payment.status}`);
  }
  if (history.payments.length !== 1) {
    throw new Error(`Expected exactly 1 payment record, got ${history.payments.length}`);
  }

  console.log(
    `7. Verified final status=${finalStatus.payment.status}, totalPayments=${history.payments.length}, storedCallbacks=${finalStatus.payment.callbackEvents.length}`,
  );
  console.log('=== Scenario 1 PASSED ===');
}

main().catch((err) => {
  console.error('Scenario 1 FAILED:', err);
  process.exit(1);
});
