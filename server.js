require('dotenv').config();
const express = require('express');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(express.json());

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);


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

// Reintenta la llamada a Gemini si Google responde 503 (modelo saturado).
// No reintenta otros errores (ej. key inválida, 404), porque ahí reintentar
// no sirve de nada.
async function sendWithRetry(chat, message, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await chat.sendMessage(message);
    } catch (err) {
      const isOverloaded = err?.status === 503;
      const isLastAttempt = attempt === maxRetries;

      if (!isOverloaded || isLastAttempt) {
        throw err;
      }

      const waitMs = 1000 * 2 ** attempt; // 1s, 2s, 4s...
      console.warn(`Gemini saturado (503). Reintentando en ${waitMs}ms...`);
      await sleep(waitMs);
    }
  }
}

// El cliente manda: { messages: [{ role: "user"|"assistant", content: "..." }, ...] }
app.post('/chat', async (req, res) => {
  try {
    const { messages } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Falta el arreglo "messages".' });
    }

    // Gemini usa roles "user"/"model" en vez de "user"/"assistant".
    // Además junta mensajes seguidos del mismo rol (pasa si la app guardó
    // un mensaje de error del bot y el usuario volvió a preguntar).
    const normalized = [];
    for (const m of messages) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      const prev = normalized[normalized.length - 1];
      if (prev && prev.role === role) {
        prev.parts[0].text += '\n' + m.content;
      } else {
        normalized.push({ role, parts: [{ text: m.content }] });
      }
    }

    // Gemini exige que el historial EMPIECE con un mensaje del usuario,
    // así que se descarta el saludo inicial del bot que manda la app.
    while (normalized.length > 0 && normalized[0].role === 'model') {
      normalized.shift();
    }

    if (normalized.length === 0 || normalized[normalized.length - 1].role !== 'user') {
      return res.status(400).json({ error: 'El último mensaje debe ser del usuario.' });
    }

    const lastMessage = normalized.pop().parts[0].text;
    const history = normalized;

    const model = genAI.getGenerativeModel({
      model: 'gemini-3.6-flash', // modelo vigente con capa gratuita (google reemplazó gemini-2.5-flash)
      systemInstruction: SYSTEM_PROMPT,
    });

    const chat = model.startChat({ history });
    const result = await sendWithRetry(chat, lastMessage);

    res.json({ reply: result.response.text() });
  } catch (err) {
    console.error('Error llamando a la IA:', err);

    if (err?.status === 503) {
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
