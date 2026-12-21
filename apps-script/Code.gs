/**
 * Nine to Fiveish - Automation
 *
 * Menu "Nine to Fiveish":
 *   1. Generate ideas            -> new joke ideas in the Ideas tab (Status = New)
 *   2. Write scripts for picked  -> turns Picked ideas into Videos, Lines and Scenes rows
 *   3. Name scene images         -> matches the images you dragged into a video's folder to its scenes,
 *                                   renames them V-xxxx_S1, _S2... and marks the video "Images ready"
 *   4. Voice lines               -> Gemini TTS audio for videos with Status = "Images ready"
 *   5. Check voices              -> Gemini listens to each new audio file and writes a verdict in Lines J
 *
 * Needs: Script property GEMINI_API_KEY (Project Settings > Script properties).
 * Reads: Settings, Cast, Calendar, Ideas. Writes: Ideas, Videos, Lines, Scenes, Calendar,
 * and .wav files in each video's Drive folder.
 *
 * The joke checklist and format limits come from the research doc
 * "Nine to Fiveish: what humor works, and our decision".
 */

const TAB = {
  CALENDAR: 'Calendar',
  IDEAS: 'Ideas',
  VIDEOS: 'Videos',
  LINES: 'Lines',
  SCENES: 'Scenes',
  CAST: 'Cast',
  SETTINGS: 'Settings'
};

const PILLARS = ['Work-life comedy series', 'Moments and events', 'Monday Fuel'];
const SPEAKERS = ['Sam', 'Greg', 'Kai', 'Mug'];
const MOTIONS = ['zoom in', 'zoom out', 'pan left', 'pan right', 'still'];

/** Exact expression tag names supported by Gemini 3.8 Flash TTS (from AI Studio). "moan" is left out on purpose. */
const ALLOWED_TAGS = [
  'argh', 'breath', 'cackle', 'cheer', 'chuckle', 'chuckles', 'cough', 'cry', 'exhales', 'gasp',
  'giggle', 'groan', 'growl', 'grr', 'grunt', 'heavy breath', 'hiss', 'laugh', 'laughter',
  'long pause', 'pant', 'pff', 'phew', 'scream', 'short pause', 'shout', 'shriek', 'sigh', 'sighs',
  'sneeze', 'snicker', 'snort', 'sob', 'throat-clearing', 'tsk', 'whimper', 'whispering',
  'whispers', 'yawn'
];

const RUNNING_JOKES = [
  'Greg\'s "quick sync" that is never quick',
  'Sam\'s inner-voice captions that contradict what she says out loud',
  'Kai being rewarded for things the AI did',
  'Mug counting reorganizations, with a new tally mark each time',
  'Biscuit unmuting Sam at the worst possible moment',
  '"Per my last email" escalating into a full-scale war'
];

/** The research-backed joke checklist, shared by both prompts. */
const JOKE_RULES = [
  'JOKE CHECKLIST (from our humor research):',
  '1. Recognition: the hook names a moment almost every office or remote worker has lived through.',
  '2. One benign violation: something goes wrong in a surprising way, but the stakes stay small and nobody is really hurt.',
  '3. One escalation: the twist goes one step further than expected, absurd but logical. One twist, not three.',
  '4. Visual punchline: the funniest beat is something you SEE, so it works with the sound off.',
  '5. Warm target: the joke is on the situation, the system or a character\'s own habit, never on a person\'s identity or any group.',
  '6. Share trigger: it is obvious who a viewer would send it to.',
  '',
  'AVOID: dark or despairing humor, bitter or hopeless endings, mockery, sarcasm that only works with tone of voice,',
  'puns and wordplay, pop-culture or film references, real companies, brands, apps or people, politics, religion,',
  'swearing, sexual content, and layered insider irony. Use 2-3 characters per video, never more.',
  'Use catchphrases rarely (at most one in four ideas) so they stay funny.'
].join('\n');

/** Sketch-writing craft rules (UCB game of the scene, joke structure, animation gag writing). */
const CRAFT_RULES = [
  'SCRIPT CRAFT RULES (write like a professional sketch writer):',
  '- Line 1 sets the base reality (who, where, what). The first unusual thing appears by line 2 or 3.',
  '- Heighten by raising consequences (stakes, specifics or emotion), not volume. Use three beats ordered',
  '  least funny to funniest: show a pattern twice, then break or top it on the third.',
  '- End every joke line on its punch word. Never add words after the punchline.',
  '- Be specific: numbers and concrete details ("400 emails", "6:15 pm") beat vague words ("lots", "late").',
  '- Never explain the joke. If the picture shows it, no line describes it.',
  '- Keep one straight character whose reaction comes right after the gag.',
  '- End on a button: a callback to the setup or one final escalation. Never a pun, never a moral.',
  '- Every line must set up, heighten or pay off. Cut any line that does none of these.'
].join('\n');

/* ============================== Menu ============================== */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Nine to Fiveish')
    .addItem('1. Generate ideas', 'generateIdeas')
    .addItem('2. Write scripts for picked ideas', 'writeScripts')
    .addItem('3. Name scene images', 'nameSceneImages')
    .addItem('4. Voice lines (videos marked Images ready)', 'voiceLines')
    .addItem('5. Check voices', 'checkVoices')
    .addToUi();
}

/* ========================= 1. Generate ideas ========================= */

