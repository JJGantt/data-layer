# The daily encrypted copy of every Supabase Storage bucket (data-layer README § The uploaded files' backups).
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash curl python3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
CMD ["ops/ops-job", "storage-cloud-backup", "3600", "--", "storage-backup/run-cloud.sh"]
