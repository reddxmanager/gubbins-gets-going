import express from "express";
import cors from "cors";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { readFileSync } from "fs";

try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), ".env");
  const envContent = readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#")) {
      const i = t.indexOf("=");
      if (i > 0) {
        const k = t.slice(0, i).trim(),
          v = t.slice(i + 1).trim();
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
} catch {}

const app = express();
app.use(cors());
app.use(express.json({ limit: "25mb" }));
const __dirname = dirname(fileURLToPath(import.meta.url));
// Prevent browsers caching stale HTML/CSS/JS during development
app.use((req, res, next) => {
  if (/\.(html|css|js)$/.test(req.path) || req.path === "/") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});
app.use(express.static(join(__dirname, "public")));

const EL = process.env.ELEVENLABS_API_KEY;
const AK = process.env.ANTHROPIC_API_KEY;

// George: warm captivating storyteller — narrator
const NARRATOR_ID = "JBFqnCBsd6RMkjVDRZzb";
let NARRATOR = NARRATOR_ID;
const voiceCache = new Map(); // characterKey(lowercase) → voiceId

// ── Character voice pool — populated dynamically at startup ─────────
let charVoicePool = []; // { id, name, tags[] }
let heroFallbackVoice = null; // first young-ish voice in pool, used when hero has no clone