function generateIdeas() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActive();
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(1000)) { ui.alert('Another run is still in progress. Try again in a minute.'); return; }
  try {
    const settings = getSettings_();
    const count = parseInt(settings.IDEAS_PER_BATCH, 10) || 12;
    ss.toast('Asking Gemini for ' + count + ' ideas...', 'Nine to Fiveish', 60);

    const result = callTextModel_(settings, buildIdeasPrompt_(count), ideasSchema_(), 1.0);
    const ideas = (result && result.ideas) || [];
    if (!ideas.length) throw new Error('Gemini returned no ideas. Try again.');

    const sheet = ss.getSheetByName(TAB.IDEAS);
    let next = nextNumber_(sheet, 1, 'I');
    const today = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd');

    const rows = ideas.map(function (idea) {
      const pillar = PILLARS.indexOf(idea.pillar) >= 0 ? idea.pillar : PILLARS[0];
      const s = idea.score || {};
      const total = num_(s.recognition) + num_(s.twist) + num_(s.visual) + num_(s.share);
      const scoreText = total + (s.warmthPass === false ? ' (fails warmth)' : '');
      return [
        'I-' + String(next++).padStart(4, '0'), today, pillar,
        clean_(idea.hook), clean_(idea.concept), clean_(idea.characters), clean_(idea.tieIn),
        'New', '', scoreText
      ];
    });

    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    ss.toast(rows.length + ' new ideas added to the Ideas tab.', 'Nine to Fiveish', 8);
  } catch (err) {
    ui.alert('Generate ideas failed', String(err.message || err), ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

function buildIdeasPrompt_(count) {
  return [
    'You are the head writer of "Nine to Fiveish", a faceless animated comedy channel',
    '(YouTube Shorts and Instagram Reels, 20-30 seconds each) about office and work-from-home life,',
    'for English-speaking adults worldwide. Write in simple American English.',
    '',
    'CAST:', getCast_(),
    '',
    'RUNNING JOKES (use a few, never all in one batch):',
    RUNNING_JOKES.map(function (j) { return '- ' + j; }).join('\n'),
    '',
    'FORMAT: four beats - hook caption (first 2 seconds), setup, twist, tag',
    '(Mug, Biscuit or Sam\'s inner-voice caption gets the last laugh).',
    '',
    JOKE_RULES,
    '',
    'OTHER RULES:',
    '- Every idea is a genuinely new joke, not a template with new words, and not a repeat of RECENT IDEAS.',
    '- Each concept must have a clear base reality, one unusual thing, and a three-step escalation to a button.',
    '- "Monday Fuel": a character fails at something, tries again and ends on one short, honest, upbeat line.',
    '- Biscuit the cat never speaks.',
    '- Pillar mix: about 60% "Work-life comedy series", 25% "Moments and events", 15% "Monday Fuel".',
    '- "Moments and events" ideas must use one of the OPEN DATES and copy that date line into tieIn.',
    '  Cover every open date before reusing any. Other ideas use an empty tieIn.',
    '- hook: on-screen caption under 60 characters. concept: setup, twist and tag in 2-3 short sentences.',
    '- characters: 2-3 names from the cast, comma-separated.',
    '- score: rate the idea honestly, 1-5 each, against checklist points 1 (recognition), 2+3 (twist),',
    '  4 (visual) and 6 (share), and say whether it passes point 5 (warmth). Do not inflate scores.',
    '',
    'OPEN DATES (no idea yet):', getOpenDates_(28) || '(none)',
    '',
    'RECENT IDEAS (do not repeat):', getRecentHooks_(80) || '(none yet)',
    '',
    'Write exactly ' + count + ' ideas.'
  ].join('\n');
}

function ideasSchema_() {
  return {
    type: 'OBJECT',
    properties: {
      ideas: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            pillar: { type: 'STRING', enum: PILLARS },
            hook: { type: 'STRING' },
            concept: { type: 'STRING' },
            characters: { type: 'STRING' },
            tieIn: { type: 'STRING' },
            score: scoreSchema_()
          },
          required: ['pillar', 'hook', 'concept', 'characters', 'tieIn', 'score']
        }
      }
    },
    required: ['ideas']
  };
}

function scoreSchema_() {
  return {
    type: 'OBJECT',
    properties: {
      recognition: { type: 'INTEGER' },
      twist: { type: 'INTEGER' },
      visual: { type: 'INTEGER' },
      share: { type: 'INTEGER' },
      warmthPass: { type: 'BOOLEAN' }
    },
    required: ['recognition', 'twist', 'visual', 'share', 'warmthPass']
  };
}

/* ======================= 2. Write scripts ======================= */

