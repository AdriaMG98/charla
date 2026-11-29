# charla — answer your agent's questions out loud

[Castellano](README.md) · **English**

## The problem

Your coding agent (Claude Code, Codex, any other) gets to a point where it needs you: six questions about
a feature, a client, a plan. You get a wall of text and type six answers. It's slow, and you end up
writing three words where you'd have said three sentences.

Voice assistants fix the typing but break the other half: what comes back is the assistant's summary of
what you said, not what you said. The agent then works from a paraphrase.

## The solution

`charla` (Spanish for "a chat") turns the questions into a short phone-like call. The agent runs
`charla ask questions.json`, you open a page on your own machine and press **Call**, and a Gemini Live
voice asks you the questions one by one. When you hang up, `charla wait` gives the agent **your literal
words** for each question:

```text
Q1: Which city should the site target first?
A: Valencia, then Madrid.
Q2: What is the budget?
A: About two thousand euros.
Pending: none
```

- Only your own words are stored, taken from Gemini's transcription of your microphone. What the voice
  says is never saved, and it is told not to summarise or interpret.
- The voice asks one question at a time and asks again once if the answer is vague.
- Hung up early? The page shows the unanswered questions with a text box each, and
  `charla wait <id> --written` picks up what you type.
- A second round of questions goes to the same page (`charla more`).
- If the server isn't running, the command exits with code 2 so the agent carries on in text.

## How it works

```text
agent ── charla ask/wait ──▶  charla server (127.0.0.1:4545)  ◀── page + microphone (your browser)
                                       │
                                       └── WebSocket ──▶ Gemini Live (your API key)
```

- One Node program, no dependencies: `charla.mjs` (the command line) and `lib/` (the server, a small
  WebSocket server written by hand, and the Gemini Live adapter).
- `charla serve` listens on `127.0.0.1` only. The agent's requests carry a random token that the server
  creates the first time in `~/.config/charla/token` (mode 600). The page needs only the charla id
  (96 random bits) in its link, and the server refuses requests from other web origins and unknown
  `Host` headers (DNS rebinding).
- Your Gemini key stays in the server's environment (`GEMINI_API_KEY`); the browser never sees it.
- The browser sends 16 kHz audio to the server, which relays it to Gemini Live. Gemini calls two tools:
  `next_question` (before each question; it marks which question the next words answer) and `hang_up`.
- Each charla is a JSON file in `~/.local/share/charla/`. Audio is not recorded.

## Install

You need Node 22 or later (it uses the built-in WebSocket client), a browser with a microphone on the
same machine, and a Gemini API key from Google AI Studio for real calls.

```bash
git clone https://github.com/AdriaMG98/charla.git ~/charla
mkdir -p ~/.local/bin
ln -s ~/charla/charla.mjs ~/.local/bin/charla
charla --version      # 1.0.0
```

It has to be a symbolic link (not a copy): `charla.mjs` loads `lib/` from its own folder. If `charla`
isn't found, add `~/.local/bin` to your `PATH`.

## Usage

Start the server and leave it running (a terminal tab, `tmux`, or a user service):

```bash
export GEMINI_API_KEY=...        # your key
charla serve
# charla 1.0.0 listening on http://127.0.0.1:4545
```

Then, from any terminal (this is what the agent does):

```bash
echo '["What did you have for breakfast?", "Coffee or tea?"]' > q.json
charla ask q.json                # prints id and url, opens the browser
charla wait <id>                 # returns when you hang up
charla wait <id> --written       # also waits for answers typed on the page
charla more <id> more.json       # a new batch on the same page
```

| Exit code | Meaning |
|---|---|
| 0 | OK |
| 1 | Usage error or bad input |
| 2 | The server is not reachable (the agent should continue in text) |
| 3 | Token missing or rejected |

### Wire it into your agent

**Claude Code:** copy the skill and it shows up as `/charla`:

```bash
mkdir -p ~/.claude/skills/charla
cp ~/charla/skill/SKILL.md ~/.claude/skills/charla/
```

Run `charla wait` with `run_in_background` (the skill says so): a call lasts longer than the default
two-minute command timeout.

**Codex, OpenCode or any other agent:** paste the "Flow" section of
[`skill/SKILL.md`](skill/SKILL.md) into its instructions file (`AGENTS.md` or equivalent). If the agent
can't run commands in the background, it runs `charla wait <id>` with a long timeout (30 minutes).

## Demonstration

Real output of [`demo/demo.sh`](demo/demo.sh). It needs no microphone and no key, and costs nothing:
`test/fake-gemini.mjs` stands in for Gemini Live and `test/fake-browser.mjs` plays the page, "saying"
each answer as if it came from the microphone. The server and the command line are the real ones. The
id changes on every run.

