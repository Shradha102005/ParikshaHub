# MinIO Object Storage Configuration

In Phase 1, MinIO runs via `cgr.dev/chainguard/minio:latest` with persistent volume storage (`minio_data`) mounted at `/data`.

- S3 API port: `9000`
- Console port: `9001`
- Health endpoint: `GET /minio/health/live`

Target domain buckets for subsequent phases:
- `admit-cards`: Generated candidate admit card PDFs (`admit-card-worker`)
- `answer-sheets`: Uploaded OMR/answer sheets (`scoring-worker`)