function writeScripts() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActive();
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(1000)) { ui.alert('Another run is still in progress. Try again in a minute.'); return; }

  const done = [];
  const problems = [];
  try {
    const settings = getSettings_();
    const perRun = parseInt(settings.SCRIPTS_PER_RUN, 10) || 4;
    const maxWords = parseInt(settings.MAX_SPOKEN_WORDS, 10) || 60;
    const minScore = parseInt(settings.MIN_IDEA_SCORE, 10) || 14;
    const rootFolder = getRootFolder_(settings);

    const ideasSheet = ss.getSheetByName(TAB.IDEAS);
    const ideaRows = ideasSheet.getDataRange().getValues();
    const scriptedIdeaIds = getColumnValues_(TAB.VIDEOS, 2);

    const todo = [];
    for (let r = 1; r < ideaRows.length; r++) {
      const row = ideaRows[r];
      if (row[7] === 'Picked' && scriptedIdeaIds.indexOf(row[0]) < 0) todo.push({ rowIndex: r + 1, row: row });
    }
    if (!todo.length) { ui.alert('No Picked ideas are waiting for a script.'); return; }

    const batch = todo.slice(0, perRun);
    const startedAt = Date.now();

    for (let i = 0; i < batch.length; i++) {
      if (Date.now() - startedAt > 4 * 60 * 1000) break; // stay inside the 6-minute limit
      const idea = batch[i];
      const ideaId = idea.row[0];
      ss.toast('Writing script ' + (i + 1) + ' of ' + batch.length + ' (' + ideaId + ')...', 'Nine to Fiveish', 60);
      try {
        const script = callTextModel_(settings, buildScriptPrompt_(idea.row, maxWords), scriptSchema_(), 0.9);
        const videoId = saveScript_(script, idea.row, rootFolder, maxWords, minScore);
        ideasSheet.getRange(idea.rowIndex, 8).setValue('Used');
        done.push(ideaId + ' -> ' + videoId);
      } catch (err) {
        problems.push(ideaId + ': ' + String(err.message || err).slice(0, 200));
      }
    }

    const remaining = todo.length - done.length - problems.length;
    let msg = done.length + ' script(s) written:\n' + (done.join('\n') || '(none)');
    if (problems.length) msg += '\n\nProblems:\n' + problems.join('\n');
    if (remaining > 0) msg += '\n\n' + remaining + ' Picked idea(s) still waiting. Run it again.';
    ui.alert('Write scripts', msg, ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Write scripts failed', String(err.message || err), ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

function buildScriptPrompt_(ideaRow, maxWords) {
  const notes = clean_(ideaRow[8]);
  return [
    'You are the head writer of "Nine to Fiveish", a faceless animated comedy channel about office and',
    'work-from-home life for English-speaking adults worldwide. Turn the IDEA below into a finished script.',
    '',
    'CAST:', getCast_(),
    '',
    'EXPRESSION TAGS: each spoken line may contain AT MOST ONE tag, written inside the dialogue in angle',
    'brackets, e.g. "<sigh> Totally fine." Only these exact tag names exist:',
    ALLOWED_TAGS.join(', '),
    'Prefer each character\'s go-to tags from the cast list. Many lines need no tag at all.',
    '',
    JOKE_RULES,
    '',
    CRAFT_RULES,
    '',
    'FORMAT LIMITS (from platform and reading-speed research):',
    '- Total length 20-30 seconds (never over 35). At most ' + maxWords + ' spoken words in total.',
    '- Every spoken line 12 words or fewer. Simple, everyday English. No puns.',
    '- The hook caption (under 60 characters) appears in the first second over a scene with movement.',
    '- Four beats: hook, setup, twist, tag. The punchline must be VISIBLE, not only spoken.',
    '- End with a share caption under 60 characters that invites sending it to someone,',
    '  e.g. "Send this to the Greg in your life".',
    '- 3 to 5 scenes. Scene 1 must show a character in motion.',
    '',
    'LINES: in order. speaker is one of Sam, Greg, Kai, Mug. Biscuit the cat NEVER speaks:',
    'put Biscuit\'s actions in scene descriptions and sound effects instead.',
    'style = how the line is said, in a few words ("tired and flat", "cheerful and oblivious").',
    'For Sam\'s inner-voice captions (shown on screen, not spoken): speaker Sam, dialogue "",',
    'and the caption text in innerVoiceCaption. Otherwise innerVoiceCaption is "".',
    '',
    'SCENES: each imagePrompt is used on its own in an image generator together with the character',
    'reference sheets, so make it complete. Start every imagePrompt with:',
    '"Flat 2D vector cartoon in the same style as the attached character sheets, bold dark outlines,',
    'flat colours, mustard, navy, teal, coral and off-white palette, vertical 9:16 frame, no text, no logos."',
    'Then name the characters in shot, their expressions and poses, the action, and the setting',
    '(open-plan office, glass meeting room, or Sam\'s small home office with a laptop, window and cat bed).',
    'IMAGE RULES (learned from our first video):',
    '- Reaction shots are big and exaggerated (wide eyes, forced toothy smile, frozen or slumped pose), never subtle.',
    '- Light only comes from a real source in the scene (laptop screen, window, lamp). No beams or spotlights.',
    '- Change the framing from one scene to the next (wide, medium, close-up) so every cut looks new.',
    '- The last scene is a close-up of the character who lands the final beat, centred and large;',
    '  if the joke is a deadpan look, they look straight at the viewer.',
    '- Keep faces and key props away from the right edge and the bottom fifth (app buttons and captions).',
    '- Never put readable words on screens or signs; use icons (toggles, envelopes, calendars) instead.',
    'motion is one of: ' + MOTIONS.join(', ') + '. sfx: short sound effect notes, or "".',
    '',
    'PUBLISHING TEXT:',
    '- youtubeTitle: under 70 characters, honest and curiosity-driven, no hashtags, no clickbait.',
    '- youtubeDescription: one or two short sentences, then the line "Animated with AI tools."',
    '- instagramCaption: one or two short lines that invite tagging a coworker.',
    '- hashtags: 3 to 5 relevant hashtags, space-separated, e.g. #officehumor #wfh #worklife',
    '',
    'SELF-CHECK: score the finished script honestly, 1-5 each, on recognition, twist, visual and share,',
    'and say whether it passes warmth. Add a one-line note on its weakest point.',
    '',
    'IDEA:',
    '- Pillar: ' + ideaRow[2],
    '- Hook: ' + ideaRow[3],
    '- Concept: ' + ideaRow[4],
    '- Characters: ' + ideaRow[5],
    '- Date tie-in: ' + (ideaRow[6] || 'none'),
    notes ? '- EDITOR NOTES (follow these): ' + notes : ''
  ].join('\n');
}

function scriptSchema_() {
  return {
    type: 'OBJECT',
    properties: {
      workingTitle: { type: 'STRING' },
      hookCaption: { type: 'STRING' },
      shareCaption: { type: 'STRING' },
      characters: { type: 'STRING' },
      estimatedSeconds: { type: 'INTEGER' },
      scenes: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            scene: { type: 'INTEGER' },
            charactersInShot: { type: 'STRING' },
            imagePrompt: { type: 'STRING' },
            motion: { type: 'STRING', enum: MOTIONS },
            sfx: { type: 'STRING' }
          },
          required: ['scene', 'charactersInShot', 'imagePrompt', 'motion', 'sfx']
        }
      },
      lines: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            scene: { type: 'INTEGER' },
            speaker: { type: 'STRING', enum: SPEAKERS },
            style: { type: 'STRING' },
            dialogue: { type: 'STRING' },
            innerVoiceCaption: { type: 'STRING' }
          },
          required: ['scene', 'speaker', 'style', 'dialogue', 'innerVoiceCaption']
        }
      },
      youtubeTitle: { type: 'STRING' },
      youtubeDescription: { type: 'STRING' },
      instagramCaption: { type: 'STRING' },
      hashtags: { type: 'STRING' },
      selfCheck: {
        type: 'OBJECT',
        properties: {
          recognition: { type: 'INTEGER' },
          twist: { type: 'INTEGER' },
          visual: { type: 'INTEGER' },
          share: { type: 'INTEGER' },
          warmthPass: { type: 'BOOLEAN' },
          note: { type: 'STRING' }
        },
        required: ['recognition', 'twist', 'visual', 'share', 'warmthPass', 'note']
      }
    },
    required: ['workingTitle', 'hookCaption', 'shareCaption', 'characters', 'estimatedSeconds', 'scenes',
      'lines', 'youtubeTitle', 'youtubeDescription', 'instagramCaption', 'hashtags', 'selfCheck']
  };
}

/** Writes one script to Videos, Lines, Scenes and Calendar. Returns the new Video ID. */
function saveScript_(script, ideaRow, rootFolder, maxWords, minScore) {
  const ss = SpreadsheetApp.getActive();
  const videos = ss.getSheetByName(TAB.VIDEOS);
  const videoId = 'V-' + String(nextNumber_(videos, 1, 'V')).padStart(4, '0');

  // Clean the lines: only allowed tags, at most one per line.
  const lines = (script.lines || []).map(function (l) {
    return {
      scene: l.scene,
      speaker: SPEAKERS.indexOf(l.speaker) >= 0 ? l.speaker : 'Sam',
      style: clean_(l.style),
      dialogue: fixTags_(clean_(l.dialogue)),
      inner: clean_(l.innerVoiceCaption)
    };
  });

  // Checks against the research limits, reported in the Notes column.
  const warnings = [];
  const spoken = lines.reduce(function (n, l) { return n + wordCount_(l.dialogue); }, 0);
  if (spoken > maxWords) warnings.push(spoken + ' spoken words (limit ' + maxWords + ')');
  lines.forEach(function (l, i) {
    if (wordCount_(l.dialogue) > 12) warnings.push('line ' + (i + 1) + ' is over 12 words');
  });
  if ((script.estimatedSeconds || 0) > 35) warnings.push('estimated ' + script.estimatedSeconds + ' s (cap 35)');
  const c = script.selfCheck || {};
  const score = num_(c.recognition) + num_(c.twist) + num_(c.visual) + num_(c.share);
  if (score < minScore) warnings.push('self-score ' + score + '/20 (below ' + minScore + ')');
  if (c.warmthPass === false) warnings.push('fails warmth check');

  const notes = ['Self-score ' + score + '/20. ' + clean_(c.note)]
    .concat(warnings.length ? ['CHECK: ' + warnings.join('; ')] : []).join(' ');

  // Drive folder for this video's images, audio and finished file.
  let folderUrl = '';
  if (rootFolder) {
    const videosFolder = getOrCreateFolder_(rootFolder, 'Videos');
    folderUrl = getOrCreateFolder_(videosFolder, videoId).getUrl();
  }

  const publishDate = assignCalendarSlot_(videoId, ideaRow);

  videos.appendRow([
    videoId, ideaRow[0], clean_(script.workingTitle), ideaRow[2], clean_(script.hookCaption),
    clean_(script.shareCaption), clean_(script.characters), 'Script drafted', publishDate,
    clean_(script.youtubeTitle), String(script.youtubeDescription || '').trim(),
    String(script.instagramCaption || '').trim(), clean_(script.hashtags), folderUrl, notes
  ]);

  const lineRows = lines.map(function (l, i) {
    return [videoId, i + 1, l.scene, l.speaker, l.style, l.dialogue, l.inner, '', ''];
  });
  if (lineRows.length) appendRows_(TAB.LINES, lineRows);

  const sceneRows = (script.scenes || []).map(function (s) {
    return [
      videoId, s.scene, clean_(s.charactersInShot), clean_(s.imagePrompt),
      videoId + '_S' + s.scene + '.png', MOTIONS.indexOf(s.motion) >= 0 ? s.motion : 'zoom in', clean_(s.sfx)
    ];
  });
  if (sceneRows.length) appendRows_(TAB.SCENES, sceneRows);

  return videoId;
}

