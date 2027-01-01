#!/usr/bin/env bash
# Starts a throwaway S3 server (Silo) in Docker with one empty bucket, and prints the settings
# the tests read. It listens on this machine only. To stop it: docker rm -f object-uploads-test
set -euo pipefail

image=docker.io/pgsty/silo:RELEASE.2026-10-26T00-00-00Z@sha256:7bb2aff6b89efe1cb1303c10fc21d579447434ed06649ac9ec05a5e2dbf30ad7
name=object-uploads-test

docker run --detach --rm --name "$name" --publish 127.0.0.1::9000 \
  --env MINIO_ROOT_USER=localtest --env MINIO_ROOT_PASSWORD=localtest-only \
  "$image" server /data >/dev/null
port=$(docker port "$name" 9000/tcp | head -n 1 | sed 's/.*://')

for _ in $(seq 1 60); do
  if curl --silent --fail --output /dev/null "http://127.0.0.1:$port/minio/health/ready"; then
    curl --silent --show-error --fail --request PUT --aws-sigv4 "aws:amz:us-east-1:s3" \
      --user localtest:localtest-only "http://127.0.0.1:$port/test"
    echo "OBJECT_UPLOADS_TEST_BUCKET=test"
    echo "OBJECT_UPLOADS_TEST_ENDPOINT=http://127.0.0.1:$port"
    echo "AWS_ACCESS_KEY_ID=localtest"
    echo "AWS_SECRET_ACCESS_KEY=localtest-only"
    echo "AWS_REGION=us-east-1"
    echo "AWS_DEFAULT_REGION=us-east-1"
    exit 0
  fi
  sleep 0.5
done
echo "The test server did not start." >&2
docker logs "$name" >&2
exit 1
