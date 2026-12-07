import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import * as cloudflare from '@pulumi/cloudflare'
import * as command from '@pulumi/command'
import * as hcloud from '@pulumi/hcloud'
import * as pulumi from '@pulumi/pulumi'
import * as tls from '@pulumi/tls'
import { z } from 'zod'
import { agentEnv } from './hosts.ts'
import { AGENT_PORT, DOMAIN } from './shared.ts'
import { wranglerBundle } from './wrangler.ts'

// credentials live in infra/.env locally (see .env.example) and in repo secrets on github actions
const dotenv = new URL('./.env', import.meta.url).pathname
if (existsSync(dotenv)) process.loadEnvFile(dotenv)
const env = z
    .object({
        CLOUDFLARE_API_TOKEN: z.string().min(1),
        CLOUDFLARE_ACCOUNT_ID: z.string().min(1),
        HCLOUD_TOKEN: z.string().min(1),
    })
    .parse(process.env)

const accountId = env.CLOUDFLARE_ACCOUNT_ID

// default providers are disabled in Pulumi.yaml, so every resource names one of these
const cf = { provider: new cloudflare.Provider('cloudflare', { apiToken: pulumi.secret(env.CLOUDFLARE_API_TOKEN) }) }
const keys = { provider: new tls.Provider('tls') }
const hetzner = { provider: new hcloud.Provider('hcloud', { token: pulumi.secret(env.HCLOUD_TOKEN) }) }
const local = { provider: new command.Provider('command') }

const repo = new URL('../', import.meta.url).pathname

// a deploy reruns only when a hash of its source changes
function sourceHash(paths: string[]) {
    const hash = createHash('sha256')
    for (const path of paths) {
        const full = `${repo}${path}`
        const files = statSync(full).isDirectory()
            ? readdirSync(full, { recursive: true, encoding: 'utf8' })
                  .filter((f) => !/(^|\/)(node_modules|dist|\.wrangler|\.DS_Store)(\/|$)/.test(f))
                  .map((f) => `${full}/${f}`)
                  .filter((f) => statSync(f).isFile())
                  .sort()
            : [full]
        for (const file of files) hash.update(file.slice(repo.length)).update(readFileSync(file))
    }
    return hash.digest('hex')
}

const zoneId = cloudflare.getZoneOutput({ filter: { name: DOMAIN } }, cf).id

const turnstile = new cloudflare.TurnstileWidget(
    'play',
    { accountId, name: 'podoku play', domains: [DOMAIN], mode: 'invisible' },
    cf,
)

// lobby: worker + Lobby durable object, reachable at lobby.podoku.dev (agents) and podoku.dev/api/* (browsers)
const lobby = new cloudflare.WorkersScript(
    'lobby',
    {
        accountId,
        scriptName: 'podoku-lobby',
        mainModule: 'worker.js',
        ...wranglerBundle('lobby'),
        bindings: [
            { type: 'durable_object_namespace', name: 'LOBBY', className: 'Lobby' },
            { type: 'secret_text', name: 'TURNSTILE_SECRET', text: turnstile.secret },
        ],
        // v1 created the Lobby class and is already applied: every upload must name it as the old tag. the next
        // migration is { oldTag: 'v1', newTag: 'v2', ...steps }. a fresh account needs { newTag: 'v1', newSqliteClasses: ['Lobby'] } once
        migrations: { oldTag: 'v1', newTag: 'v1' },
        observability: { enabled: true },
    },
    cf,
)

new cloudflare.WorkersCustomDomain(
    'lobby',
    { accountId, zoneId, hostname: `lobby.${DOMAIN}`, service: lobby.scriptName },
    cf,
)

// hosts connect to lobby.podoku.dev with a client certificate signed by cloudflare's managed CA.
// cloudflare verifies it at the edge; the worker checks its CN against ?id=.
new cloudflare.CertificateAuthoritiesHostnameAssociations('lobby-mtls', { zoneId, hostnames: [`lobby.${DOMAIN}`] }, cf)

new cloudflare.WorkersRoute('api', { zoneId, pattern: `${DOMAIN}/api/*`, script: lobby.scriptName }, cf)

// site: cloudflare pages on the apex. web-deploy builds web/ and uploads it with `wrangler pages deploy`
const site = new cloudflare.PagesProject('web', { accountId, name: 'podoku', productionBranch: 'main' }, cf)

new cloudflare.PagesDomain('web', { accountId, projectName: site.name, name: DOMAIN }, cf)

new command.local.Command(
    'web-deploy',
    {
        create: 'pnpm run deploy',
        // relative to infra/, so laptop and github actions runs don't diff on the checkout path
        dir: '../web',
        environment: {
            VITE_TURNSTILE_SITEKEY: turnstile.sitekey,
            CLOUDFLARE_API_TOKEN: pulumi.secret(env.CLOUDFLARE_API_TOKEN),
            CLOUDFLARE_ACCOUNT_ID: accountId,
        },
        triggers: [sourceHash(['web', 'protocol', 'pnpm-lock.yaml']), turnstile.sitekey],
    },
    { ...local, dependsOn: [site] },
)