/* =========================== 3. Name scene images =========================== */

/**
 * Asks for a Video ID, finds the images in that video's Drive folder that aren't named yet
 * (anything not already called V-xxxx_S1, _S2, _S4a ...), and works out which scene each one shows by
 * asking Gemini to compare the pictures with the scene prompts. Shows the proposed names for approval,
 * then renames them and, when every scene has an image, sets the video's Status to "Images ready".
 * If Gemini can't decide, it falls back to the order the files arrived in Drive.
 */
function nameSceneImages() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActive();
  const settings = getSettings_();

  const ask = ui.prompt('Name scene images', 'Which video? (for example V-0003)', ui.ButtonSet.OK_CANCEL);
  if (ask.getSelectedButton() !== ui.Button.OK) return;
  const videoId = clean_(ask.getResponseText()).toUpperCase();
  if (!/^V-\d{4}$/.test(videoId)) { ui.alert('Please type a Video ID like V-0003.'); return; }

  const vRows = ss.getSheetByName(TAB.VIDEOS).getDataRange().getValues();
  const vr = vRows.findIndex(function (r) { return r[0] === videoId; });
  if (vr < 1) { ui.alert(videoId + ' is not in the Videos tab.'); return; }

  const scenes = ss.getSheetByName(TAB.SCENES).getDataRange().getValues().slice(1)
    .filter(function (r) { return r[0] === videoId; })
    .map(function (r) { return { n: parseInt(r[1], 10), who: clean_(r[2]), prompt: clean_(r[3]) }; })
    .sort(function (a, b) { return a.n - b.n; });
  if (!scenes.length) { ui.alert(videoId + ' has no scenes in the Scenes tab.'); return; }

  const folder = getVideoFolder_(settings, videoId, vRows[vr][13]);
  const namedRe = new RegExp('^' + videoId + '_S(\\d+)a?\\.(png|jpe?g|webp)$', 'i');
  const named = {}, loose = [];
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (!/^image\//.test(f.getMimeType())) continue;
    const m = f.getName().match(namedRe);
    if (m) { if (!/a\./i.test(f.getName())) named[parseInt(m[1], 10)] = true; }
    else loose.push(f);
  }
  const missing = scenes.filter(function (s) { return !named[s.n]; });
  if (!loose.length) {
    ui.alert('No new images found in the ' + videoId + ' folder.' +
      (missing.length ? '\nStill missing: ' + missing.map(function (s) { return 'S' + s.n; }).join(', ') : '\nAll scenes already have images.'));
    return;
  }
  if (loose.length > missing.length) {
    ui.alert('The ' + videoId + ' folder has ' + loose.length + ' new images but only ' + missing.length +
      ' scene(s) still need one (' + missing.map(function (s) { return 'S' + s.n; }).join(', ') + ').\n\n' +
      'Delete the images you are not using, then run this again.');
    return;
  }
  loose.sort(function (a, b) { return a.getDateCreated() - b.getDateCreated(); });

  ss.toast('Matching ' + loose.length + ' image(s) to scenes...', 'Name scene images', 30);
  let plan = null, how = 'matched by Gemini from the picture contents';
  try { plan = matchImagesToScenes_(settings, loose, missing); } catch (e) { console.log('Matching failed: ' + e.message); }
  if (!plan) {
    plan = loose.map(function (f, i) { return { file: f, scene: missing[i].n }; });
    how = 'in the order the files arrived in Drive (Gemini could not match them)';
  }

  const lines = plan.map(function (p) { return '  ' + p.file.getName() + '  →  ' + videoId + '_S' + p.scene; });
  const ok = ui.alert('Rename these images?', 'Proposed names, ' + how + ':\n\n' + lines.join('\n') +
    '\n\nClick Yes to rename, No to cancel.', ui.ButtonSet.YES_NO);
  if (ok !== ui.Button.YES) return;

  plan.forEach(function (p) {
    const ext = (p.file.getName().match(/\.(png|jpe?g|webp)$/i) || ['.png'])[0].toLowerCase();
    p.file.setName(videoId + '_S' + p.scene + ext);
    named[p.scene] = true;
  });
  const stillMissing = scenes.filter(function (s) { return !named[s.n]; });
  if (!stillMissing.length && /^(Script approved|Script drafted)$/.test(vRows[vr][7])) {
    ss.getSheetByName(TAB.VIDEOS).getRange(vr + 1, 8).setValue('Images ready');
  }
  SpreadsheetApp.flush();
  ui.alert('Done', 'Renamed ' + plan.length + ' image(s).' + (stillMissing.length
    ? '\nStill missing: ' + stillMissing.map(function (s) { return 'S' + s.n; }).join(', ')
    : '\nEvery scene has an image. Status set to "Images ready".'), ui.ButtonSet.OK);
}