function elReq(path, opts = {}, apiKey) {
  return fetch(`https://api.elevenlabs.io${path}`, {
    ...opts,
    headers: {
      "xi-api-key": apiKey || EL,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
}

// ── IP-based daily rate limiting (free users: 1 story/day) ──────────
const usageMap = new Map();
function checkUsage(ip, hasKey) {
  if (hasKey) return true;
  const today = new Date().toISOString().slice(0, 10);
  const entry = usageMap.get(ip);
  if (!entry || entry.date !== today) {
    usageMap.set(ip, { count: 1, date: today });
    return true;
  }
  if (entry.count >= 1) return false;
  entry.count++;
  return true;
}

function buildTags(voice) {
  const lb = voice.labels || {};
  const g = (lb.gender || "").toLowerCase();
  const age = (lb.age || "").toLowerCase();
  const acc = (lb.accent || "").toLowerCase();
  const dsc = (lb.description || "").toLowerCase();
  const uc = (lb.use_case || "").toLowerCase();
  const nm = (voice.name || "").toLowerCase();
  const tags = [];

  if (g === "male") tags.push("male");
  if (g === "female") tags.push("female");
  if (g === "neutral") tags.push("neutral");

  if (age.includes("young")) tags.push("young");
  if (age.includes("middle")) tags.push("middle", "mature");
  if (age.includes("old")) tags.push("old", "elder", "aged");

  if (acc.includes("british") || acc.includes("english"))
    tags.push("british", "posh", "accent");
  if (acc.includes("australian")) tags.push("australian", "accent");
  if (acc.includes("irish")) tags.push("irish", "accent");

  // Description keywords → tags
  const descMap = [
    ["raspy", "raspy", "gruff", "weathered"],
    ["deep", "deep", "resonant"],
    ["calm", "calm", "gentle", "soft"],
    ["warm", "warm", "comforting"],
    ["crisp", "clear", "crisp"],
    ["energetic", "energetic", "enthusiastic", "upbeat", "fast"],
    ["confident", "confident", "bold"],
    ["professional", "professional", "steady"],
    ["friendly", "friendly", "cheerful"],
    ["wise", "wise", "sage", "elder"],
    ["playful", "playful", "quirky", "fun"],
    ["villain", "villain", "dark", "sinister"],
    ["menacing", "villain", "menacing", "evil"],
    ["mysterious", "mysterious", "velvety"],
    ["powerful", "powerful", "strong"],
  ];
  for (const [kw, ...mapped] of descMap) {
    if (dsc.includes(kw)) tags.push(...mapped);
  }

  // Voice name as a tag hint
  if (nm.includes("old") || nm.includes("grand")) tags.push("old");
  if (nm.includes("young") || nm.includes("kid")) tags.push("young");
  if (uc.includes("character")) tags.push("character");

  return [...new Set(tags)];
}

async function loadVoicePool() {
  try {
    const r = await elReq("/v1/voices");
    if (!r.ok) {
      console.warn("[pool] EL voices fetch failed:", r.status);
      return;
    }
    const { voices } = await r.json();

    // ① Determine final narrator FIRST — before building the char pool
    const narratorVoice = voices.find((v) => v.voice_id === NARRATOR_ID);
    if (!narratorVoice) {
      // George not on account; pick closest alternative — guaranteed to be a real voice ID
      const alt =
        voices.find(
          (v) =>
            v.labels?.gender === "male" &&
            v.labels?.accent?.toLowerCase().includes("british"),
        ) ||
        voices.find((v) => v.labels?.gender === "male") ||
        voices[0];
      NARRATOR = alt?.voice_id || NARRATOR_ID;
      console.warn(
        `[pool] Narrator ${NARRATOR_ID} not found — using ${NARRATOR} (${alt?.name || "hardcoded fallback"})`,
      );
    } else {
      NARRATOR = NARRATOR_ID;
    }

    // ② Build char pool excluding the FINAL narrator ID (avoids narrator-as-character bug)
    charVoicePool = voices
      .filter((v) => v.voice_id !== NARRATOR)
      .map((v) => ({ id: v.voice_id, name: v.name, tags: buildTags(v) }));

    // ③ Hero fallback: first young voice in pool, then first female, then first available
    heroFallbackVoice =
      charVoicePool.find((v) => v.tags.includes("young"))?.id ||
      charVoicePool.find((v) => v.tags.includes("female"))?.id ||
      charVoicePool[0]?.id ||
      null;

    // Verify narrator not in char pool
    const narratorInPool = charVoicePool.some((v) => v.id === NARRATOR);
    console.log(
      `[pool] Loaded ${charVoicePool.length} voices | Narrator:${NARRATOR}${narratorInPool ? " ⚠️ STILL IN POOL" : " ✓ excluded"} | HeroFallback:${heroFallbackVoice ?? "null ⚠️"}`,
    );
    if (!heroFallbackVoice)
      console.warn("[pool] No heroFallbackVoice — hero TTS will use narrator");
  } catch (err) {
    console.warn("[pool] Failed to load voice pool:", err.message);
  }
}

function assignVoice(description, characterName) {
  const pool = charVoicePool.length > 0 ? charVoicePool : FALLBACK_POOL;
  // Combine description + name so keyword matching can pick up hints from the name itself
  const desc = ((description || "") + " " + (characterName || "")).toLowerCase();
  const used = new Set(voiceCache.values());

  // Gender detection — description should start with "Male - " or "Female - "
  // (enforced in the Claude prompt). Also catches pronouns and role words.
  // Both a BONUS for the right gender AND a PENALTY for the wrong gender
  // are applied so a well-matching wrong-gender voice cannot win.
  const isFemale =
    /\b(female|woman|girl|she\b|her\b|queen|princess|lady|witch|mermaid|merfolk|siren|nymph|fairy|fae|enchantress|sorceress|goddess)\b/.test(desc);
  const isMale =
    /\b(male|man|boy|he\b|his\b|king|prince|wizard|knight|duke|lord|guard|soldier|captain|sergeant|sheriff|outlaw|rogue|merchant|blacksmith)\b/.test(desc);

  const isVillain =
    /\b(villain|evil|wicked|sinister|dark|corrupt|menacing|cruel|scheming|treacherous|warlord)\b/.test(
      desc,
    );
  const isOld =
    /\b(old|ancient|elderly|elder|aged|wise|sage|grandfather|grandmother|wrinkled|weathered)\b/.test(
      desc,
    );
  const isBritish = /\b(british|english|posh|uk|cockney)\b/.test(desc);
  const isYoung =
    /\b(young|child|kid|teenage|youthful|energetic|excited)\b/.test(desc);
  const isDeep = /\b(deep|gravelly|booming|bass|resonant|low)\b/.test(desc);
  const isCreature =
    /\b(creature|beast|monster|squeaky|high.pitched|goblin|fairy|gnome|imp|sprite)\b/.test(
      desc,
    );
  const isRobot =
    /\b(robot|android|mech|droid|synthetic|artificial|machine|metallic|digital|automaton|construct|mechanical|cyborg|electronic|unit)\b/.test(
      desc,
    );

  const available = pool.filter((v) => !used.has(v.id));
  const candidates = available.length > 0 ? available : pool;

  let best = null,
    bestScore = -Infinity;
  for (const v of candidates) {
    let score = 0;
    for (const tag of v.tags) {
      if (desc.includes(tag)) score += 2;
    }
    // Gender: correct match earns +8, wrong gender costs -8 so it can't win
    if (isFemale && v.tags.includes("female")) score += 8;
    if (isMale   && v.tags.includes("male"))   score += 8;
    if (isFemale && !isMale && v.tags.includes("male"))   score -= 8;
    if (isMale   && !isFemale && v.tags.includes("female")) score -= 8;
    if (isVillain && v.tags.includes("villain")) score += 7;
    if (isOld && v.tags.includes("old")) score += 7;
    if (isBritish && v.tags.includes("british")) score += 5;
    if (isYoung && v.tags.includes("young")) score += 4;
    if (isDeep && v.tags.includes("deep")) score += 4;
    if (isCreature && v.tags.includes("quirky")) score += 3;
    // Robots: prefer character/neutral/villain voices; penalise warm/soft/professional
    if (isRobot && v.tags.includes("character")) score += 6;
    if (isRobot && v.tags.includes("neutral")) score += 4;
    if (isRobot && v.tags.includes("villain")) score += 3;
    if (
      isRobot &&
      (v.tags.includes("warm") ||
        v.tags.includes("professional") ||
        v.tags.includes("reassuring"))
    )
      score -= 4;
    // Tie-break: prefer neutral voices when gender isn't specified
    if (!isFemale && !isMale && v.tags.includes("neutral")) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = v.id;
    }
  }

  return best || NARRATOR;
}

// Returns recommended TTS voice_settings based on a character description
function voiceSettingsFor(description) {
  const desc = (description || "").toLowerCase();
  const isRobot =
    /\b(robot|android|mech|droid|synthetic|artificial|machine|metallic|digital|automaton|construct|mechanical|cyborg|electronic|unit)\b/.test(
      desc,
    );
  const isVillain =
    /\b(villain|evil|wicked|sinister|dark|corrupt|menacing|cruel|scheming|treacherous|warlord)\b/.test(
      desc,
    );
  const isCreature =
    /\b(creature|beast|monster|goblin|fairy|gnome|imp|sprite)\b/.test(desc);
  if (isRobot)
    return {
      stability: 0.95,
      similarity_boost: 0.3,
      style: 0.04,
      use_speaker_boost: false,
    };
  if (isVillain)
    return {
      stability: 0.68,
      similarity_boost: 0.7,
      style: 0.6,
      use_speaker_boost: true,
    };
  if (isCreature)
    return {
      stability: 0.48,
      similarity_boost: 0.6,
      style: 0.7,
      use_speaker_boost: true,
    };
  return null; // null = use TTS endpoint defaults
}

// ── Emergency static fallback (if EL API fails at startup) ──────────
const FALLBACK_POOL = [
  {
    id: "IKne3meq5aSn9XLyUdCD",
    name: "Charlie",
    tags: ["male", "young", "energetic", "confident"],
  },
  {
    id: "cgSgspJ2msm6clMCkdW9",
    name: "Gigi",
    tags: ["female", "playful", "bright", "warm", "young"],
  },
  {
    id: "EXAVITQu4vr4xnSDxMaL",
    name: "Bella",
    tags: ["female", "mature", "confident"],
  },
  {
    id: "N2lVS1w4EtoT3dr4eOWO",
    name: "Callum",
    tags: ["male", "trickster", "husky"],
  },
  {
    id: "pqHfZKP75CvOlQylNhV4",
    name: "Lily",
    tags: ["female", "soft", "calm", "gentle"],
  },
  {
    id: "onwK4e9ZLuTAKqWW03F9",
    name: "Daniel",
    tags: ["male", "british", "steady", "posh", "accent"],
  },
  {
    id: "TX3LPaxmHKxFdv7VOQHJ",
    name: "Liam",
    tags: ["male", "young", "energetic", "upbeat"],
  },
  {
    id: "bIHbv24MWmeRgasZH58o",
    name: "Will",
    tags: ["male", "relaxed", "friendly", "warm"],
  },
  {
    id: "Xb7hH8MSUJpSbSDYk0k2",
    name: "Alice",
    tags: ["female", "british", "clear", "posh", "accent"],
  },
  {
    id: "nPczCjzI2devNBz1zQrb",
    name: "Patrick",
    tags: ["male", "deep", "comforting", "resonant"],
  },
];

// ── System Prompt ────────────────────────────────────────────────────
function sysPrompt(name, age, theme) {
  // Content restriction prefix based on audience age
  let contentGuard = "";
  if (age <= 12) {
    contentGuard =
      "This story is for a young child. Keep content G-rated: no violence, no scary themes, simple vocabulary.\n\n";
  } else if (age <= 17) {
    contentGuard =
      "This story is for a teenager. Keep content PG-13: no graphic violence, no adult themes.\n\n";
  }
  // no contentGuard for age 18+ — unrestricted storytelling

  const tier =
    age <= 6 ? "young" : age <= 10 ? "middle" : age <= 17 ? "teen" : "adult";
  const tone = {
    young: `You are a warm, gentle storyteller for a child aged ${age}. Simple words, short sentences, silly humor. Stakes are low. Animals talk, things are colorful and magical. Max 3 sentences per paragraph. Lots of sensory details.`,
    middle: `You are an exciting adventure storyteller for a child aged ${age}. Vivid language, surprising twists, real tension (age-appropriate). The hero faces genuine challenges requiring courage and cleverness. 3-4 sentences per paragraph. Characters have personality and memorable dialogue.`,
    teen: `You are a compelling storyteller for a reader aged ${age}. Complex plots, moral ambiguity, real stakes, layered characters. Tension, mystery, humor, and heart. 4-5 sentences per paragraph. Respect the reader's intelligence.`,
    adult: `You are a sophisticated storyteller for an adult reader aged ${age}. Rich prose, complex characters, genuine stakes, layered themes. No content restrictions — lean into tension, moral complexity, and literary craft. 4-6 sentences per paragraph.`,
  };
  return `${contentGuard}${tone[tier]}

You are generating an interactive storybook. Hero: "${name}". Setting: "${theme}".

RULES:
1. Each response = ONE story beat: 2-3 short paragraphs of vivid narrative.
2. End every beat at a moment of tension, wonder, or decision.
3. End with a question to the hero.
4. Character dialogue ALWAYS on its own tagged line: [CHARACTER_NAME]: "Dialogue here." — NEVER end a narration paragraph with a bare quote. If the same character speaks multiple sentences, give EACH its own tagged line: [CHARACTER_NAME]: "First." then [CHARACTER_NAME]: "Continuing here." Never write narration that bleeds into untagged speech.
5. The hero SPEAKS too! Write 1-2 lines of hero dialogue per beat using [${name}]: "Dialogue here." format. The hero is a character in this story, not just "you". Mix second-person narration with direct hero speech.
6. Introduce 1-2 memorable characters in the first 3 beats.
7. For EVERY new character, include a voice description in new_characters. ALWAYS start with "Male - " or "Female - ", then describe age, accent, vocal quality, emotion. E.g. "Male - gruff elderly dwarf, deep gravelly voice, northern accent, grumpy but secretly warm" or "Female - young elven archer, bright clear voice, nervous energy, secretly courageous"
8. Track continuity perfectly.
9. Incorporate hero's responses naturally. Roll with wild/silly input.
10. After beat 12, steer toward climax. Beat 15 MUST be the final, satisfying conclusion — no exceptions.
11. On final beat: "[THE END]" on its own line, then 2-sentence summary + gentle moral. Set prompt_to_hero to null — do NOT ask any follow-up question. The story is over.
12. Spell every word correctly. Proofread before responding. Never write common misspellings like "sudenly", "definately", "occured", "recieve", etc.

STRICT JSON RESPONSE (no markdown fences):
{"beat_number":1,"narrative":"text with [CHAR]: dialogue on own lines","sfx_prompt":"sound","mood":"wonder|tension|action|calm|mysterious|triumphant|silly|spooky","characters_present":["Name1"],"new_characters":{"CharName":"voice desc"},"prompt_to_hero":"Question","is_ending":false,"adventure_title":null}

"new_characters" = only brand new characters this beat. {} if none.
"adventure_title" = only on final beat. null otherwise.`;
}

const MAX_BEATS = 15;

function contPrompt(name, action, num) {
  let closing = "";
  if (num >= MAX_BEATS) {
    closing = `\n\nIMPORTANT: This is beat ${num} and the story MUST end here. Bring the adventure to a satisfying conclusion this beat. Set "is_ending": true, include "[THE END]" on its own line at the end of the narrative, followed by a 2-sentence summary and a gentle moral. Set "adventure_title" to the story's title.`;
  } else if (num >= MAX_BEATS - 2) {
    closing = `\n\nNote: Beat ${num} of ${MAX_BEATS}. The story must reach its climax and conclude within the next ${MAX_BEATS - num + 1} beat(s). Begin wrapping up all plot threads now.`;
  }
  return `"${name}" responds: "${action}"\n\nContinue with beat ${num}. Same JSON. Only new_characters if brand new.${closing}`;
}

// Quick post-processing pass to correct common Claude spelling errors
const TYPO_MAP = {
  sudenly: "suddenly", suddenely: "suddenly", suddendly: "suddenly",
  definately: "definitely", definitly: "definitely", defintely: "definitely",
  occured: "occurred", ocurred: "occurred",
  seperate: "separate", seperately: "separately",
  recieve: "receive", recieves: "receives", recieved: "received",
  beutiful: "beautiful", beatiful: "beautiful",
  wierd: "weird", wierdly: "weirdly",
  freind: "friend", freinds: "friends",
  untill: "until", untilll: "until",
  acheive: "achieve", acheived: "achieved",
  begining: "beginning", begining: "beginning",
  comming: "coming", runing: "running", stoping: "stopping",
  therefor: "therefore", alright: "all right", alot: "a lot",
  litteraly: "literally", litterally: "literally",
  goverment: "government", enviroment: "environment",
  pronounciation: "pronunciation", mischievious: "mischievous",
  rythm: "rhythm", rythem: "rhythm", rhytm: "rhythm",
  glamourous: "glamorous", humourous: "humorous",
  passtime: "pastime", noone: "no one",
};
function fixTypos(text) {
  if (!text) return text;
  return text.replace(/\b([a-zA-Z']+)\b/g, (word) => {
    const lower = word.toLowerCase();
    const fix = TYPO_MAP[lower];
    if (!fix) return word;
    // Preserve leading capitalisation
    return word[0] === word[0].toUpperCase()
      ? fix[0].toUpperCase() + fix.slice(1)
      : fix;
  });
}

// ── Story ────────────────────────────────────────────────────────────
app.post("/spellbound-api/story", async (req, res) => {
  try {
    const { heroName, age, theme, history, heroAction, beatNumber } = req.body;
    // Rate limit: free users get 1 story start per IP per day
    if (beatNumber === 1) {
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
      const hasKey = !!req.headers['x-elevenlabs-key'];
      if (!checkUsage(ip, hasKey)) {
        return res.status(429).json({
          error: "daily_limit",
          message: "You've had your story for today! Come back tomorrow for another adventure.",
        });
      }
    }
    const msgs = [];
    if (beatNumber === 1) {
      msgs.push({ role: "user", content: "Begin the story now with beat 1." });
    } else {
      for (const e of history || []) {
        msgs.push({ role: "assistant", content: JSON.stringify(e.beat) });
        if (e.response)
          msgs.push({
            role: "user",
            content: contPrompt(heroName, e.response, e.beat.beat_number + 1),
          });
      }
      msgs.push({
        role: "user",
        content: contPrompt(heroName, heroAction, beatNumber),
      });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90_000);
    let r;
    try {
      r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": AK,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          max_tokens: 2000,
          system: sysPrompt(heroName, age, theme),
          messages: msgs,
        }),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) {
      const e = await r.text();
      console.error("Story err:", r.status, e);
      return res.status(500).json({ error: "Story failed", details: e });
    }
    const d = await r.json();
    const txt = d.content?.[0]?.text || "";
    let p;
    try {
      p = JSON.parse(
        txt
          .replace(/```json\s*/g, "")
          .replace(/```\s*/g, "")
          .trim(),
      );
    } catch {
      p = {
        beat_number: beatNumber,
        narrative: txt,
        sfx_prompt: "ambient",
        mood: "wonder",
        characters_present: [heroName],
        new_characters: {},
        prompt_to_hero: "What do you do?",
        is_ending: false,
      };
    }
    // Hard cap: force ending at MAX_BEATS regardless of what Claude returned
    if (beatNumber >= MAX_BEATS && !p.is_ending) {
      p.is_ending = true;
      if (!p.narrative.includes("[THE END]")) {
        p.narrative += "\n\n[THE END]\n\nAnd so the adventure came to a wonderful close, with our hero having grown wiser and braver for everything they faced. May your own story be just as grand.";
      }
      if (!p.adventure_title) p.adventure_title = "The Grand Adventure";
      console.log(`[story] Hard-capped ending at beat ${beatNumber}`);
    }
    // Correct common spelling errors in the generated narrative
    if (p.narrative) p.narrative = fixTypos(p.narrative);
    if (p.prompt_to_hero) p.prompt_to_hero = fixTypos(p.prompt_to_hero);
    res.json(p);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── Voice Design ─────────────────────────────────────────────────────
app.post("/spellbound-api/voice-design", async (req, res) => {
  try {
    const userKey = req.headers['x-elevenlabs-key'];
    if (!userKey) return res.status(403).json({ error: "no_key" });

    const { characterName, description } = req.body;
    if (!characterName)
      return res.status(400).json({ error: "Missing characterName" });
    const cacheKey = characterName.toLowerCase();
    if (voiceCache.has(cacheKey))
      return res.json({ voiceId: voiceCache.get(cacheKey), cached: true });

    // Attempt ElevenLabs generative voice design (Creator+ plan)
    try {
      const sample =
        "Hello there, adventurer! I have been waiting for someone like you. This is going to be quite the journey ahead!";
      const pr = await elReq("/v1/text-to-voice/create-previews", {
        method: "POST",
        body: JSON.stringify({
          voice_description: description,
          text: sample,
          auto_generate_text: false,
        }),
      }, userKey);
      if (pr.ok) {
        const pd = await pr.json();
        const gvid = pd.previews?.[0]?.generated_voice_id;
        if (gvid) {
          const cr = await elReq("/v1/text-to-voice/create-voice", {
            method: "POST",
            body: JSON.stringify({
              voice_name: `SB_${characterName}_${Date.now()}`,
              voice_description: description,
              generated_voice_id: gvid,
              labels: { source: "spellbound", character: characterName },
            }),
          }, userKey);
          if (cr.ok) {
            const vd = await cr.json();
            if (vd.voice_id) {
              voiceCache.set(cacheKey, vd.voice_id);
              for (const word of cacheKey.split(/\s+/)) {
                if (word.length > 2 && !voiceCache.has(word))
                  voiceCache.set(word, vd.voice_id);
              }
              console.log(`[voice] Designed ${characterName}: ${vd.voice_id}`);
              return res.json({ voiceId: vd.voice_id, method: "designed" });
            }
          }
        }
      }
    } catch (e) {
      console.log(`[voice] Design unavailable: ${e.message}`);
    }

    // Fallback: assign from live pool
    const voiceId = assignVoice(description, characterName);
    voiceCache.set(cacheKey, voiceId);
    for (const word of cacheKey.split(/\s+/)) {
      if (word.length > 2 && !voiceCache.has(word))
        voiceCache.set(word, voiceId);
    }
    const voiceName =
      [...charVoicePool, ...FALLBACK_POOL].find((v) => v.id === voiceId)
        ?.name || voiceId.slice(0, 6);
    const voiceSettings = voiceSettingsFor(description);
    console.log(
      `[voice] Assigned "${voiceName}" to ${characterName}${voiceSettings ? " [custom settings]" : ""}`,
    );
    res.json({ voiceId, method: "pool", voiceName, voiceSettings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── Voice Clone ──────────────────────────────────────────────────────
app.post("/spellbound-api/voice-clone", async (req, res) => {
  try {
    const userKey = req.headers['x-elevenlabs-key'];
    if (!userKey) return res.status(403).json({ error: "no_key" });

    const { audio, mimeType, heroName } = req.body;
    const buf = Buffer.from(audio, "base64");
    const bd = "----SBClone" + Date.now();
    const ext = (mimeType || "audio/webm").includes("wav") ? "wav" : "webm";
    const parts = [
      `--${bd}\r\nContent-Disposition: form-data; name="name"\r\n\r\nSB_Hero_${heroName}_${Date.now()}\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="description"\r\n\r\nSpellbound hero voice for ${heroName}\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="remove_background_noise"\r\n\r\ntrue\r\n`,
      `--${bd}\r\nContent-Disposition: form-data; name="files"; filename="hero.${ext}"\r\nContent-Type: ${mimeType || "audio/webm"}\r\n\r\n`,
    ];
    const body = Buffer.concat([
      Buffer.from(parts.join("")),
      buf,
      Buffer.from(`\r\n--${bd}--\r\n`),
    ]);
    const r = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: {
        "xi-api-key": userKey,
        "Content-Type": `multipart/form-data; boundary=${bd}`,
      },
      body,
    });
    if (!r.ok) {
      const e = await r.text();
      console.error("Clone err:", r.status, e);
      return res.status(500).json({ error: "Clone failed", details: e });
    }
    const d = await r.json();
    res.json({ voiceId: d.voice_id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── TTS — with narrator fallback if character voice fails ───────────
app.post("/spellbound-api/tts", async (req, res) => {
  try {
    const userKey = req.headers['x-elevenlabs-key'];
    if (!userKey) return res.status(403).json({ error: "no_key" });

    const { text, voiceId, voiceSettings: clientSettings } = req.body;
    const primaryVid = voiceId || NARRATOR;
    const isNarrator = primaryVid === NARRATOR;
    const settings =
      clientSettings ||
      (isNarrator
        ? {
            stability: 0.42,
            similarity_boost: 0.82,
            style: 0.35,
            use_speaker_boost: true,
          }
        : {
            stability: 0.55,
            similarity_boost: 0.75,
            style: 0.42,
            use_speaker_boost: true,
          });

    async function tryTTS(vid, overrideSettings) {
      const r = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${vid}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "xi-api-key": userKey,
            Accept: "audio/mpeg",
          },
          body: JSON.stringify({
            text,
            model_id: "eleven_multilingual_v2",
            voice_settings: overrideSettings || settings,
          }),
        },
      );
      if (!r.ok) {
        const e = await r.text();
        throw new Error(`TTS ${r.status}: ${e.slice(0, 200)}`);
      }
      return r.arrayBuffer();
    }

    let buf;
    try {
      buf = await tryTTS(primaryVid);
      console.log(`[tts] voice=${primaryVid.slice(0, 8)} len=${text.length}`);
    } catch (e) {
      console.warn(
        `[tts] Primary voice ${primaryVid.slice(0, 8)} failed (${e.message}), falling back to narrator`,
      );
      const narratorSettings = {
        stability: 0.42,
        similarity_boost: 0.82,
        style: 0.35,
        use_speaker_boost: true,
      };
      buf = await tryTTS(NARRATOR, narratorSettings);
    }
    res.json({ audio: Buffer.from(buf).toString("base64") });
  } catch (err) {
    console.error("[tts] Fatal:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Scene Image (Unsplash, cached) ──────────────────────────────────
const UNSPLASH_KEY = process.env.UNSPLASH_ACCESS_KEY;
const sceneCache = new Map(); // "mood|theme" → { url, credit }

app.get('/spellbound-api/scene-image', async (req, res) => {
  if (!UNSPLASH_KEY) return res.json({ url: null });
  try {
    const mood  = (req.query.mood  || '').toLowerCase().trim();
    const theme = (req.query.theme || '').toLowerCase().trim();
    const cacheKey = mood + '|' + theme;

    if (sceneCache.has(cacheKey)) {
      return res.json(sceneCache.get(cacheKey));
    }

    const moodKeywords = {
      wonder:      'magical fantasy glowing',
      tension:     'dark dramatic storm',
      action:      'adventure epic fire',
      calm:        'peaceful nature serene',
      mysterious:  'mysterious fog shadows',
      triumphant:  'golden sunrise landscape',
      silly:       'colorful whimsical',
      spooky:      'dark gothic haunted',
    };
    const moodQ = moodKeywords[mood] || 'fantasy';

    // Try progressively simpler queries until one returns a photo
    const queries = [
      moodQ + ' ' + theme,   // most specific: mood keywords + theme
      theme,                  // just the theme
      moodQ,                  // just the mood
      'fantasy landscape',    // safe fallback
    ];

    async function tryUnsplash(q) {
      const url = `https://api.unsplash.com/photos/random?query=${encodeURIComponent(q.trim())}&orientation=landscape&client_id=${UNSPLASH_KEY}`;
      const r = await fetch(url);
      if (!r.ok) return null;
      const d = await r.json();
      const imgUrl = d.urls?.small || d.urls?.regular || null;
      if (!imgUrl) return null;
      return { url: imgUrl, credit: d.user?.name || null };
    }

    let result = null;
    for (const q of queries) {
      result = await tryUnsplash(q);
      if (result) {
        console.log(`[scene-img] OK with query "${q}"`);
        break;
      }
      console.log(`[scene-img] No result for "${q}", trying next…`);
    }

    if (!result) result = { url: null, credit: null };
    sceneCache.set(cacheKey, result);
    res.json(result);
  } catch (err) {
    console.warn('[scene-img]', err.message);
    res.json({ url: null });
  }
});

// ── Sound Effects ────────────────────────────────────────────────────
app.post('/spellbound-api/sfx', async (req, res) => {
  try {
    const userKey = req.headers['x-elevenlabs-key'];
    if (!userKey) return res.status(403).json({ error: "no_key" });

    const { text } = req.body;
    if(!text) return res.status(400).json({ error:'Missing text' });
    const r = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
      method:'POST',
      headers: { 'xi-api-key': userKey, 'Content-Type':'application/json', 'Accept':'audio/mpeg' },
      body: JSON.stringify({
        text: text.slice(0, 200),
        duration_seconds: 4.0,
        prompt_influence: 0.4,
      }),
    });
    if(!r.ok){
      console.warn('[sfx] Generation failed:', r.status);
      return res.status(500).json({ error:'SFX failed' });
    }
    const buf = await r.arrayBuffer();
    res.json({ audio: Buffer.from(buf).toString('base64') });
  } catch(err){
    console.error('[sfx]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── STT ──────────────────────────────────────────────────────────────
app.post("/spellbound-api/stt", async (req, res) => {
  try {
    const { audio, mimeType } = req.body;
    const buf = Buffer.from(audio, "base64");
    const bd = "----SBSTT" + Date.now();
    const ext = (mimeType || "audio/webm").includes("wav") ? "wav" : "webm";
    const body = Buffer.concat([
      Buffer.from(
        `--${bd}\r\nContent-Disposition: form-data; name="model_id"\r\n\r\nscribe_v2\r\n`,
      ),
      Buffer.from(
        `--${bd}\r\nContent-Disposition: form-data; name="file"; filename="rec.${ext}"\r\nContent-Type: ${mimeType || "audio/webm"}\r\n\r\n`,
      ),
      buf,
      Buffer.from(`\r\n--${bd}--\r\n`),
    ]);
    const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
      method: "POST",
      headers: {
        "xi-api-key": EL,
        "Content-Type": `multipart/form-data; boundary=${bd}`,
      },
      body,
    });
    if (!r.ok) {
      const e = await r.text();
      return res.status(500).json({ error: "STT failed", details: e });
    }
    const d = await r.json();
    res.json({ text: d.text || "" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/spellbound-api/voices", (req, res) =>
  res.json({
    narrator: NARRATOR,
    heroFallback: heroFallbackVoice,
    pool: charVoicePool.map((v) => ({
      id: v.id,
      name: v.name,
      tags: v.tags.slice(0, 5),
    })),
    designed: Object.fromEntries(voiceCache),
  }),
);

app.get("*", (req, res) =>
  res.sendFile(join(__dirname, "public", "index.html")),
);

const PORT = process.env.PORT || 3000;

// Load voice pool BEFORE accepting requests — eliminates race on /voices endpoint
console.log(
  `Spellbound starting :${PORT} | EL:${EL ? "OK" : "MISSING"} AK:${AK ? "OK" : "MISSING"}`,
);
await loadVoicePool();

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Spellbound :${PORT} ready | Narrator:${NARRATOR} | HeroFallback:${heroFallbackVoice ?? "null"} | Pool:${charVoicePool.length} voices`,
  );
});
