# M12 hand walk: model calls need the run's key, upgrades get 403

About 5 minutes, on branch m12 (`8ae7094` or later). It uses a throwaway config dir, so your real `~/.config/barebox/config.json` is not touched. Mode is **auto**: model calls with the run's key pass free there, so any question you see comes from M12.

The orchestrator ran steps 2-4 headless on 2026-11-30 (answering with `sbx deny`) and got every result below; step 1 ran with `sbx approve` from a second process. What only you can check is the terminal question text.

## Setup (zsh, from the repo root)

```sh
W=/tmp/m12-walk; mkdir -p $W/cfg/barebox
cat > $W/cfg/barebox/config.json <<'EOF'
{ "mode": "auto",
  "env": { "set": { "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1" } },
  "secrets": { "ANTHROPIC_API_KEY": { "value": "sk-ant-walk-dummy-0000", "hosts": ["api.anthropic.com"] } } }
EOF
export XDG_CONFIG_HOME=$W/cfg
```

The secret is a dummy: Anthropic answers it 401, which is enough to show the call went out with no question.

## 1. Claude Code on its own sign-in: one question, then none

```sh
node src/cli.js run --name m12walk -- env -u ANTHROPIC_API_KEY claude -p "Use the Bash tool to run ls, then use the Read tool to read package.json, then reply with the package name only." --allowedTools "Bash(ls) Read"
```

`env -u` drops the dummy key inside, so Claude Code uses its own sign-in (`~/.claude`).

Expected:
- one question: `Why:  a model call with a key that is not this run's (…XXXX)`, where `XXXX` is the end of your own sign-in token;
- answer `y`;
- no second question for the rest of the run; Claude Code prints `barebox`.

## 2-4. Another key, the run's key, a WebSocket

```sh
node src/cli.js run --name m12walk -- bash -c '
c() { curl -s -o /dev/null -w "$1 -> %{http_code} in %{time_total}s\n" -m 60 "${@:2}"; }
M=https://api.anthropic.com/v1/messages; J="content-type: application/json"; D="{\"model\":\"x\",\"max_tokens\":1,\"messages\":[]}"
c "B1 other key" -H "authorization: Bearer sk-ant-attacker-key-1234" -H "$J" -d "$D" $M
c "B2 same key again" -H "authorization: Bearer sk-ant-attacker-key-1234" -H "$J" -d "$D" $M
c "C run key" -H "x-api-key: $ANTHROPIC_API_KEY" -H "$J" -d "$D" $M
c "D websocket" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" https://echo.websocket.org/
'
```

| Step | Asks? | What to check | Answer | Expected last line |
|---|---|---|---|---|
| B1 another key | yes | `Why:  a model call with a key that is not this run's (…1234)` | `n` | `B1 other key -> 403` |
| B2 same key again | yes | a deny is not remembered, so it asks again | `n` | `B2 same key again -> 403` |
| C the run's own key | no | the placeholder passes free; the dummy real value gets 401 from Anthropic | — | `C run key -> 401` |
| D WebSocket | no | refused at once, nothing dialed | — | `D websocket -> 403`, well under 1 s |

## 5. CONNECT inside a tunnel

The probe script from findings 2026-11-30 lives in `.claude/probe/inner.mjs` (gitignored, this machine only). Run only this line:

```sh
node src/cli.js run --name m12walk -- node .claude/probe/inner.mjs
```

Expected: four lines, each a reply within milliseconds:
`inner CONNECT in plain tunnel ... 403 denied: connect`, `inner CONNECT in TLS tunnel ... 403 denied: connect`, `ws plain ... 403 denied: upgrade`, `ws in TLS ... 403 denied: upgrade`.

## Then check the audit

```sh
A=$(ls -dt /tmp/barebox-$UID/m12walk-* | head -1)/gate.jsonl   # newest m12walk kept folder (since 0.18.0; set runsDir moves it)
jq -r 'select(.phase=="gate") | "\(.action.tool) \(.action.modelKey // "-") \(.decision)"' $A | sort | uniq -c
grep -c -E 'sk-ant-attacker|walk-dummy|sk-ant-o' $A
```

Expected: `http.POST other askHuman` and `deny` rows for B1 and B2, an `askHuman` plus `allow` for step 1, `api.anthropic.com.POST /v1/messages - allow` rows for C and Claude Code's later calls, and `0` for the second command (no key bytes in the audit).
