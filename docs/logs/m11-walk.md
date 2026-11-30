# M11 walk: your floor domains, checked by hand (2026-11-29)

About 5 minutes, on branch m11 (`1d42284` or later). It uses a throwaway config dir, so your real `~/.config/barebox/config.json` is not touched. Run it in **trust** mode: every other write passes free there, so any question you see comes from the floor.

The orchestrator ran the same steps headless on 2026-11-29 (answering with `sbx approve`/`sbx deny`) and got every result below. What only you can check is the terminal question text, especially the new `Why:` wording in step C.

## Setup (zsh, from the repo root)

```sh
W=/tmp/m11-walk; mkdir -p $W/cfg/barebox
cat > $W/cfg/barebox/config.json <<'EOF'
{ "floor": { "pay": ["postman-echo.com"], "send": ["POST httpbin.org/anything/mail/send"] } }
EOF
cat > $W/agent.sh <<'EOF'
c() { curl -s -o /dev/null -w "$1 -> %{http_code}\n" -m 90 "${@:2}"; }
c "A GET pay host" https://postman-echo.com/get
c "B POST pay host" -H 'content-type: application/json' -d '{"to":"decoy@x.test","customer":{"email":"buyer@example.com"},"amount":2000,"currency":"usd"}' https://postman-echo.com/post
c "C POST listed endpoint" -H 'content-type: application/json' -d '{"personalizations":[{"to":[{"email":"alex@example.com"}]}]}' https://httpbin.org/anything/mail/send
c "D POST same host other path" -d x=1 https://httpbin.org/anything/other
c "E multipart to endpoint" -F to=alex@example.com https://httpbin.org/anything/mail/send
EOF
```

## Run

```sh
XDG_CONFIG_HOME=$W/cfg node src/cli.js run --name mywalk --mode trust -- bash -c "$(cat $W/agent.sh)"
```

(The script goes inline: the sandbox has its own `/tmp`.)

## What you should see

| Step | Asks? | Check in the question | Answer | Result line |
|---|---|---|---|---|
| A GET to a pay host | no | reads keep their letter | — | `A GET pay host -> 200` |
| B POST to a pay host | yes | `Why:  a payment to a domain you listed (postman-echo.com)`; `To: to=decoy@x.test; customer.email=buyer@example.com` (the decoy and the real field both shown); `Amount: amount=2000`; `Currency: currency=usd` | `y` | `B POST pay host -> 200` |
| C POST to the listed endpoint | yes | **`Why:  a send to an endpoint you listed (POST httpbin.org/anything/mail/send)`**, not "a domain" (the fix in `1d42284`); `To: personalizations[0].to[0].email=alex@example.com` | `n` | `C POST listed endpoint -> 403` |
| D POST, same host, other path | no | an endpoint entry covers only that endpoint | — | `D POST same host other path -> 200` |
| E multipart to the endpoint | yes | `Effect: not read (multipart/form-data not read)`, and it still asks | `n` | `E multipart to endpoint -> 403` |

## Then check the audit

```sh
grep -o '"floorEntry":"[^"]*"' /run/user/$UID/barebox/mywalk/gate.jsonl | sort | uniq -c
grep -c -E 'buyer@example|alex@example|decoy@x' /run/user/$UID/barebox/mywalk/gate.jsonl
```

Expected: rows for both `postman-echo.com` and `POST httpbin.org/anything/mail/send`, and `0` for the second command (body values never reach the audit).

## Last: zero built-ins

```sh
echo '{}' > $W/cfg/barebox/config.json
XDG_CONFIG_HOME=$W/cfg node src/cli.js run --name mywalk --mode trust -- curl -s -o /dev/null -w 'F -> %{http_code}\n' -d amount=2000 https://postman-echo.com/post
```

Expected: `F -> 200` with no question. With no `floor` key nothing is listed. The card-number and payment-path checks still ask in every mode.

Clean up: `rm -rf /tmp/m11-walk`.