/** Sends the images and the scene prompts to Gemini and asks which scene each image shows. */
function matchImagesToScenes_(settings, files, scenes) {
  if (files.length === 1 && scenes.length === 1) return [{ file: files[0], scene: scenes[0].n }];
  const parts = [];
  files.forEach(function (f, i) {
    parts.push({ text: 'IMAGE ' + (i + 1) + ':' });
    parts.push({ inline_data: { mime_type: f.getMimeType(), data: Utilities.base64Encode(f.getBlob().getBytes()) } });
  });
  parts.push({ text: [
    'Each image above is one scene of a short cartoon. Match every image to exactly one scene below.',
    'Use who is in the picture, where it is, the time of day and what is happening. Each scene is used at most once.',
    '',
    scenes.map(function (s) { return 'SCENE ' + s.n + ' (characters: ' + s.who + '): ' + s.prompt.replace(/^Flat 2D vector cartoon.*?no logos\.\s*/i, ''); }).join('\n\n')
  ].join('\n') });
  const body = {
    contents: [{ role: 'user', parts: parts }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: {
      type: 'OBJECT', properties: { matches: { type: 'ARRAY', items: { type: 'OBJECT',
        properties: { image: { type: 'INTEGER' }, scene: { type: 'INTEGER' } }, required: ['image', 'scene'] } } },
      required: ['matches'] } }
  };
  const model = settings.AUDIO_CHECK_MODEL || 'gemini-3.5-flash-lite';
  const res = postJson_('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', body, [5000]);
  if (res.code !== 200) throw new Error(model + ' error ' + res.code + ': ' + res.text.slice(0, 200));
  const data = JSON.parse(res.text);
  const text = ((((data.candidates || [])[0] || {}).content || {}).parts || [])
    .filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
  const matches = JSON.parse(text).matches || [];

  // Accept only a clean one-to-one answer; anything else falls back to arrival order.
  const valid = {}; scenes.forEach(function (s) { valid[s.n] = true; });
  const usedScene = {}, usedImage = {}, plan = [];
  matches.forEach(function (m) {
    const i = m.image - 1;
    if (i >= 0 && i < files.length && valid[m.scene] && !usedScene[m.scene] && !usedImage[i]) {
      usedScene[m.scene] = usedImage[i] = true;
      plan.push({ file: files[i], scene: m.scene });
    }
  });
  if (plan.length !== files.length) return null;
  return plan.sort(function (a, b) { return a.scene - b.scene; });
}

/* =========================== 4. Voice lines =========================== */

/**
 * Voices every spoken line of each video whose Status is "Images ready".
 * Saves V-0001_L1_Sam.wav etc. in the video's Drive folder and fills Lines H (file) and I (seconds).
 * Lines that already have an audio file are skipped, so you can run it again after an error
 * or after clearing a line's Audio file cell to re-record just that line.
 * When every spoken line of a video has audio, its Status becomes "Voiced".
 */
