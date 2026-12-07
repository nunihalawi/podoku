#!/usr/bin/env bash
# ships the agent to a host and restarts it. pulumi runs it (h1-deploy); by hand: infra/host/deploy.sh root@<h1 ip>
set -euo pipefail

target=${1:?usage: deploy.sh user@host}
cd "$(dirname "$0")/../.."

# runs unattended, so a new server's key is trusted on first sight (and only then)
SSH="ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5"

# a fresh server takes a moment to start sshd, then a few minutes in bootstrap.sh.
# cloud-init exits 2 when it finished with warnings, which is fine
for _ in $(seq 60); do $SSH "$target" true 2>/dev/null && break; sleep 5; done
$SSH "$target" 'cloud-init status --wait >/dev/null || [ $? -eq 2 ]'

rsync -az --delete -e "$SSH" --exclude node_modules --exclude .git --exclude .wrangler --exclude dist \
    --exclude '.env*' --exclude .dev.vars --exclude .DS_Store . "$target:/opt/podoku/"
$SSH "$target" 'cd /opt/podoku && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --prod --filter @podoku/agent... && systemctl restart podoku-agent'
