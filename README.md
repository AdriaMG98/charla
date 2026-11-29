# charla — contesta a tu agente hablando

**Castellano** · [English](README.en.md)

## El problema

Tu agente de programación (Claude Code, Codex, el que sea) llega a un punto en que te necesita: seis
preguntas sobre una funcionalidad, un cliente o un plan. Te llega un muro de texto y tecleas seis
respuestas. Es lento, y acabas escribiendo tres palabras donde habrías dicho tres frases.

Los asistentes de voz arreglan lo de teclear, pero rompen la otra mitad: lo que vuelve es el resumen que
hace el asistente de lo que dijiste, no lo que dijiste. El agente trabaja entonces sobre una paráfrasis.

## La solución

`charla` convierte las preguntas en una llamada corta. El agente lanza `charla ask preguntas.json`, tú
abres una página en tu propio ordenador y pulsas **Llamar**, y una voz de Gemini Live te hace las
preguntas una a una. Cuando cuelgas, `charla wait` le devuelve al agente **tus palabras literales** para
cada pregunta:

```text
Q1: ¿En qué ciudad nos centramos primero?
A: En Valencia, y luego Madrid.
Q2: ¿Qué presupuesto hay?
A: Unos dos mil euros.
Pending: none
```

- Solo se guardan tus palabras, sacadas de la transcripción que hace Gemini de tu micrófono. Lo que dice
  la voz no se guarda nunca, y tiene orden de no resumir ni interpretar.
- La voz hace una pregunta cada vez y repregunta una vez si la respuesta es vaga.
- ¿Colgaste antes de acabar? La página enseña las preguntas sin contestar con una caja de texto cada una,
  y `charla wait <id> --written` recoge lo que escribas.
- Una segunda tanda de preguntas va a la misma página (`charla more`).
- Si el servidor no está arrancado, la orden sale con código 2 y el agente sigue por texto.

La voz habla en el idioma en que estén escritas las preguntas, y la página sale en castellano si el
navegador está en castellano. Las salidas de la línea de órdenes (`Q1:`, `A:`, `Pending:`) van en inglés.

## Cómo funciona

```text
agente ── charla ask/wait ──▶  servidor charla (127.0.0.1:4545)  ◀── página + micrófono (tu navegador)
                                        │
                                        └── WebSocket ──▶ Gemini Live (tu clave)
```

- Un solo programa de Node, sin dependencias: `charla.mjs` (la línea de órdenes) y `lib/` (el servidor,
  un servidor WebSocket pequeño escrito a mano y el adaptador de Gemini Live).
- `charla serve` solo escucha en `127.0.0.1`. Las peticiones del agente llevan un token aleatorio que el
  servidor crea la primera vez en `~/.config/charla/token` (permisos 600). La página solo necesita el id
  de la charla (96 bits aleatorios) que va en su enlace, y el servidor rechaza peticiones de otros
  orígenes web y cabeceras `Host` desconocidas (DNS rebinding).
- Tu clave de Gemini se queda en el entorno del servidor (`GEMINI_API_KEY`); el navegador no la ve nunca.
- El navegador manda audio a 16 kHz al servidor, que lo reenvía a Gemini Live. Gemini usa dos
  herramientas: `next_question` (antes de cada pregunta; marca a qué pregunta responden las palabras
  siguientes) y `hang_up` (colgar).
- Cada charla es un fichero JSON en `~/.local/share/charla/`. El audio no se graba.

## Instalación

Necesitas Node 22 o superior (usa el cliente WebSocket que trae Node), un navegador con micrófono en el
mismo ordenador y, para llamadas de verdad, una clave de la API de Gemini de Google AI Studio.

```bash
git clone https://github.com/AdriaMG98/charla.git ~/charla
mkdir -p ~/.local/bin
ln -s ~/charla/charla.mjs ~/.local/bin/charla
charla --version      # 1.0.0
```

Tiene que ser un enlace simbólico (no una copia): `charla.mjs` carga `lib/` desde su propia carpeta. Si
`charla` no se encuentra, añade `~/.local/bin` a tu `PATH`.

## Cómo se usa

Arranca el servidor y déjalo corriendo (una pestaña de terminal, `tmux` o un servicio de usuario):

```bash
export GEMINI_API_KEY=...        # tu clave
charla serve
# charla 1.0.0 listening on http://127.0.0.1:4545
```

Luego, desde cualquier terminal (es lo que hace el agente):

```bash
echo '["¿Qué has desayunado?", "¿Café o té?"]' > p.json
charla ask p.json                # imprime id y url y abre el navegador
charla wait <id>                 # vuelve cuando cuelgas
charla wait <id> --written       # espera también respuestas escritas en la página
charla more <id> mas.json        # una tanda nueva en la misma página
```

| Código de salida | Significado |
|---|---|
| 0 | Bien |
| 1 | Error de uso o entrada mal formada |
| 2 | El servidor no responde (el agente sigue por texto) |
| 3 | Falta el token o lo rechaza el servidor |

### Conectarlo a tu agente

**Claude Code:** copia la skill y aparece como `/charla`:

```bash
mkdir -p ~/.claude/skills/charla
cp ~/charla/skill/SKILL.md ~/.claude/skills/charla/
```