new cloudflare.DnsRecord(
    'apex',
    { zoneId, name: DOMAIN, type: 'CNAME', content: site.subdomain, proxied: true, ttl: 1 },
    cf,
)

// h1: a hetzner cloud server. it reaches cloudflare through its tunnel, so it accepts no inbound web traffic.
// on first boot it writes its config and runs host/bootstrap.sh; then h1-deploy ships the agent with host/deploy.sh.
const tunnel = new cloudflare.ZeroTrustTunnelCloudflared(
    'h1',
    { accountId, name: 'podoku-h1', configSrc: 'cloudflare' },
    cf,
)

new cloudflare.ZeroTrustTunnelCloudflaredConfig(
    'h1',
    {
        accountId,
        tunnelId: tunnel.id,
        config: {
            ingresses: [
                { hostname: `h1.${DOMAIN}`, service: `http://localhost:${AGENT_PORT}` },
                { service: 'http_status:404' },
            ],
        },
    },
    cf,
)

new cloudflare.DnsRecord(
    'h1',
    {
        zoneId,
        name: `h1.${DOMAIN}`,
        type: 'CNAME',
        content: pulumi.interpolate`${tunnel.id}.cfargotunnel.com`,
        proxied: true,
        ttl: 1,
    },
    cf,
)

const tunnelToken = cloudflare.getZeroTrustTunnelCloudflaredTokenOutput({ accountId, tunnelId: tunnel.id }, cf).token

// h1's identity towards the lobby. the CN is the host id. revoke it in the dashboard to cut h1 off.
const h1Key = new tls.PrivateKey('h1-mtls', { algorithm: 'ECDSA', ecdsaCurve: 'P256' }, keys)

const h1Csr = new tls.CertRequest(
    'h1-mtls',
    { privateKeyPem: h1Key.privateKeyPem, subject: { commonName: 'h1' } },
    keys,
)

const h1Cert = new cloudflare.ClientCertificate('h1', { zoneId, csr: h1Csr.certRequestPem, validityDays: 3650 }, cf)

const sshPublicKey = (name: string) => readFileSync(new URL(`./host/ssh/${name}.pub`, import.meta.url), 'utf8').trim()

// nuni's laptop, and github actions for h1-deploy (private half in the DEPLOY_SSH_KEY repo secret)
const sshKeys = [
    new hcloud.SshKey('h1', { name: 'podoku-h1', publicKey: sshPublicKey('nuni') }, hetzner),
    new hcloud.SshKey(
        'github-actions',
        { name: 'podoku-github-actions', publicKey: sshPublicKey('github-actions') },
        hetzner,
    ),
]

const firewall = new hcloud.Firewall(
    'h1',
    { name: 'podoku-h1', rules: [{ direction: 'in', protocol: 'tcp', port: '22', sourceIps: ['0.0.0.0/0', '::/0'] }] },
    hetzner,
)

const bootstrap = readFileSync(new URL('./host/bootstrap.sh', import.meta.url), 'utf8')
const h1AgentEnv = agentEnv({ hostId: 'h1', tunnelToken, warm: 2, maxGames: 6 })

// changing any of this replaces the server; that's fine, a host holds nothing that outlives its games
const userData = pulumi.secret(pulumi.interpolate`#!/usr/bin/env bash
set -euo pipefail
mkdir -p /etc/podoku
umask 077
cat > /etc/podoku/agent.env <<'PODOKU'
${h1AgentEnv}
PODOKU
cat > /etc/podoku/client.pem <<'PODOKU'
${h1Cert.certificate}
PODOKU
cat > /etc/podoku/client.key <<'PODOKU'
${h1Key.privateKeyPem}
PODOKU
umask 022
${bootstrap}`)

const h1 = new hcloud.Server(
    'h1',
    {
        name: 'podoku-h1',
        serverType: 'cpx32',
        image: 'ubuntu-24.04',
        location: 'fsn1',
        sshKeys: sshKeys.map((key) => key.id),
        firewallIds: [firewall.id.apply(Number)],
        userData,
    },
    // the name is unique per project, so the old server must go before its replacement exists
    { ...hetzner, deleteBeforeReplace: true },
)

new command.local.Command(
    'h1-deploy',
    {
        create: pulumi.interpolate`infra/host/deploy.sh root@${h1.ipv4Address}`,
        dir: '..',
        triggers: [sourceHash(['agent', 'protocol', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']), h1.id],
    },
    local,
)

export const turnstileSitekey = turnstile.sitekey
export const h1Ip = pulumi.secret(h1.ipv4Address)
