import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';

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

// George: warm captivating storyteller — perfect narrator voice
const NARRATOR = process.env.VOICE_NARRATOR || 'JBFqnCBsd6RMkjVDRZzb';
const voiceCache = new Map();

// ── Diverse voice pool for character assignment ──────────────────────
const CHAR_VOICES = [
  { id:'IKne3meq5aSn9XLyUdCD', tags:['male','young','energetic','confident','brave','hero'] },
  { id:'SOYHLrjzK2X1ezoPC6cr', tags:['male','warrior','fierce','fighter','strong'] },
  { id:'N2lVS1w4EtoT3dr4eOWO', tags:['male','trickster','husky','cunning','sly','rogue'] },
  { id:'cgSgspJ2msm6clMCkdW9', tags:['female','playful','bright','warm','young','girl','cheerful'] },
  { id:'FGY2WhTYpPnrIDTdsKH5', tags:['female','quirky','funny','enthusiastic','excited','creature'] },
  { id:'EXAVITQu4vr4xnSDxMaL', tags:['female','mature','confident','wise','queen','leader'] },
  { id:'Xb7hH8MSUJpSbSDYk0k2', tags:['female','british','clear','educated','posh','accent'] },
  { id:'pFZP5JQG7iQjIQuC4Bku', tags:['female','british','velvety','elegant','mysterious'] },
  { id:'eVItLK1UvXctxuaRV2Oq', tags:['female','villain','dark','evil','menacing','sinister','witch'] },
  { id:'esy0r39YPLQjOczyOib8', tags:['female','villain','wicked','cruel','scheming'] },
  { id:'qNkzaJoHLLdpvgh5tISm', tags:['male','villain','powerful','king','deep','dark','evil'] },
  { id:'pqHfZKP75CvOlQylNhV4', tags:['old','wise','mature','elder','sage','grandfather','balanced'] },
  { id:'uVKHymY7OYMd6OailpG5', tags:['old','gnarly','wizard','ancient','gruff','weathered'] },
  { id:'onwK4e9ZLuTAKqWW03F9', tags:['male','british','steady','broadcaster','posh','accent'] },
  { id:'nPczCjzI2devNBz1zQrb', tags:['male','deep','comforting','resonant','calm','gentle'] },
  { id:'bIHbv24MWmeRgasZH58o', tags:['male','relaxed','optimist','friendly','warm','laid-back'] },
  { id:'TX3LPaxmHKxFdv7VOQHJ', tags:['male','young','energetic','upbeat','enthusiastic','fast'] },
  { id:'cjVigY5qzO86Huf0OWal', tags:['male','smooth','trustworthy','charming','merchant','noble'] },
  { id:'hpp4J3VqNfWAUOO0d1Us', tags:['female','professional','bright','warm','helpful','kind'] },
  { id:'XrExE9yKIg1WjnnlVkGX', tags:['female','knowledgeable','professional','scholarly','teacher'] },
];

