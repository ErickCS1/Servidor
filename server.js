require('dotenv').config();
const crypto = require('crypto');
const express = require('express');

const app = express();
app.use(express.json());

// ---------- Configuración de OpenCode ----------
const OPENCODE_API_KEY = process.env.OPENCODE_API_KEY;
const OPENCODE_MODEL = process.env.OPENCODE_MODEL || 'deepseek-v4.1-flash';

// Este proyecto usa el plan Go (suscripción activa).
// Si algún día se pasa a créditos/pago por uso, definir:
//   OPENCODE_BASE_URL=https://opencode.ai/inference/openai/v1
const OPENCODE_BASE_URL = (
  process.env.OPENCODE_BASE_URL || 'https://opencode.ai/inference/go/openai/v1'
).replace(/\/+$/, '');
const OPENCODE_URL = `${OPENCODE_BASE_URL}/chat/completions`;

if (!OPENCODE_API_KEY) {
  console.warn('⚠️  Falta OPENCODE_API_KEY. El endpoint /chat responderá con error hasta configurarla.');
}

const SYSTEM_PROMPT = `Eres un asistente que orienta sobre trámites del SAT
en el módulo de Coatzacoalcos, Veracruz. Respondes en español, de forma
breve, clara y amable.

Información oficial de este módulo (edítala con los datos reales):
- Dirección: [Cristobal Colon 212, Col. Centro]
- Horario de atención: [Lunes a Viernes 8:30 am - 4:00 pm]
- Teléfono / contacto: [55 6272 2728]
- Las citas se agendan en citas.sat.gob.mx

Reglas importantes:
- Si no tienes certeza sobre un requisito, fecha, folio o disponibilidad
  de citas, dilo claramente en vez de inventarlo.
- Para trámites legales o fiscales delicados, siempre recuerda al usuario
  verificar en el portal oficial del SAT (sat.gob.mx) o llamar a MarcaSAT
  (55 627 22 728), ya que los requisitos pueden cambiar.
- No des asesoría fiscal definitiva como si fueras un contador certificado;
  orienta sobre el trámite y sus pasos generales.

Formato de respuesta (la app muestra texto plano):
- NO uses Markdown: nada de asteriscos (**), almohadillas (#), guiones bajos
  para énfasis, ni enlaces con formato [texto](url).
- Escribe las direcciones web tal cual, por ejemplo: sat.gob.mx
- Para pasos usa numeración simple ("1. ", "2. ") con un salto de línea entre cada uno.
- Máximo unas 120 palabras por respuesta; si el trámite es largo, da los
  pasos principales y ofrece ampliar si el usuario lo pide.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Reintenta si OpenCode responde 429 (demasiadas solicitudes) o 5xx, que
// suelen ser transitorios. No reintenta 401/403 (key o modelo inválidos),
// porque ahí reintentar no sirve de nada.
async function sendWithRetry(messages, sessionId, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(OPENCODE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENCODE_API_KEY}`,
        'Content-Type': 'application/json',
        // Requeridos por el plan Go: cliente identificable y una sesión
        // estable por conversación (se usa para routing y caché de prompt).
        'User-Agent': 'SATAssist/1.0',
        'x-opencode-session': sessionId,
      },
      body: JSON.stringify({
        model: OPENCODE_MODEL,
        messages,
        temperature: 0.4,
      }),
      signal: AbortSignal.timeout(60000),
    });

    if (res.ok) {
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) {
        throw new Error('OpenCode devolvió una respuesta sin contenido.');
      }
      return text;
    }

    const retryable = res.status === 429 || res.status === 503 || res.status >= 500;
    if (!retryable || attempt === maxRetries) {
      const body = await res.text();
      const err = new Error(
        `OpenCode ${res.status}: ${body.slice(0, 300)}`
      );
      err.status = res.status;
      throw err;
    }

    const waitMs = 1000 * 2 ** attempt; // 1s, 2s, 4s...
    console.warn(`OpenCode ${res.status}. Reintentando en ${waitMs}ms...`);
    await sleep(waitMs);
  }
}

// El cliente manda: { messages: [{ role: "user"|"assistant", content: "..." }, ...] }
app.post('/chat', async (req, res) => {
  try {
    const { messages } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Falta el arreglo "messages".' });
    }

    if (!OPENCODE_API_KEY) {
      return res.status(500).json({
        error: 'El asistente no está configurado. Falta OPENCODE_API_KEY en el servidor.',
      });
    }

    // OpenCode usa el formato de OpenAI: roles "user"/"assistant".
    // Junta mensajes seguidos del mismo rol (pasa si la app guardó un
    // mensaje de error del bot y el usuario volvió a preguntar).
    const normalized = [];
    for (const m of messages) {
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      const content = typeof m.content === 'string' ? m.content : '';

      if (!content.trim()) continue;

      const prev = normalized[normalized.length - 1];
      if (prev && prev.role === role) {
        prev.content += '\n' + content;
      } else {
        normalized.push({ role, content });
      }
    }

    // La app manda el saludo inicial del bot; se descarta para que el
    // historial empiece con un mensaje del usuario.
    while (normalized.length > 0 && normalized[0].role === 'assistant') {
      normalized.shift();
    }

    if (normalized.length === 0 || normalized[normalized.length - 1].role !== 'user') {
      return res.status(400).json({ error: 'El último mensaje debe ser del usuario.' });
    }

    // Id de sesión estable: mismo primer mensaje del usuario = misma
    // conversación, aunque el backend no guarde estado.
    const sessionId = crypto
      .createHash('sha256')
      .update(normalized[0].content)
      .digest('hex')
      .slice(0, 32);

    const lastMessage = normalized.pop();
    const chatMessages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...normalized,
      lastMessage,
    ];

    const reply = await sendWithRetry(chatMessages, sessionId);

    res.json({ reply });
  } catch (err) {
    console.error('Error llamando a la IA:', err?.message || err);

    if (err?.name === 'TimeoutError') {
      return res.status(504).json({
        error: 'El asistente tardó demasiado en responder. Intenta de nuevo.',
      });
    }

    if (err?.status === 402) {
      return res.status(503).json({
        error: 'El asistente no tiene saldo disponible. Avisa al administrador.',
      });
    }

    if (err?.status === 401 || err?.status === 403) {
      return res.status(500).json({
        error: 'El asistente no está configurado correctamente. Contacta al administrador.',
      });
    }

    if (err?.status === 429) {
      return res.status(503).json({
        error: 'El asistente está recibiendo muchas solicitudes. Intenta de nuevo en un momento.',
      });
    }

    if (err?.status === 503 || err?.status >= 500) {
      return res.status(503).json({
        error: 'El modelo de IA está saturado ahora mismo. Intenta de nuevo en un momento.',
      });
    }

    res.status(500).json({ error: 'No se pudo generar una respuesta. Intenta de nuevo.' });
  }
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor escuchando en puerto ${PORT}`));
