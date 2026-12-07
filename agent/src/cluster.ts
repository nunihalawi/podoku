// one game cluster: a kwok control plane with the board installed (81 cell nodes, the Sudoku CRD, the one-game
// policy and the move webhook). no pods yet; the operator creates those once a Sudoku shows up.
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ApiextensionsV1Api, CoreV1Api, KubeConfig, KubernetesObjectApi, loadAllYaml } from '@kubernetes/client-node'

const run = promisify(execFile)
const PREFIX = 'pk-'
const manifest = (file: string) => readFile(new URL(`../manifests/${file}`, import.meta.url), 'utf8')

export type Cluster = { name: string; kc: KubeConfig }

export async function bootCluster(webhook: { url: (name: string) => string; caBundle: string }): Promise<Cluster> {
    const name = `${PREFIX}${crypto.randomUUID().slice(0, 8)}`
    const dir = `${tmpdir()}/podoku/${name}`
    await mkdir(dir, { recursive: true })
    const config = new URL('../manifests/kwokctl.yaml', import.meta.url).pathname
    try {
        // --kubeconfig keeps kwokctl from adding a context per game to ~/.kube/config
        await run('kwokctl', ['create', 'cluster', '--name', name, '-c', config, '--kubeconfig', `${dir}/kubeconfig`])
        const kc = new KubeConfig()
        kc.loadFromFile(`${dir}/kubeconfig`)

        const objects = KubernetesObjectApi.makeApiClient(kc)
        const hook = (await manifest('webhook-config.yaml'))
            .replaceAll('WEBHOOK_URL', webhook.url(name))
            .replaceAll('WEBHOOK_CA_BUNDLE', webhook.caBundle)
        for (const text of [
            await manifest('nodes.yaml'),
            await manifest('sudoku-crd.yaml'),
            await manifest('one-game-policy.yaml'),
            hook,
        ]) {
            for (const obj of loadAllYaml(text)) await objects.create(obj)
        }

        await ready(kc)
        return { name, kc }
    } catch (err) {
        await deleteCluster(name)
        throw err
    }
}

export async function deleteCluster(name: string) {
    await run('kwokctl', ['delete', 'cluster', '--name', name]).catch((err) => console.error(`delete ${name}:`, err))
    await rm(`${tmpdir()}/podoku/${name}`, { recursive: true, force: true })
}

// a restarted agent can't resume games, so anything a previous run left behind goes
export async function sweepClusters() {
    const { stdout } = await run('kwokctl', ['get', 'clusters'])
    const stale = stdout.split('\n').filter((name) => name.startsWith(PREFIX))
    await Promise.all(stale.map(deleteCluster))
}

// pods can't be created before controller-manager makes the default service account, and a Sudoku can't be
// created before its CRD is served
async function ready(kc: KubeConfig) {
    const core = kc.makeApiClient(CoreV1Api)
    const ext = kc.makeApiClient(ApiextensionsV1Api)
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
        const [account, crd] = await Promise.all([
            core.readNamespacedServiceAccount({ name: 'default', namespace: 'default' }).catch(() => undefined),
            ext.readCustomResourceDefinition({ name: 'sudokus.podoku.dev' }).catch(() => undefined),
        ])
        const established = crd?.status?.conditions?.some((c) => c.type === 'Established' && c.status === 'True')
        if (account && established) return
        await sleep(100)
    }
    throw new Error('cluster never became ready')
}
