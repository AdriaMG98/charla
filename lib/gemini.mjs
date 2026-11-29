// Gemini Live adapter over Node's built-in WebSocket client (Node >= 22).
// Docs: https://ai.google.dev/gemini-api/docs/live
export const GEMINI_LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const DEFAULT_MODEL = 'gemini-3.8-live';
export const DEFAULT_VOICE = 'Orus';
export const IN_HZ = 16_000;
export const OUT_HZ = 24_000;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');

function parse(data) {
  try {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Opens a Live session. `events`: ready(), audio(pcm Buffer), transcript(role 'user'|'model', text),
 * tool({id, name, args}), interrupted(), closed(reason), error(code).
 */
export function connectGemini({ key, url = GEMINI_LIVE_URL, model = DEFAULT_MODEL, voice = DEFAULT_VOICE, instructions, tools, events, WebSocketImpl = globalThis.WebSocket }) {
  if (typeof WebSocketImpl !== 'function') throw new Error('This Node has no WebSocket client: use Node 22 or later.');
  const socket = new WebSocketImpl(`${url}?key=${encodeURIComponent(key)}`);
  socket.binaryType = 'arraybuffer';
  let open = false;
  const declared = new Set(tools.map((t) => t.name));
  const send = (message) => {
    if (open && socket.readyState === 1) socket.send(JSON.stringify(message));
  };

  socket.addEventListener('open', () => {
    open = true;
    send({
      setup: {
        model: `models/${model}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
        systemInstruction: { parts: [{ text: instructions }] },
        tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, behavior: 'NON_BLOCKING' })) }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { triggerTokens: '16000', slidingWindow: { targetTokens: '8000' } },
      },
    });
  });

  socket.addEventListener('message', (event) => {
    const msg = parse(event.data);
    if (!msg) return;
    if ('setupComplete' in msg) events.ready();
    if (isObject(msg.error)) {
      const code = str(msg.error.status) || String(msg.error.code ?? '');
      events.error(`provider_error:${code}:${str(msg.error.message).replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    if (isObject(msg.goAway)) events.error(`go_away:${str(msg.goAway.timeLeft) || 'no_deadline'}`);
    const content = msg.serverContent;
    if (isObject(content)) {
      if (content.interrupted === true) events.interrupted();
      const parts = isObject(content.modelTurn) && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
      for (const part of parts) {
        const inline = isObject(part) && isObject(part.inlineData) ? part.inlineData : null;
        if (inline && str(inline.mimeType).startsWith('audio/pcm')) events.audio(Buffer.from(str(inline.data), 'base64'));
      }
      if (isObject(content.inputTranscription) && str(content.inputTranscription.text)) events.transcript('user', content.inputTranscription.text);
      if (isObject(content.outputTranscription) && str(content.outputTranscription.text)) events.transcript('model', content.outputTranscription.text);
    }
    const calls = isObject(msg.toolCall) && Array.isArray(msg.toolCall.functionCalls) ? msg.toolCall.functionCalls : [];
    for (const call of calls) {
      if (!isObject(call) || !declared.has(call.name) || typeof call.id !== 'string') continue;
      events.tool({ id: call.id, name: call.name, args: isObject(call.args) ? call.args : {} });
    }
  });

  socket.addEventListener('close', (event) => {
    open = false;
    const reason = str(event.reason).replace(/\s+/g, ' ').trim().slice(0, 160);
    events.closed(reason ? `socket_${event.code}:${reason}` : `socket_${event.code}`);
  });
  socket.addEventListener('error', () => events.error('socket_error'));

  return {
    sendAudio: (pcm) => send({ realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: `audio/pcm;rate=${IN_HZ}` } } }),
    sendText: (text) => send({ realtimeInput: { text } }),
    respondTool: (call, result) => send({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result, scheduling: 'INTERRUPT' } }] } }),
    close: () => {
      try {
        socket.close();
      } catch {
        // already closed
      }
    },
  };
}