function assignVoice(description) {
  const desc = (description || '').toLowerCase();
  const used = new Set(voiceCache.values());

  const isFemale = /\b(female|girl|woman|she|her|queen|princess|lady|witch|maid|duchess|maiden)\b/.test(desc);
  const isMale   = /\b(male|boy|man|he|his|king|prince|wizard|knight|duke|lord|guard|soldier)\b/.test(desc);
  const isVillain= /\b(villain|evil|wicked|sinister|dark|corrupt|menacing|cruel|scheming|treacherous)\b/.test(desc);
  const isOld    = /\b(old|ancient|elderly|elder|aged|wise|sage|grandfather|grandmother|wrinkled|weathered)\b/.test(desc);
  const isBritish= /\b(british|english|posh|uk|cockney|queen'?s english)\b/.test(desc);
  const isCreature=/\b(creature|animal|beast|monster|tiny|small|little|squeaky|high.pitched|child.like|goblin|fairy|sprite|imp|gnome)\b/.test(desc);
  const isYoung  = /\b(young|child|kid|teenage|youthful|energetic|excited|fast)\b/.test(desc);

  let best = null, bestScore = -Infinity;
  for (const v of CHAR_VOICES) {
    if (used.has(v.id)) continue;
    let score = 0;
    for (const tag of v.tags) {
      if (desc.includes(tag)) score += 2;
    }
    if (isFemale  && v.tags.includes('female'))  score += 5;
    if (isMale    && v.tags.includes('male'))     score += 5;
    if (isVillain && v.tags.includes('villain'))  score += 6;
    if (isOld     && v.tags.includes('old'))      score += 6;
    if (isBritish && v.tags.includes('british'))  score += 4;
    if (isCreature&& v.tags.includes('quirky'))   score += 3;
    if (isYoung   && v.tags.includes('young'))    score += 3;
    if (score > bestScore) { bestScore = score; best = v.id; }
  }

  if (!best) {
    // All voices used — pick by cycle, prioritising gender match
    const pool = CHAR_VOICES.filter(v => isFemale ? v.tags.includes('female') : isMale ? v.tags.includes('male') : true);
    const arr = pool.length > 0 ? pool : CHAR_VOICES;
    best = arr[voiceCache.size % arr.length].id;
  }

  return best;
}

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
// Strategy: try ElevenLabs text-to-voice (requires Creator+ plan),
// fall back to smart pool assignment from diverse built-in voices.
app.post('/spellbound-api/voice-design', async (req, res) => {
  try {
    const { characterName, description } = req.body;
    if (!characterName) return res.status(400).json({ error: 'Missing characterName' });

    const cacheKey = characterName.toLowerCase();
    if (voiceCache.has(cacheKey)) return res.json({ voiceId: voiceCache.get(cacheKey), cached: true });

    // Attempt generative voice design (premium feature)
    try {
      const sampleText = 'Hello there, brave adventurer! I have been waiting for someone like you to arrive. This is going to be quite the journey ahead, and I can already feel the excitement brewing! Are you ready for what comes next?';
      const pr = await fetch('https://api.elevenlabs.io/v1/text-to-voice/create-previews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'xi-api-key': EL },
        body: JSON.stringify({ voice_description: description, text: sampleText, auto_generate_text: false }),
      });
      if (pr.ok) {
        const pd = await pr.json();
        const gvid = pd.previews?.[0]?.generated_voice_id;
        if (gvid) {
          const cr = await fetch('https://api.elevenlabs.io/v1/text-to-voice/create-voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'xi-api-key': EL },
            body: JSON.stringify({ voice_name: `SB_${characterName}_${Date.now()}`, voice_description: description, generated_voice_id: gvid, labels: { source: 'spellbound', character: characterName } }),
          });
          if (cr.ok) {
            const vd = await cr.json();
            if (vd.voice_id) {
              voiceCache.set(cacheKey, vd.voice_id);
              console.log(`[voice] Designed voice for ${characterName}: ${vd.voice_id}`);
              return res.json({ voiceId: vd.voice_id, method: 'designed' });
            }
          }
        }
      }
    } catch (e) {
      console.log(`[voice] Design unavailable (${e.message}), using pool`);
    }

    // Fallback: smart pool assignment
    const voiceId = assignVoice(description);
    voiceCache.set(cacheKey, voiceId);
    console.log(`[voice] Assigned pool voice for ${characterName} (key="${cacheKey}"): ${voiceId}`);
    res.json({ voiceId, method: 'pool' });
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
    const vid = voiceId || NARRATOR;
    const isNarrator = vid === NARRATOR;
    const settings = isNarrator
      ? { stability: 0.42, similarity_boost: 0.82, style: 0.35, use_speaker_boost: true }
      : { stability: 0.55, similarity_boost: 0.78, style: 0.4, use_speaker_boost: true };
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${vid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': EL, Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2', voice_settings: settings }),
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
app.listen(PORT, '0.0.0.0', () => console.log(`Spellbound :${PORT} | EL:${EL ? 'OK' : 'MISSING'} AK:${AK ? 'OK' : 'MISSING'} | Narrator:${NARRATOR}`));