function voiceLines() {
  const ui = SpreadsheetApp.getUi();
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(1000)) { ui.alert('Another Nine to Fiveish step is already running. Try again in a minute.'); return; }
  const started = Date.now();
  const report = [];
  try {
    const ss = SpreadsheetApp.getActive();
    const settings = getSettings_();
    const voices = getVoices_();
    const videos = ss.getSheetByName(TAB.VIDEOS);
    const lines = ss.getSheetByName(TAB.LINES);
    const vRows = videos.getDataRange().getValues();
    const lRows = lines.getDataRange().getValues();

    const todo = [];
    for (let r = 1; r < vRows.length; r++) if (vRows[r][0] && vRows[r][7] === 'Images ready') todo.push(r);
    if (!todo.length) { ui.alert('No videos have Status "Images ready". Set it on a video once its images are saved.'); return; }

    let made = 0, stoppedEarly = false;
    for (let t = 0; t < todo.length && !stoppedEarly; t++) {
      const vr = todo[t];
      const videoId = vRows[vr][0];
      const folder = getVideoFolder_(settings, videoId, vRows[vr][13]);
      let missing = 0;

      for (let r = 1; r < lRows.length; r++) {
        const row = lRows[r];
        const dialogue = clean_(row[5]);
        if (row[0] !== videoId || !dialogue || row[7]) continue;
        const speaker = clean_(row[3]);
        const voice = voices[speaker];
        if (!voice) { missing++; report.push(videoId + ' line ' + row[1] + ': no voice set for ' + speaker + ' in the Cast tab.'); continue; }
        if (Date.now() - started > 270000) { stoppedEarly = true; missing++; break; }

        ss.toast(videoId + ' line ' + row[1] + ' (' + speaker + ')...', 'Voicing', 30);
        const audio = callTts_(settings, dialogue, clean_(row[4]), voice);
        const name = videoId + '_L' + row[1] + '_' + speaker + '.wav';
        const old = folder.getFilesByName(name);
        while (old.hasNext()) old.next().setTrashed(true);
        folder.createFile(Utilities.newBlob(audio.bytes, 'audio/wav', name));
        lines.getRange(r + 1, 8, 1, 2).setValues([[name, Math.round(audio.seconds * 100) / 100]]);
        lRows[r][7] = name;
        made++;
        Utilities.sleep(1500);
      }

      if (!missing) {
        videos.getRange(vr + 1, 8).setValue('Voiced');
        report.push(videoId + ': all lines voiced, Status set to Voiced.');
      }
    }

    if (stoppedEarly) report.push('Stopped early to stay inside the Apps Script time limit. Run "4. Voice lines" again to continue.');
    SpreadsheetApp.flush();
    ui.alert('Voice lines', made + ' audio file(s) saved.\n\n' + report.join('\n'), ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Voice lines failed', String(err.message || err) + '\n\nLines already saved are kept. Run it again to continue.', ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

/* =========================== 5. Check voices =========================== */

/**
 * Sends each voiced line that has no verdict yet (Lines H filled, J empty) to Gemini as audio and asks it
 * to act as a voice director: transcript, accent, heard emotion, and 1-5 scores against the style note.
 * Writes "PASS ..." or "REDO ..." in Lines J. To re-check a line, clear its J cell.
 */
function checkVoices() {
  const ui = SpreadsheetApp.getUi();
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(1000)) { ui.alert('Another Nine to Fiveish step is already running. Try again in a minute.'); return; }
  const started = Date.now();
  try {
    const ss = SpreadsheetApp.getActive();
    const settings = getSettings_();
    const lines = ss.getSheetByName(TAB.LINES);
    if (lines.getMaxColumns() < 10) lines.insertColumnsAfter(lines.getMaxColumns(), 10 - lines.getMaxColumns());
    if (!lines.getRange(1, 10).getValue()) lines.getRange(1, 10).setValue('Voice check');
    const lRows = lines.getRange(1, 1, lines.getLastRow(), 10).getValues();
    const vRows = ss.getSheetByName(TAB.VIDEOS).getDataRange().getValues();
    const videoInfo = {};
    vRows.slice(1).forEach(function (r) { if (r[0]) videoInfo[r[0]] = { title: r[2], hook: r[4], link: r[13] }; });
    const castRows = ss.getSheetByName(TAB.CAST).getDataRange().getValues().slice(1);
    const personality = {};
    castRows.forEach(function (r) { if (r[0]) personality[clean_(r[0])] = clean_(r[3]); });

    let checked = 0, passed = 0, stoppedEarly = false;
    const redo = [];
    const folders = {};
    for (let r = 1; r < lRows.length; r++) {
      const row = lRows[r];
      const videoId = row[0], fileName = clean_(row[7]);
      if (!videoId || !fileName || clean_(row[9])) continue;
      if (Date.now() - started > 150000) { stoppedEarly = true; break; }

      if (!folders[videoId]) folders[videoId] = getVideoFolder_(settings, videoId, (videoInfo[videoId] || {}).link);
      const files = folders[videoId].getFilesByName(fileName);
      if (!files.hasNext()) { lines.getRange(r + 1, 10).setValue('MISSING FILE ' + fileName); continue; }
      const blob = files.next().getBlob();

      ss.toast(videoId + ' line ' + row[1] + '...', 'Checking voices', 30);
      const script = lRows.filter(function (x) { return x[0] === videoId; }).map(function (x) {
        return x[1] + '. ' + x[3] + (x[5] ? ': "' + x[5] + '"' : ' (caption only): "' + x[6] + '"') + ' [' + x[4] + ']';
      }).join('\n');
      const verdict = judgeVoice_(settings, blob, {
        speaker: clean_(row[3]), who: personality[clean_(row[3])] || '', style: clean_(row[4]),
        dialogue: clean_(row[5]), lineNo: row[1], info: videoInfo[videoId] || {}, script: script
      }, started + 300000);

      const ok = verdict.wordsMatch && !clean_(verdict.extraSpokenText) && verdict.tagOk !== false &&
        num_(verdict.deliveryScore) >= 4 && num_(verdict.naturalness) >= 4 && verdict.accentOk !== false;
      const text = (ok ? 'PASS' : 'REDO') +
        ' | delivery ' + num_(verdict.deliveryScore) + '/5, natural ' + num_(verdict.naturalness) + '/5' +
        ' | heard: ' + clean_(verdict.heardEmotion) +
        ' | accent: ' + clean_(verdict.accent) +
        ' | words: ' + (verdict.wordsMatch ? 'OK' : 'MISMATCH "' + clean_(verdict.transcript) + '"') +
        (clean_(verdict.extraSpokenText) ? ' | extra spoken: "' + clean_(verdict.extraSpokenText) + '"' : '') +
        (verdict.tagOk === false ? ' | tag not heard as a sound' : '') +
        (clean_(verdict.issues) ? ' | issues: ' + clean_(verdict.issues) : '') +
        (ok ? '' : ' | try style: "' + clean_(verdict.suggestedStyle) + '"') +
        ' | judged by ' + verdict.model;
      lines.getRange(r + 1, 10).setValue(text);
      SpreadsheetApp.flush();                 // save now: a later timeout must not lose this verdict
      lRows[r][9] = text;
      checked++;
      if (ok) passed++; else redo.push(videoId + ' line ' + row[1]);
      Utilities.sleep(1500);
    }

    SpreadsheetApp.flush();
    const msg = checked
      ? checked + ' line(s) checked: ' + passed + ' PASS, ' + redo.length + ' REDO.' + (redo.length ? '\nREDO: ' + redo.join(', ') : '')
      : 'No new audio to check. (Lines need an Audio file and an empty Voice check cell.)';
    ui.alert('Check voices', msg + (stoppedEarly ? '\n\nStopped early for the time limit. Run it again to continue.' : ''), ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Check voices failed', String(err.message || err), ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

/** Asks Gemini (TEXT_MODEL, then TEXT_MODEL_FALLBACK) to listen to one clip and return a JSON verdict. */
function judgeVoice_(settings, blob, c, deadline) {
  const prompt = [
    'You are an experienced voice director for "Nine to Fiveish", a short animated office comedy for',
    'English-speaking adults. Listen carefully to the attached audio clip of ONE line and judge it honestly.',
    'Be strict: a 5 means a professional voice actor could not do much better.',
    '',
    'VIDEO: ' + (c.info.title || '') + ' (hook: "' + (c.info.hook || '') + '")',
    'FULL SCRIPT (number. speaker: line [delivery note]):',
    c.script,
    '',
    'THIS CLIP is line ' + c.lineNo + ', spoken by ' + c.speaker + '. ' + c.who,
    'Intended words, exactly: "' + c.dialogue + '"',
    'Anything in angle brackets, like <chuckle> or <sigh>, must be heard as that sound, never said as a word.',
    'Intended delivery: "' + c.style + '". Intended accent: neutral General American English.',
    '',
    'Return:',
    '- transcript: exactly what you hear, words only.',
    '- wordsMatch: true if the spoken words match the intended words (ignore the tag and small punctuation).',
    '- extraSpokenText: any spoken words that are not in the intended line (for example a stage direction), else "".',
    '- tagOk: true if the bracketed sound is clearly heard as a sound, or the line has no tag; false otherwise.',
    '- accent: the accent you hear, in a few words. accentOk: true if it is General American.',
    '- heardEmotion: the emotion and tone you actually hear, in a few words.',
    '- deliveryScore 1-5: how well the delivery matches the intended delivery AND serves the joke in the script.',
    '- naturalness 1-5: how human it sounds (5 = no robotic rhythm, odd stress or glitches).',
    '- issues: the specific problem you hear (which word, pause or sound), in one short sentence, or "" if none.',
    '- suggestedStyle: if either score is below 4, a NEW delivery note (different from the current one) of a few',
    '  words that would fix the problem you named; otherwise repeat the current note.',
    'Score the performance, not the writing: a line that is delivered well gets a high score even if it is plain.'
  ].join('\n');
  const schema = {
    type: 'OBJECT',
    properties: {
      transcript: { type: 'STRING' }, wordsMatch: { type: 'BOOLEAN' }, extraSpokenText: { type: 'STRING' },
      tagOk: { type: 'BOOLEAN' }, accent: { type: 'STRING' }, accentOk: { type: 'BOOLEAN' },
      heardEmotion: { type: 'STRING' }, deliveryScore: { type: 'INTEGER' }, naturalness: { type: 'INTEGER' },
      issues: { type: 'STRING' }, suggestedStyle: { type: 'STRING' }
    },
    required: ['transcript', 'wordsMatch', 'extraSpokenText', 'tagOk', 'accent', 'accentOk', 'heardEmotion',
      'deliveryScore', 'naturalness', 'issues', 'suggestedStyle']
  };
  const body = {
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: 'audio/wav', data: Utilities.base64Encode(blob.getBytes()) } },
      { text: prompt }
    ] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: schema }
  };

  // A fast audio model first; the big text model can take minutes on audio and hit the 6-minute limit.
  const models = [settings.AUDIO_CHECK_MODEL || 'gemini-3.8-flash', settings.AUDIO_CHECK_FALLBACK || 'gemini-3.5-flash-lite']
    .filter(function (m, i, all) { return m && all.indexOf(m) === i; });
  let last = '';
  const noThinking = {};
  for (let i = 0; i < models.length; i++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(models[i]) + ':generateContent';
    if (Date.now() > deadline) { last += ' | stopped: time limit'; break; }
    if (/^gemini-3/.test(models[i]) && !noThinking[models[i]]) body.generationConfig.thinkingConfig = { thinkingLevel: 'low' };
    else delete body.generationConfig.thinkingConfig;
    const t0 = Date.now();
    const res = postJson_(url, body, [5000]);
    console.log('Voice check ' + c.lineNo + ' via ' + models[i] + ': HTTP ' + res.code + ' in ' + Math.round((Date.now() - t0) / 1000) + ' s');
    if (res.code === 400 && body.generationConfig.thinkingConfig) {
      noThinking[models[i]] = true;                        // model refused the thinking setting: retry once without it
      i--;
      continue;
    }
    if (res.code !== 200) { last = models[i] + ' error ' + res.code + ': ' + res.text.slice(0, 300); continue; }
    const data = JSON.parse(res.text);
    const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
    const reply = parts.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('').trim()
      .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { const v = JSON.parse(reply); v.model = models[i]; return v; }
    catch (e) { last = models[i] + ' gave unreadable JSON: ' + reply.slice(0, 200); }
  }
  throw new Error('Could not get a voice verdict.\n' + last);
}

