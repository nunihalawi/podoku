#!/usr/bin/env bash
# sets up the podoku host on first boot (the end of the server's user data, see program.ts). by then the user data
# has written /etc/podoku/agent.env, client.pem and client.key.
set -euo pipefail

source /etc/podoku/agent.env
ARCH=$(dpkg --print-architecture) # amd64 or arm64; kwokctl and cloudflared publish both

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl ca-certificates rsync openssl

# node
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
corepack enable

# kwokctl (downloads etcd and the kube binaries on first cluster create)
curl -fsSL -o /usr/local/bin/kwokctl "https://github.com/kubernetes-sigs/kwok/releases/latest/download/kwokctl-linux-${ARCH}"
chmod +x /usr/local/bin/kwokctl

# cloudflared: the host's only path to the internet-facing side
curl -fsSL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb
dpkg -i /tmp/cloudflared.deb
cloudflared service install "$TUNNEL_TOKEN"

# agent: the code arrives with infra/host/deploy.sh, which also (re)starts this unit
cat > /etc/systemd/system/podoku-agent.service <<'EOF'
[Unit]
Description=podoku host agent
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/podoku/agent.env
WorkingDirectory=/opt/podoku/agent
ExecStart=/usr/bin/node src/main.ts
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable podoku-agent
