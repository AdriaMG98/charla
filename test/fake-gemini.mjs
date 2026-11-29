// A stand-in for Gemini Live, for tests and the demo. It spends no API quota.
// It speaks the same WebSocket JSON as the real service and "transcribes" the microphone audio by reading
// the PCM bytes as UTF-8 text, so a test can send an answer as audio and check the literal that comes back.
// Script: setup -> setupComplete; start text -> a bit of audio + next_question 1; every audio chunk ending in
// "." closes the current answer and moves on (next_question n+1, or goodbye audio + hang_up after the last one).
//
// Run alone:  node test/fake-gemini.mjs   (prints the ws:// URL to put in CHARLA_GEMINI_URL)
import { createServer } from 'node:http';
import { acceptWebSocket } from '../lib/ws.mjs';

const audio = (n = 480) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(n).toString('base64') } }] } } });

export async function startFakeGemini({ port = 0 } = {}) {
  const sessions = [];
  const sockets = new Set();
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const s = { url: req.url, setup: null, received: [], total: 0, current: 0, toolCalls: 0 };
    sessions.push(s);
    const send = (m) => ws.send(JSON.stringify(m));
    const call = (name, args) => send({ toolCall: { functionCalls: [{ id: `c${++s.toolCalls}`, name, args }] } });
    ws.on('message', (data) => {
      let m;
      try {
        m = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      s.received.push(m);
      if (m.setup) {
        s.setup = m.setup;
        const text = m.setup.systemInstruction?.parts?.[0]?.text ?? '';
        const list = text.split('Rules,')[0].split('\n').filter((l) => /^\d+\. /.test(l));
        s.total = list.length;
        s.first = Number(list[0]?.split('.')[0]) || 1;
        send({ setupComplete: {} });
        return;
      }
      if (m.realtimeInput?.text) {
        send(audio());
        send({ serverContent: { outputTranscription: { text: 'Hi! First question.' } } });
        s.current = s.first;
        call('next_question', { index: s.current });
        return;
      }
      if (m.realtimeInput?.audio) {
        const said = Buffer.from(m.realtimeInput.audio.data, 'base64').toString('utf8');
        send({ serverContent: { inputTranscription: { text: said } } });
        if (said.trimEnd().endsWith('.')) {
          if (s.current < s.first + s.total - 1) {
            s.current += 1;
            send(audio());
            call('next_question', { index: s.current });
          } else {
            send(audio());
            send({ serverContent: { outputTranscription: { text: 'Thanks, bye!' } } });
            call('hang_up', {});
            setTimeout(() => send(audio()), 10);
          }
        }
      }
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/live`;
  return {
    url,
    sessions,
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        for (const sk of sockets) sk.destroy();
        server.closeAllConnections?.();
      }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const g = await startFakeGemini({ port: Number(process.env.FAKE_GEMINI_PORT || 0) });
  console.log(g.url);
}
