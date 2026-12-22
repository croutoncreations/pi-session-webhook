# pi-session-webhook

**Let your other tools message a running [Pi](https://pi.dev) coding agent session: CI, deploys, bots, scripts or other agents.**

Something happens that your agent should know about: CI fails, a deploy finishes, another bot completes its work. This Pi extension gives every open session a local webhook. One HTTP request puts the news into the session as a user message, and the agent acts on it.

The agent might be in the middle of a task, or it might have finished and be sitting idle. Either way, the message goes to the session that did the work, so the agent can follow up with the context it already has instead of starting from scratch.

![A message sent from another terminal arrives in a Pi session, and the agent fixes the failing test](https://raw.githubusercontent.com/croutoncreations/pi-session-webhook/main/assets/demo.gif)

## Quick start

**1. Install the extension**

```bash
pi install npm:pi-session-webhook
```

**2. Open Pi and run `/webhook`**

It copies a ready-to-run `curl` command for that session to your clipboard.

**3. Try it from another terminal**

```bash
curl -X POST http://127.0.0.1:7788/sessions/<session-id>/messages \
  -H "Authorization: Bearer $(cat ~/.pi/agent/session-webhook/token)" \
  -d '{"message":"CI failed on main. Please take a look."}'
```

The message appears in your Pi session and the agent starts working on it.

**4. Connect your own tools**

`curl` is just the quickest way to see it work. Send the same request from whatever should reach your agent. [See examples](#connect-your-tools).

Requires macOS or Linux and Node 22.19 or later. Tested with Pi 1.11. Sessions that were already open need `/reload` after you install.

## Connect your tools

Anything that can send an HTTP request can message your agent:

- **CI/CD:** a build or deploy fails, and the agent gets the log and starts on a fix.
- **Other agents:** a review or research bot finishes and hands over its results.
- **Chat bots:** a message in Slack or Discord becomes a task for the agent.
- **Long-running jobs:** a test suite, migration or training run ends and wakes the agent.
- **Monitoring, file watchers and cron jobs:** something changes, or it's time for a check.

### Give the session a fixed ID

Session IDs are random by default. For a tool that calls the same session every time, choose the ID when you start Pi:

```bash
pi --session-id my-app
```

Run the same command in the same folder to return to that session later.

### From a bot or service

This Node.js example works in any bot or service on the same computer:

```js
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';

const token = await readFile(`${homedir()}/.pi/agent/session-webhook/token`, 'utf8');

const response = await fetch('http://127.0.0.1:7788/sessions/my-app/messages', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token.trim()}` },
  body: JSON.stringify({
    message: 'The review bot finished. Please address its comments in review.md.',
    source: 'review-bot',
  }),
});
if (!response.ok) throw new Error(await response.text());
```

### From a job the agent started

The agent can start a slow job, carry on, and hear back when it ends. Commands that Pi runs have the session ID in `$PI_SESSION_ID`:

```bash
(npm run test:slow > slow.log 2>&1
 curl -X POST "http://127.0.0.1:7788/sessions/$PI_SESSION_ID/messages" \
   -H "Authorization: Bearer $(cat ~/.pi/agent/session-webhook/token)" \
   -d '{"message":"The slow tests finished. Results are in slow.log.","source":"tests"}') &
```

### From another computer or a cloud service

Use a tunnel. See [Receive webhooks from the internet](#receive-webhooks-from-the-internet).

## API

`POST /sessions/<session-id>/messages` with a JSON body:

| Field | Required | Meaning |
|---|---|---|
| `message` | Yes | Text to send as the user message. |
| `source` | No | Label for where it came from. `"ci"` puts `[webhook: ci]` at the start of the message. |
| `deliverAs` | No | What to do if the agent is busy. `"steer"` (default) adds the message after the current tool calls. `"followUp"` waits until the agent finishes. |

If the session is idle, the message starts a turn right away.

| Status | Meaning |
|---|---|
| `202` | The message was handed to Pi. |
| `400`, `413` | The body is invalid, or larger than 1 MB. |
| `401` | The token is missing or wrong. |
| `404` | That session is not open in Pi. |
| `503` | Pi can't take messages right now, for example while it compacts the session. Nothing was sent, so you can retry. |
| `502`, `504` | The session stopped responding. The message may have arrived, so check before you retry. |

Pi doesn't confirm that a turn has started. After a `202`, a message can still be lost if, for example, the session's login has expired. Pi shows that error in the session.

## How it works

```
Your tool ──► 127.0.0.1:7788 ──► checks the token ──► Unix socket for that session ──► Pi
```

Each open session listens on its own private Unix socket. The first Pi process to start also opens port 7788 and passes each request to the right session. If that process exits, another one takes over within a few seconds. There is no separate server to run, and the extension has no runtime dependencies.

## Receive webhooks from the internet

The extension only listens on your own machine. To reach it from GitHub Actions or another server, put a tunnel in front of it.

**[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)**

```bash
cloudflared tunnel --url http://127.0.0.1:7788
```

**[ngrok](https://ngrok.com/docs)**

```bash
ngrok http 7788
```

**[Tailscale](https://tailscale.com/kb/1312/serve)**, to share it only with your own devices:

```bash
tailscale serve 7788
```

Then replace `http://127.0.0.1:7788` with the address the tunnel gives you. In GitHub Actions, for example:

```yaml
- if: failure()
  run: |
    curl -X POST "$PI_URL/sessions/$PI_SESSION/messages" \
      -H "Authorization: Bearer $PI_TOKEN" \
      -d '{"message":"CI failed on ${{ github.sha }}","source":"github"}'
  env:
    PI_URL: ${{ secrets.PI_URL }}
    PI_SESSION: ${{ secrets.PI_SESSION }}
    PI_TOKEN: ${{ secrets.PI_TOKEN }}
```

Built-in webhooks from services such as GitHub or Stripe send their own JSON format and usually can't add the token header. Put a small script or serverless function in between to turn them into the request above.

## Security

**Anyone who has the token can tell your agent what to do, and your agent can run commands on your computer.** Treat the token like an SSH key.

- Before you open a tunnel, consider adding a second check, such as [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/). Close the tunnel when you don't need it.
- Be careful about what you forward. Text from strangers, such as issue comments, can contain instructions that trick the agent.
- `source` is only a label. It doesn't prove who sent a message.
- The token is created on first use in `~/.pi/agent/session-webhook/token`, readable only by you. To replace it, delete the file and run `/reload` in every open session.

Slash commands sent through the webhook reach the agent as plain text and are not run by Pi.

## Settings and troubleshooting

- **Change the port:** set `PI_WEBHOOK_PORT` before you start Pi. Use the same port for all your sessions.
- **Separate Pi setups:** if you use more than one agent directory, or share a computer, give each its own port.
- **`404` for a session:** it must be open in Pi's terminal UI or RPC mode. Closed sessions and one-off `pi -p` runs can't receive messages.
- **Requests hang:** a Pi process that you suspended with Ctrl+Z may own the port. Resume it with `fg`.
- **Same session open twice:** the first process to open it receives the messages.

## Development

```bash
npm install
npm test
npm run typecheck
pi -e ./extensions/session-webhook.ts
```

To release, run `npm version <patch|minor|major> --no-git-tag-version`, add a matching entry to `CHANGELOG.md`, and merge to `main`. GitHub Actions then publishes the new version to npm and creates the tag and GitHub release. Merges that don't change the version publish nothing.

## License

[MIT](LICENSE)