/** Character -> Gemini voice name from the Cast tab (skips "To audition", "None" and blanks). */
function getVoices_() {
  const rows = SpreadsheetApp.getActive().getSheetByName(TAB.CAST).getDataRange().getValues().slice(1);
  const out = {};
  rows.forEach(function (r) {
    const v = clean_(r[1]);
    if (r[0] && v && !/^(to audition|none)/i.test(v)) out[clean_(r[0])] = v;
  });
  return out;
}

/** The video's Drive folder: from the Videos tab link, otherwise Videos/<ID> under the root folder. */
function getVideoFolder_(settings, videoId, link) {
  const m = String(link || '').match(/folders\/([a-zA-Z0-9_-]+)/);
  if (m) { try { return DriveApp.getFolderById(m[1]); } catch (e) { /* fall through */ } }
  const root = getRootFolder_(settings);
  if (!root) throw new Error('No Drive folder for ' + videoId + ' and DRIVE_ROOT_FOLDER in Settings is not a folder link.');
  return getOrCreateFolder_(getOrCreateFolder_(root, 'Videos'), videoId);
}

/**
 * One line of speech from Gemini TTS. Sends the dialogue as the exact transcript (tags inline)
 * and the delivery in speech_metadata.style, as the Gemini 3.8 TTS docs describe. If the model
 * rejects that request shape (error 400), retries once with the older shape
 * (prebuiltVoiceConfig + a spoken-style prefix). Returns { bytes: WAV byte array, seconds }.
 */
function callTts_(settings, dialogue, style, voice) {
  const model = settings.TTS_MODEL || 'gemini-3.8-flash-tts';
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const part = { text: dialogue };
  if (style) part.speech_metadata = { style: style };
  const modern = {
    contents: [{ role: 'user', parts: [part] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: voice } } }
  };
  const legacy = {
    contents: [{ role: 'user', parts: [{ text: (style ? 'Say in a ' + style + ' way: ' : '') + dialogue }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }
  };

  let res = postTts_(url, modern);
  if (res.code === 400) res = postTts_(url, legacy);
  if (res.code !== 200) {
    throw new Error('Gemini TTS returned error ' + res.code + ' for voice "' + voice + '" on model "' + model + '":\n' + res.text.slice(0, 600));
  }

  const data = JSON.parse(res.text);
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const audioPart = parts.filter(function (p) { return p.inlineData && p.inlineData.data; })[0];
  if (!audioPart) throw new Error('Gemini TTS sent no audio for: "' + dialogue + '"\n' + res.text.slice(0, 400));
  const raw = Utilities.base64Decode(audioPart.inlineData.data);
  const rateMatch = String(audioPart.inlineData.mimeType || '').match(/rate=(\d+)/);
  return toWav_(raw, rateMatch ? parseInt(rateMatch[1], 10) : 24000);
}

/** POST with retries for busy (503/500) and rate limits (429). */
function postTts_(url, body) {
  return postJson_(url, body, [10000, 30000, 60000]);
}

function postJson_(url, body, waits) {
  let code, text;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': getApiKey_() },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    code = res.getResponseCode();
    text = res.getContentText();
    if (code === 200 || [429, 500, 503].indexOf(code) < 0 || attempt === waits.length) break;
    Utilities.sleep(waits[attempt]);
  }
  return { code: code, text: text };
}

/**
 * Returns a WAV file and its length. Accepts either a WAV the API already wrapped (starts with "RIFF")
 * or raw 16-bit mono PCM, which gets a WAV header added.
 */
function toWav_(raw, defaultRate) {
  const u = function (i) { return raw[i] & 0xff; };
  const u32 = function (i) { return (u(i) | (u(i + 1) << 8) | (u(i + 2) << 16) | (u(i + 3) << 24)) >>> 0; };
  const tag = function (i) { return String.fromCharCode(u(i), u(i + 1), u(i + 2), u(i + 3)); };

  if (raw.length > 12 && tag(0) === 'RIFF' && tag(8) === 'WAVE') {
    let rate = defaultRate, channels = 1, bits = 16, dataLen = raw.length - 44;
    let i = 12;
    while (i + 8 <= raw.length) {
      const id = tag(i), size = u32(i + 4);
      if (id === 'fmt ') { channels = u(i + 10) | (u(i + 11) << 8); rate = u32(i + 12); bits = u(i + 22) | (u(i + 23) << 8); }
      if (id === 'data') { dataLen = Math.min(size, raw.length - i - 8); break; }
      i += 8 + size + (size % 2);
    }
    return { bytes: raw, seconds: dataLen / (rate * channels * bits / 8) };
  }

  const rate = defaultRate, dataLen = raw.length;
  const header = [];
  const str = function (t) { for (let k = 0; k < 4; k++) header.push(t.charCodeAt(k)); };
  const int32 = function (n) { header.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff); };
  const int16 = function (n) { header.push(n & 0xff, (n >> 8) & 0xff); };
  str('RIFF'); int32(36 + dataLen); str('WAVE');
  str('fmt '); int32(16); int16(1); int16(1); int32(rate); int32(rate * 2); int16(2); int16(16);
  str('data'); int32(dataLen);
  const signed = header.map(function (b) { return b > 127 ? b - 256 : b; });
  return { bytes: signed.concat(Array.prototype.slice.call(raw)), seconds: dataLen / (rate * 2) };
}

/**
 * Puts the video on the Calendar. Event ideas go to the date named in their tie-in;
 * other ideas take the earliest open slot from today on, preferring a matching pillar
 * and leaving optional Saturday "Flex slot" rows until last. Returns the date as yyyy-MM-dd.
 */
