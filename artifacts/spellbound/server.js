import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';

// Load .env
try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), '.env');
  const envContent = readFileSync(envPath, 'utf-8');
  for (const line of envContent.split('\n')) {
    const t = line.trim();
    if (t && !t.startsWith('#')) {
      const i = t.indexOf('=');
      if (i > 0) { const k = t.slice(0, i).trim(), v = t.slice(i + 1).trim(); if (!process.env[k]) process.env[k] = v; }
    }
  }
} catch {}

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
const __dirname = dirname(fileURLToPath(import.meta.url));
app.use(express.static(join(__dirname, 'public')));

const EL = process.env.ELEVENLABS_API_KEY;
const AK = process.env.ANTHROPIC_API_KEY;
const NARRATOR = process.env.VOICE_NARRATOR || 'pNInz6obpgDQGcFmaJgB';
const voiceCache = new Map();

// ── System Prompt ───────────────────────────────────────────────────
function sysPrompt(name, age, theme) {
  const tier = age <= 6 ? 'young' : age <= 10 ? 'middle' : 'teen';
  const tone = {
    young: `You are a warm, gentle storyteller for a child aged ${age}. Use simple words, short sentences, silly humor. Stakes are low and friendly. Animals talk, things are colorful and magical. Max 3 sentences per paragraph. Lots of sensory details (sparkly, squishy, giggly, warm).`,
    middle: `You are an exciting adventure storyteller for a child aged ${age}. Vivid language, surprising twists, real tension (age-appropriate). The hero faces genuine challenges requiring courage and cleverness. 3-4 sentences per paragraph. Characters have personality and memorable dialogue.`,
    teen: `You are a compelling storyteller for a reader aged ${age}. Complex plots, moral ambiguity, real stakes, layered characters. Tension, mystery, humor, and heart. Haunted space stations, dystopias, detective stories, epic fantasy. 4-5 sentences per paragraph. Respect the reader's intelligence.`,
  };
  return `${tone[tier]}

You are generating an interactive storybook. Hero: "${name}". Setting: "${theme}".

RULES:
1. Each response = ONE story beat: 2-3 short paragraphs of vivid narrative.
2. End every beat at a moment of tension, wonder, or decision. Never resolve it yourself.
3. End with a question to the hero. Vary it: "What do you do?", "Where do you go?", etc.
4. Character dialogue on its own line: [CHARACTER_NAME]: "Dialogue here."
5. Introduce 1-2 memorable characters in the first 3 beats with names and personalities.
6. For EVERY new character, include a "voice_design" in new_characters: describe their voice vividly (age, gender, accent, vocal quality, emotion). Example: "An elderly woman with a raspy British accent, warm and conspiratorial"
7. Track continuity perfectly. Never contradict established facts.
8. Incorporate hero's responses naturally. Roll with wild/silly input. Never reject it.
9. After beat 12, steer toward climax. By beat 15-18, satisfying conclusion.
10. On final beat: "[THE END]" on its own line, then 2-sentence summary + gentle moral.

STRICT JSON RESPONSE (no markdown fences, no text outside JSON):
{
  "beat_number": 1,
  "narrative": "Story text with [CHARACTER]: dialogue on own lines",
  "sfx_prompt": "atmospheric sound for this scene",
  "mood": "wonder|tension|action|calm|mysterious|triumphant|silly|spooky",
  "characters_present": ["Name1"],
  "new_characters": {"CharName": "Voice: age, gender, accent, quality, personality"},
  "prompt_to_hero": "Question to the hero",
  "is_ending": false,
  "adventure_title": null
}

"new_characters" = only brand new characters this beat. {} if none.
"adventure_title" = only on final beat. null otherwise.

Begin with beat 1 now.`;
}

function contPrompt(name, action, num) {
  return `"${name}" responds: "${action}"\n\nContinue with beat ${num}. Same JSON format. Only include new_characters if a brand new character appears.`;
}

