import * as pulumi from '@pulumi/pulumi'
import { AGENT_PORT, DOMAIN } from './shared.ts'

// the env file the agent and cloudflared read on the host (/etc/podoku/agent.env).
// the server's user data writes it, with the lobby client cert/key next to it (see program.ts).
export function agentEnv({
    hostId,
    tunnelToken,
    warm,
    maxGames,
}: {
    hostId: string
    tunnelToken: pulumi.Input<string>
    warm: number
    maxGames: number
}) {
    return pulumi.secret(pulumi.interpolate`HOST_ID=${hostId}
WARM=${warm}
MAX_GAMES=${maxGames}
HOST_URL=https://${hostId}.${DOMAIN}
LOBBY_URL=wss://lobby.${DOMAIN}
LOBBY_CERT=/etc/podoku/client.pem
LOBBY_KEY=/etc/podoku/client.key
TUNNEL_TOKEN=${tunnelToken}
AGENT_PORT=${AGENT_PORT}
WEB_ORIGIN=https://${DOMAIN}
`)
}