function assignCalendarSlot_(videoId, ideaRow) {
  const ss = SpreadsheetApp.getActive();
  const tz = ss.getSpreadsheetTimeZone();
  const sheet = ss.getSheetByName(TAB.CALENDAR);
  const rows = sheet.getDataRange().getValues();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const tieIn = String(ideaRow[6] || '');
  const pillar = ideaRow[2];

  const open = [];
  for (let r = 1; r < rows.length; r++) {
    const d = toDate_(rows[r][0]);
    if (!d || d < today || rows[r][4]) continue;
    open.push({ r: r, d: d, label: Utilities.formatDate(d, tz, 'EEE d MMM yyyy'), theme: String(rows[r][2] || ''), pillar: rows[r][3] });
  }

  let pick = null;
  if (tieIn) pick = open.filter(function (o) { return tieIn.indexOf(o.label) >= 0; })[0] || null;
  if (!pick) {
    const normal = open.filter(function (o) { return o.theme !== 'Flex slot' && !(o.pillar === 'Moments and events' && o.theme); });
    pick = normal.filter(function (o) { return o.pillar === pillar; })[0] || normal[0] || open[0] || null;
  }
  if (!pick) return '';

  sheet.getRange(pick.r + 1, 5, 1, 3).setValues([[videoId, 'In production', 'In production']]);
  return Utilities.formatDate(pick.d, tz, 'yyyy-MM-dd');
}

/* ============================= Readers ============================= */

function getSettings_() {
  const rows = SpreadsheetApp.getActive().getSheetByName(TAB.SETTINGS).getDataRange().getValues();
  const out = {};
  rows.slice(1).forEach(function (r) { if (r[0]) out[String(r[0]).trim()] = String(r[1]).trim(); });
  return out;
}

function getCast_() {
  const rows = SpreadsheetApp.getActive().getSheetByName(TAB.CAST).getDataRange().getValues().slice(1);
  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    const tags = r[2] ? ' Go-to tags: ' + r[2] + '.' : '';
    const phrase = r[4] ? ' Catchphrase (use rarely): "' + r[4] + '".' : '';
    return '- ' + r[0] + ': ' + r[3] + tags + phrase;
  }).join('\n');
}

/** Calendar event dates in the next N days that have no video and no New/Picked/Used idea yet. */
function getOpenDates_(days) {
  const ss = SpreadsheetApp.getActive();
  const tz = ss.getSpreadsheetTimeZone();
  const rows = ss.getSheetByName(TAB.CALENDAR).getDataRange().getValues().slice(1);
  const ideas = ss.getSheetByName(TAB.IDEAS).getDataRange().getValues().slice(1);
  const takenTieIns = ideas
    .filter(function (r) { return ['New', 'Picked', 'Used'].indexOf(r[7]) >= 0 && r[6]; })
    .map(function (r) { return String(r[6]); }).join(' | ');

  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime() + days * 864e5);

  return rows.filter(function (r) {
    const theme = String(r[2] || '').trim();
    const d = toDate_(r[0]);
    if (!theme || theme === 'Flex slot' || r[4] || !d || d < start || d > end) return false;
    return takenTieIns.indexOf(Utilities.formatDate(d, tz, 'EEE d MMM yyyy')) < 0;
  }).map(function (r) {
    return '- ' + Utilities.formatDate(toDate_(r[0]), tz, 'EEE d MMM yyyy') + ': ' + r[2];
  }).join('\n');
}

function getRecentHooks_(limit) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(TAB.IDEAS);
  const last = sheet.getLastRow();
  if (last < 2) return '';
  return sheet.getRange(2, 4, last - 1, 1).getValues()
    .filter(function (r) { return r[0]; }).slice(-limit)
    .map(function (r) { return '- ' + r[0]; }).join('\n');
}

function getColumnValues_(tabName, col) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(tabName);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, col, last - 1, 1).getValues().map(function (r) { return r[0]; });
}

function getRootFolder_(settings) {
  const link = settings.DRIVE_ROOT_FOLDER || '';
  const m = link.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (!m) return null;
  try { return DriveApp.getFolderById(m[1]); } catch (e) { return null; }
}

/* ============================= Helpers ============================= */

function nextNumber_(sheet, col, prefix) {
  const last = sheet.getLastRow();
  if (last < 2) return 1;
  const re = new RegExp('^' + prefix + '-(\\d+)$');
  let max = 0;
  sheet.getRange(2, col, last - 1, 1).getValues().forEach(function (r) {
    const m = String(r[0]).match(re);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  return max + 1;
}

function appendRows_(tabName, rows) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(tabName);
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function getOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/** Keeps only allowed expression tags, and only the first one in a line. */
function fixTags_(text) {
  let seen = false;
  return text.replace(/<([^<>]{1,30})>/g, function (all, name) {
    const tag = name.trim().toLowerCase();
    if (ALLOWED_TAGS.indexOf(tag) < 0 || seen) return '';
    seen = true;
    return '<' + tag + '>';
  }).replace(/\s{2,}/g, ' ').trim();
}

function wordCount_(text) {
  const t = String(text || '').replace(/<[^<>]*>/g, ' ').trim();
  return t ? t.split(/\s+/).length : 0;
}

function toDate_(v) {
  if (v instanceof Date) return v;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

function num_(v) {
  const n = parseInt(v, 10);
  return isNaN(n) ? 0 : n;
}

function clean_(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

/* ============================== Gemini ============================== */

function getApiKey_() {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY is missing. Add it in Apps Script > Project Settings > Script properties.');
  return key;
}

/** Tries TEXT_MODEL, then TEXT_MODEL_FALLBACK if the first stays busy. */
function callTextModel_(settings, prompt, schema, temperature) {
  const models = [settings.TEXT_MODEL, settings.TEXT_MODEL_FALLBACK]
    .filter(function (m, i, all) { return m && all.indexOf(m) === i; });
  if (!models.length) models.push('gemini-3.8-flash');

  let lastErr;
  for (let i = 0; i < models.length; i++) {
    try {
      if (i > 0) SpreadsheetApp.getActive().toast(models[i - 1] + ' is busy, trying ' + models[i] + '...', 'Nine to Fiveish', 30);
      return callGeminiJson_(models[i], prompt, schema, temperature);
    } catch (err) {
      lastErr = err;
      if (!err.retryable) throw err;
    }
  }
  throw lastErr;
}

/** Calls Gemini and returns the reply parsed as JSON. Retries busy or rate-limited models. */
function callGeminiJson_(model, prompt, schema, temperature) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: temperature, responseMimeType: 'application/json', responseSchema: schema }
  };

  const waits = [5000, 15000, 30000];
  let code, text;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': getApiKey_() },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    code = res.getResponseCode();
    text = res.getContentText();
    if (code === 200 || [429, 500, 503].indexOf(code) < 0 || attempt === waits.length) break;
    Utilities.sleep(waits[attempt]);
  }

  if (code !== 200) {
    const err = new Error('Gemini returned error ' + code + ' for model "' + model + '":\n' + text.slice(0, 600));
    err.retryable = [429, 500, 503].indexOf(code) >= 0;
    throw err;
  }

  const data = JSON.parse(text);
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const reply = parts.map(function (p) { return p.text || ''; }).join('').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(reply);
  } catch (e) {
    throw new Error('Could not read Gemini\'s reply as JSON:\n' + reply.slice(0, 600));
  }
}