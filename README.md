# podoku

kubernetes solves a sudoku. live at [podoku.dev](https://podoku.dev).

every game gets its own kubernetes cluster. the 81 cells are nodes, each digit is a pod, and the stock scheduler fills the board. sudoku's rules are just scheduling constraints: a pod for digit 7 in row 3 is pinned to row 3 with a node selector, and pod anti-affinity keeps two 7s out of the same column or box.

![architecture](docs/architecture.svg)

## how it works

- **watch mode:** an operator releases one pod at a time through a scheduling gate, starting with the pod that has the fewest legal cells, and the scheduler picks the cell. when it hits a dead end it evicts the last placement, labels that node `podoku.dev/no-<digit>` so the scheduler won't pick it again, and retries. it's a backtracking search where kubernetes makes every move.
- **play mode:** the scheduler stays out of it and you bind pods to nodes yourself. a validating admission webhook on `pods/binding` rejects moves that break the rules, with a 403 straight from the api server.
- **watching:** the agent streams the cluster's watch events to your browser over sse, and the site replays them: which component acted, which node it touched, and why.

## pieces

- `agent/`: one node process per host. it keeps a pool of warm [kwok](https://kwok.sigs.k8s.io) clusters (real control plane, fake nodes), and runs the operator, the admission webhook and the event stream for every game on that host.
- `lobby/`: a cloudflare worker plus a durable object. it checks turnstile, hands out warm clusters and lists live games. hosts connect to it over an mtls websocket.
- `web/`: the site, vite and react on cloudflare pages.
- `protocol/`: types and sudoku logic shared by everything (generator, solver check, api schemas).
- `infra/`: pulumi for all of it: dns, the worker, pages, turnstile, the cloudflare tunnel, and the hetzner server.

## local dev

needs node 22+, pnpm and `kwokctl` on your path (it runs kwok's binary runtime, no docker).

```sh
pnpm install
printf 'DEV_SKIP_MTLS=true\nDEV_SKIP_TURNSTILE=true\nTURNSTILE_SECRET=unused\n' > lobby/.dev.vars
pnpm dev
```

that starts the lobby on :8787, the agent on :8080 and the site on [localhost:5173](http://localhost:5173).

`pnpm typecheck` and `pnpm lint` check everything.

## deploy

pulumi owns the whole thing, code included. `pulumi up` builds and deploys the site and rsyncs the agent to the server whenever their source changes.

every push to `main` runs `pulumi up` on github actions (`.github/workflows/deploy.yml`). it reads the variables from `infra/.env.example` as repo secrets, plus `DEPLOY_SSH_KEY`, the private half of `infra/host/ssh/github-actions.pub`.

to run it yourself:

```sh
cd infra
cp .env.example .env   # fill it in
pnpm pulumi up
```

the state lives in an r2 bucket (`backend.url` in `infra/Pulumi.yaml`), so `pnpm pulumi` loads `.env` before running pulumi. the server is a hetzner cpx32 that bootstraps itself from `infra/host/bootstrap.sh` on first boot, and trusts the public keys in `infra/host/ssh/`. ssh in with `ssh root@$(pnpm -s pulumi stack output h1Ip)`.
