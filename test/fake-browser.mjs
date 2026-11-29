// Plays the part of the call page, for tests and the demo: opens the call WebSocket and, each time a
// question becomes active, "says" the next answer by sending its UTF-8 bytes as if they were microphone PCM
// (test/fake-gemini.mjs reads them back as the transcription). Out of answers, it hangs up. Needs Node >= 22 (built-in WebSocket).
//
// Run alone:  node test/fake-browser.mjs <base-url> <id> "answer one." "answer two."
export function fakeCall(base, id, answers, { onEvent = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?id=${encodeURIComponent(id)}`);
    ws.binaryType = 'arraybuffer';
    let next = 0;
    let audioBytes = 0;
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        audioBytes += ev.data.byteLength;
        return;
      }
      const m = JSON.parse(ev.data);
      events.push(m);
      onEvent(m);
      if (m.type === 'question' && next < answers.length) {
        const words = answers[next++];
        // two chunks, like a person pausing mid-sentence
        const cut = Math.ceil(words.length / 2);
        ws.send(Buffer.from(words.slice(0, cut), 'utf8'));
        setTimeout(() => ws.send(Buffer.from(words.slice(cut), 'utf8')), 20);
      } else if (m.type === 'question') {
        ws.send(JSON.stringify({ type: 'hangup' })); // out of answers: hang up, like pressing the red button
      }
    });
    ws.addEventListener('close', (ev) => resolve({ events, audioBytes, code: ev.code, reason: ev.reason }));
    ws.addEventListener('error', () => reject(new Error('websocket error')));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [base, id, ...answers] = process.argv.slice(2);
  const r = await fakeCall(base, id, answers, {
    onEvent: (m) => console.log(`[page] ${JSON.stringify(m)}`),
  });
  console.log(`[page] call closed (${r.code} ${r.reason}); agent audio received: ${r.audioBytes} bytes`);
}
