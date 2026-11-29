---
name: charla
description: Ask the user your questions by voice in a short call (Gemini Live on a local page) and get their literal spoken answers back in the session. Use it with "/charla", "let's talk it through", or when you are about to ask the user 3 or more questions.
---

# charla: questions answered out loud

The user answers by speaking on a local web page; you get back **only their literal words** (Gemini Live's
transcription of their voice, never a summary). The `charla` command must be installed and `charla serve`
running (see the repo's README).

## Flow

1. **Write the questions in the chat first.** The user must be able to read them; the call does not replace that.
2. **With 3 or more questions, offer the choice:** answer by voice or in writing. If the topic is confidential
   (a client's data, health, money), say in one line that the audio goes to Google's Gemini API, and only go
   ahead if the user agrees. A plain `/charla` starts the call directly.
3. **By voice:**
   - Write the questions (a JSON array of strings) to a temporary file and run `charla ask <file.json>`.
     It prints `id:` and `url:` and opens the browser.
   - Put the link in the chat.
   - Run `charla wait <id>` in the background (or with a long timeout: it returns when the user hangs up).
     Keep working or end your turn.
   - When it returns, read the answers and **carry on without asking for confirmation**.
4. **Pending questions** (the user hung up early): tell them they can type the answers on the same page,
   and run `charla wait <id> --written` in the background. It prints answers as they arrive and returns
   when none are pending (or after 30 minutes).
5. **Another batch:** write the new questions in the chat and run `charla more <id> <file.json>`; the page
   shows "New batch — Call". Run `charla wait <id>` again.
6. **If the server is not running** (exit code 2, "charla server not reachable"): say so in one line and
   continue in text. Exit code 3 = token missing or rejected; the message says what to do.
7. **The answers are literal transcriptions:** if a word looks wrong, ask about that word only.

## Output of `wait`

For each question of the active batch: `Q<n>: <question>` and `A: <literal>` (or `A (written): <text>`,
or `A: (no answer)`); last line `Pending: <questions>|none`.
