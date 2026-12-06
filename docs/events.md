# ParikshaHub Event Contracts & RabbitMQ Topology

All asynchronous domain events share the `@parikshahub/contracts` `EventEnvelope<T>` (`eventId`, `eventType`, `eventVersion`, `timestamp`, `correlationId`, `payload`) published via persistent PostgreSQL `OutboxEvent` tables (`FOR UPDATE SKIP LOCKED`) onto RabbitMQ topic exchange `parikshahub.events` with durable `.dlq` queues bound to `parikshahub.events.dlx`.

## Domain Events

| Event Routing Key | Producer | Consumer(s) | Idempotency Mechanism |
| --- | --- | --- | --- |
| `ApplicationSubmitted.v1` | `application-service` | `examination-service` (`examination-service.application-submitted`) | `ProcessedEvent(eventId)` + upserted `SubmittedApplication` |
| `PaymentInitiated.v1`, `PaymentSucceeded.v1`, `PaymentFailed.v1`, `PaymentWaived.v1` | `application-service` | `examination-service` (`examination-service.payment-events`) | `ProcessedEvent(eventId)` + atomic payment flag update |
| `examination.allocation.requested.v1` | `examination-service` (`AllocationDeadlineScheduler`) | `examination-service` (`examination-service.auto-allocation`) | Advisory lock on `examId` + `ProcessedEvent(eventId)` |
| `examination.seat.allocated.v1`, `examination.seat.reallocated.v1` | `examination-service` | Downstream audit / notification listeners | `eventId` |
| `AdmitCardGenerationRequested.v1` | `examination-service` | `admit-card-worker` (`admit-card-worker.jobs`) | `claimJob` atomic row lock + `admitCard.isValid` check |
| `admit-card.replacement.requested.v1` | `examination-service` | `admit-card-worker` (`admit-card-worker.jobs.priority`, high prefetch) | `claimJob` + generation-suffixed card number (`-R2`, `-R3`, …) |
| `AdmitCardGenerated.v1`, `AdmitCardGenerationFailed.v1` | `examination-service` | Observability / downstream listeners | `eventId` |
| `candidate.photo.updated.v1` | `application-service` (`POST /applications/:id/photo-update`) | `examination-service` (`examination-service.photo-updates`) | `ProcessedEvent(eventId)` + priority `REPLACEMENT` batch |
| `AnswerSheetBatchUploaded.v1`, `AnswerSheetIngested.v1`, `AnswerSheetManualReviewRequired.v1` | `evaluation-service` | Scanning audit / listeners | `eventId` |
| `AnswerKeyPublished.v1`, `AnswerKeyRevised.v1` | `evaluation-service` | Evaluation audit / listeners | `eventId` |
| `ScoringRequested.v1`, `RescoringRequested.v1` | `evaluation-service` | `scoring-worker` (`scoring-worker.jobs`) | `claimScoringJob` + `(answerSheetId, answerKeyVersion)` unique evaluation |
| `ScoringCompleted.v1`, `ResultNormalised.v1`, `ResultPublished.v1` | `evaluation-service` | Downstream notification / merit consumers | Immutable `ExamResultVersion` & `CandidateResultSnapshot` |