```text
$ cat questions.json
["Which city should the site target first?", "What is the budget?", "Anything I should avoid?"]

$ charla ask questions.json --no-open
id: NR3MkYcErRVVFtqm
url: http://127.0.0.1:4599/?id=NR3MkYcErRVVFtqm

$ charla wait "$ID" &   # the agent waits in the background

# (the person opens the url and presses Call; here a script plays the page)
  [page] {"type":"ready","inHz":16000,"outHz":24000}
  [page] {"type":"question","index":1,"total":3,"text":"Which city should the site target first?"}
  [page] {"type":"question","index":2,"total":3,"text":"What is the budget?"}
  [page] {"type":"question","index":3,"total":3,"text":"Anything I should avoid?"}
  [page] {"type":"hungup","reason":"hung_up_by_gemini"}
  [page] call closed (1000 end); agent audio received: 2400 bytes

# what the agent gets back, word for word:
Q1: Which city should the site target first?
A: Valencia, then Madrid.
Q2: What is the budget?
A: About two thousand euros.
Q3: Anything I should avoid?
A: No stock photos, please.
Pending: none
```

## Environment variables

| Variable | Default | What for |
|---|---|---|
| `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | — | Server: your Gemini API key. Without it the page loads but calls fail with `no_api_key`. |
| `CHARLA_PORT` | `4545` | Server port, and the port the command line talks to. |
| `CHARLA_HOST` | `127.0.0.1` | Address the server listens on. Leave it on loopback: the browser only allows the microphone on `localhost`/`127.0.0.1` or HTTPS. |
| `CHARLA_URL` | `http://127.0.0.1:$CHARLA_PORT` | Command line: where the server is. |
| `CHARLA_TOKEN` / `CHARLA_TOKEN_FILE` | `~/.config/charla/token` | The shared token (the server creates the file if missing). |
| `CHARLA_DATA_DIR` | `~/.local/share/charla` | Where the charlas are stored (one JSON file each). |
| `CHARLA_MODEL` | `gemini-3.8-live` | Gemini Live model. As of 30 Nov 2026 it is the default Live model in the [official model list](https://ai.google.dev/gemini-api/docs/models); check it there and change it if Google renames or retires it. |
| `CHARLA_VOICE` | `Orus` | Gemini prebuilt voice. |
| `CHARLA_EXTRA_INSTRUCTIONS` | — | Extra text appended to the voice's instructions (tone, accent, your name…). |
| `CHARLA_PUBLIC_URL`, `CHARLA_ALLOWED_HOSTS` | — | Only if you put the server behind your own HTTPS proxy: the base URL for links and the extra `Host` values to accept. |

## Privacy and cost

The audio of the call goes to Google's Gemini API with your key, and Google bills it per token. Check
Google's current prices and terms; on the free tier Google may use the data to improve its products, so
don't use it for confidential matters. The transcripts stay in `~/.local/share/charla/` until you
delete them.

## Verify the install

Without a key and without spending anything:

```bash
charla --version
# 1.0.0
cd ~/charla && npm test
# ...
# # tests 10
# # pass 10
# # fail 0
bash ~/charla/demo/demo.sh | tail -1
# Pending: none
```

Then the real test, which uses your key (a call of a minute or two):

1. `GEMINI_API_KEY=... charla serve` in one terminal.
2. In another: `P=$(mktemp) && echo '["What did you have for breakfast?"]' > "$P" && charla ask "$P"`.
3. In the page, press **Call**, allow the microphone, answer, and let the voice say goodbye (or press
   **Hang up**).
4. `charla wait <id>` prints `A:` with your words and `Pending: none`.

## Troubleshooting

| Symptom | What's going on |
|---|---|
| Page: "The server has no GEMINI_API_KEY" | Start `charla serve` with the key in its environment. |
| Page: "No microphone permission" | Allow the microphone for `127.0.0.1` in the browser. It only works on `localhost`, `127.0.0.1` or HTTPS. |
| Page: "Could not start the call. (provider_closed:…)" | Gemini closed the session before it was ready; the reason in brackets is Gemini's (also saved as `closeReason` in the charla's JSON file). A model "not found" means the model name is wrong (set `CHARLA_MODEL`); an invalid or denied key, the key. |
| `charla ask` exits with 2 | The server isn't running, or it's on another port (`CHARLA_PORT`/`CHARLA_URL`). |
| `charla ask` exits with 3 | No token file yet (start `charla serve` once) or the server uses a different one. |
| Any command (also `npm test` or the demo): "charla needs Node 22 or later" | Upgrade Node: the built-in WebSocket client arrived in Node 22. Every command checks it at start-up and exits with 1. |

Would you rather have your agent install it? A step-by-step guide for Claude Code, Codex and other agents
will be on [adriamartinez.es](https://adriamartinez.es) (coming soon).

## License

MIT. See [LICENSE](LICENSE). Made by Adrià Martínez.