// ── Story ───────────────────────────────────────────────────────────
app.post('/spellbound-api/story', async (req, res) => {
  try {
    const { heroName, age, theme, history, heroAction, beatNumber } = req.body;
    const msgs = [];
    if (beatNumber === 1) {
      msgs.push({ role: 'user', content: 'Begin the story now with beat 1.' });
    } else {
      for (const e of (history || [])) {
        msgs.push({ role: 'assistant', content: JSON.stringify(e.beat) });
        if (e.response) msgs.push({ role: 'user', content: contPrompt(heroName, e.response, e.beat.beat_number + 1) });
      }
      msgs.push({ role: 'user', content: contPrompt(heroName, heroAction, beatNumber) });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90_000);
    let r;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': AK, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 2000, system: sysPrompt(heroName, age, theme), messages: msgs }),
        signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
    if (!r.ok) { const e = await r.text(); console.error('Story err:', r.status, e); return res.status(500).json({ error: 'Story failed', details: e }); }
    const d = await r.json();
    const txt = d.content?.[0]?.text || '';
    let p;
    try { p = JSON.parse(txt.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim()); }
    catch { p = { beat_number: beatNumber, narrative: txt, sfx_prompt: 'ambient atmosphere', mood: 'wonder', characters_present: [heroName], new_characters: {}, prompt_to_hero: 'What do you do?', is_ending: false }; }
    res.json(p);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ── Voice Design ────────────────────────────────────────────────────
app.post('/spellbound-api/voice-design', async (req, res) => {
  try {
    const { characterName, description } = req.body;
    if (voiceCache.has(characterName)) return res.json({ voiceId: voiceCache.get(characterName), cached: true });

    // Generate previews
    const pr = await fetch('https://api.elevenlabs.io/v1/text-to-voice/create-previews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': EL },
      body: JSON.stringify({
        voice_description: description,
        text: 'Hello there, brave adventurer! I have been waiting for someone like you. This is going to be quite the journey, I can feel it.',
        auto_generate_text: false,
      }),
    });
    if (!pr.ok) { const e = await pr.text(); console.error('VD preview err:', pr.status, e); return res.status(500).json({ error: 'Voice Design failed', details: e }); }
    const pd = await pr.json();
    const previews = pd.previews || [];
    if (!previews.length) return res.status(500).json({ error: 'No previews' });

    const gvid = previews[0].generated_voice_id;

    // Save to library
    const cr = await fetch('https://api.elevenlabs.io/v1/text-to-voice/create-voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': EL },
      body: JSON.stringify({ voice_name: `SB_${characterName}_${Date.now()}`, voice_description: description, generated_voice_id: gvid, labels: { source: 'spellbound', character: characterName } }),
    });
    if (!cr.ok) {
      // Fallback: use generated_voice_id directly
      voiceCache.set(characterName, gvid);
      return res.json({ voiceId: gvid, saved: false });
    }
    const vd = await cr.json();
    voiceCache.set(characterName, vd.voice_id);
    res.json({ voiceId: vd.voice_id, saved: true });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ── Voice Clone (IVC) ───────────────────────────────────────────────
app.post('/spellbound-api/voice-clone', async (req, res) => {
  try {
    const { audio, mimeType, heroName } = req.body;
    const buf = Buffer.from(audio, 'base64');
    const bd = '----SBClone' + Date.now();
    const ext = (mimeType || 'audio/webm').includes('wav') ? 'wav' : 'webm';
    const parts = [
      `--${bd}\r\nContent-Disposition: form-data; name="name"\r\n\r\nSB_Hero_${heroName}_${Date.now()}\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="description"\r\n\r\nSpellbound hero voice for ${heroName}\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="remove_background_noise"\r\n\r\ntrue\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="files"; filename="hero.${ext}"\r\nContent-Type: ${mimeType || 'audio/webm'}\r\n\r\n`,
    ];
    const body = Buffer.concat([Buffer.from(parts.join('')), buf, Buffer.from(`\r\n--${bd}--\r\n`)]);
    const r = await fetch('https://api.elevenlabs.io/v1/voices/add', {
      method: 'POST',
      headers: { 'xi-api-key': EL, 'Content-Type': `multipart/form-data; boundary=${bd}` },
      body,
    });
    if (!r.ok) { const e = await r.text(); console.error('Clone err:', r.status, e); return res.status(500).json({ error: 'Clone failed', details: e }); }
    const d = await r.json();
    res.json({ voiceId: d.voice_id });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ── TTS ─────────────────────────────────────────────────────────────
app.post('/spellbound-api/tts', async (req, res) => {
  try {
    const { text, voiceId } = req.body;
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId || NARRATOR}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': EL, Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5', voice_settings: { stability: 0.55, similarity_boost: 0.8, style: 0.45 } }),
    });
    if (!r.ok) { const e = await r.text(); return res.status(500).json({ error: 'TTS failed', details: e }); }
    const b = await r.arrayBuffer();
    res.json({ audio: Buffer.from(b).toString('base64') });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── STT (Scribe v2) ────────────────────────────────────────────────
app.post('/spellbound-api/stt', async (req, res) => {
  try {
    const { audio, mimeType } = req.body;
    const buf = Buffer.from(audio, 'base64');
    const bd = '----SBSTT' + Date.now();
    const ext = (mimeType || 'audio/webm').includes('wav') ? 'wav' : 'webm';
    const body = Buffer.concat([
      Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="model_id"\r\n\r\nscribe_v2\r\n`),
      Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="file"; filename="rec.${ext}"\r\nContent-Type: ${mimeType || 'audio/webm'}\r\n\r\n`),
      buf,
      Buffer.from(`\r\n--${bd}--\r\n`),
    ]);
    const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: { 'xi-api-key': EL, 'Content-Type': `multipart/form-data; boundary=${bd}` },
      body,
    });
    if (!r.ok) { const e = await r.text(); return res.status(500).json({ error: 'STT failed', details: e }); }
    const d = await r.json();
    res.json({ text: d.text || '' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── SFX ─────────────────────────────────────────────────────────────
app.post('/spellbound-api/sfx', async (req, res) => {
  try {
    const { prompt, duration } = req.body;
    const r = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': EL, Accept: 'audio/mpeg' },
      body: JSON.stringify({ text: prompt, duration_seconds: duration || 10, prompt_influence: 0.5 }),
    });
    if (!r.ok) { const e = await r.text(); return res.status(500).json({ error: 'SFX failed', details: e }); }
    const b = await r.arrayBuffer();
    res.json({ audio: Buffer.from(b).toString('base64') });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/spellbound-api/voices', (req, res) => res.json({ narrator: NARRATOR, designed: Object.fromEntries(voiceCache) }));
app.get('*', (req, res) => res.sendFile(join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Spellbound :${PORT} | EL:${EL ? 'OK' : 'MISSING'} AK:${AK ? 'OK' : 'MISSING'}`));