Lanza `charla wait` con `run_in_background` (la skill lo dice): una llamada dura más que el tope de dos
minutos por orden que trae por defecto.

**Codex, OpenCode u otro agente:** pega la sección «Flow» de [`skill/SKILL.md`](skill/SKILL.md) en su
fichero de instrucciones (`AGENTS.md` o el que use). Si el agente no puede lanzar órdenes en segundo
plano, que lance `charla wait <id>` con un tiempo máximo largo (30 minutos).

## Demostración

Salida real de [`demo/demo.sh`](demo/demo.sh). No necesita micrófono ni clave y no cuesta nada:
`test/fake-gemini.mjs` hace de Gemini Live y `test/fake-browser.mjs` hace de página, «diciendo» cada
respuesta como si viniera del micrófono. El servidor y la línea de órdenes son los de verdad. El id
cambia en cada ejecución.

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

## Variables de entorno

| Variable | Por defecto | Para qué |
|---|---|---|
| `GEMINI_API_KEY` (o `GOOGLE_API_KEY`) | — | Servidor: tu clave de Gemini. Sin ella la página carga pero las llamadas fallan con `no_api_key`. |
| `CHARLA_PORT` | `4545` | Puerto del servidor, y al que habla la línea de órdenes. |
| `CHARLA_HOST` | `127.0.0.1` | Dirección en la que escucha. Déjala en loopback: el navegador solo deja usar el micrófono en `localhost`/`127.0.0.1` o con HTTPS. |
| `CHARLA_URL` | `http://127.0.0.1:$CHARLA_PORT` | Línea de órdenes: dónde está el servidor. |
| `CHARLA_TOKEN` / `CHARLA_TOKEN_FILE` | `~/.config/charla/token` | El token compartido (el servidor crea el fichero si falta). |
| `CHARLA_DATA_DIR` | `~/.local/share/charla` | Dónde se guardan las charlas (un JSON cada una). |
| `CHARLA_MODEL` | `gemini-3.8-live` | Modelo de Gemini Live. A 30-nov-2026 es el modelo Live por defecto en la [lista oficial de modelos](https://ai.google.dev/gemini-api/docs/models); compruébalo ahí y cámbialo si Google lo renombra o lo retira. |
| `CHARLA_VOICE` | `Orus` | Voz predefinida de Gemini. |
| `CHARLA_EXTRA_INSTRUCTIONS` | — | Texto que se añade a las instrucciones de la voz (tono, acento, tu nombre…). |
| `CHARLA_PUBLIC_URL`, `CHARLA_ALLOWED_HOSTS` | — | Solo si pones el servidor detrás de tu propio proxy HTTPS: la URL base de los enlaces y los `Host` extra que se aceptan. |

## Privacidad y coste

El audio de la llamada va a la API de Gemini de Google con tu clave, y Google lo cobra por tokens. Mira
los precios y condiciones vigentes de Google; en la capa gratuita Google puede usar los datos para
mejorar sus productos, así que no la uses para asuntos confidenciales. Las transcripciones se quedan en
`~/.local/share/charla/` hasta que las borres.

## Comprobar la instalación

Sin clave y sin gastar nada:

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

Después, la prueba de verdad, que usa tu clave (una llamada de uno o dos minutos):

1. `GEMINI_API_KEY=... charla serve` en una terminal.
2. En otra: `P=$(mktemp) && echo '["¿Qué has desayunado?"]' > "$P" && charla ask "$P"`.
3. En la página, pulsa **Llamar**, acepta el micrófono, contesta y deja que la voz se despida (o pulsa
   **Colgar**).
4. `charla wait <id>` imprime `A:` con tus palabras y `Pending: none`.

## Problemas

| Síntoma | Qué pasa |
|---|---|
| Página: «El servidor no tiene GEMINI_API_KEY» | Arranca `charla serve` con la clave en su entorno. |
| Página: «No hay permiso de micrófono» | Acepta el micrófono para `127.0.0.1` en el navegador. Solo funciona en `localhost`, `127.0.0.1` o con HTTPS. |
| Página: «No se ha podido empezar la llamada. (provider_closed:…)» | Gemini cerró la sesión antes de estar lista; lo de los paréntesis es el motivo que da Gemini (también queda como `closeReason` en el JSON de la charla). Un modelo «not found» es que el nombre del modelo no vale (pon `CHARLA_MODEL`); una clave inválida o denegada, la clave. |
| `charla ask` sale con 2 | El servidor no está arrancado, o está en otro puerto (`CHARLA_PORT`/`CHARLA_URL`). |
| `charla ask` sale con 3 | Aún no hay fichero de token (arranca `charla serve` una vez) o el servidor usa otro. |
| Cualquier orden (también `npm test` o la demo): «charla needs Node 22 or later» | Actualiza Node: el cliente WebSocket de serie llegó en Node 22. Todas las órdenes lo comprueban al arrancar y salen con 1. |

¿Prefieres que lo instale tu agente? En [adriamartinez.es](https://adriamartinez.es) habrá una guía paso a paso para Claude Code, Codex y otros agentes (próximamente).

## Licencia

MIT. Ver [LICENSE](LICENSE). Hecho por Adrià Martínez.
