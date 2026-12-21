# Nine to Fiveish: AI Video Production Pipeline

An end-to-end automation that produces short animated comedy videos (YouTube Shorts and Instagram Reels) about office and work-from-home life. It goes from the first joke idea to a finished, captioned, sound-mixed vertical MP4. A Google Sheet acts as the control room. Google Apps Script and Gemini handle the writing, voices and quality checks, and a Python renderer in Google Colab assembles the final video.

<p align="center"><img src="images/sample-frame.jpg" width="300" alt="A scene from Nine to Fiveish"></p>
<p align="center"><i>A scene from the channel: Sam, her cat Biscuit and Mug, the deadpan coffee mug.</i></p>

## What the pipeline does

| Step | Tool | What happens |
|---|---|---|
| 1. Generate ideas | Apps Script + Gemini | Writes a batch of new joke ideas against a humour checklist, self-scores each one, and avoids repeating recent ideas. Event-based ideas are matched to open dates on the content calendar. |
| 2. Pick | Editor | The best ideas are marked *Picked*. Weak ones are rejected with a note. |
| 3. Write scripts | Apps Script + Gemini | Turns each picked idea into a full script: dialogue lines with delivery notes, scene-by-scene image prompts, camera motion, sound-effect cues, and the YouTube and Instagram titles, captions and hashtags. Automatic checks flag anything over the word, line-length or runtime limits. The video is placed in the next free calendar slot. |
| 4. Scene images | Gemini app + Apps Script | Images are made from the generated prompts and dropped into the video's Drive folder. **Name scene images** uses Gemini vision to work out which picture belongs to which scene and renames the files. |
| 5. Voice lines | Gemini text-to-speech | Voices every line in each character's voice, with expression tags such as `<sigh>` or `<chuckle>`. It saves the audio to Drive and logs the duration. |
| 6. Check voices | Gemini (audio) | Acts as a voice director. It listens to every clip, transcribes it, checks the words, accent and delivery against the script, and writes **PASS** or **REDO** with a suggested fix. |
| 7. Render | Python in Google Colab | Builds the finished 1080×1920 video and uploads it to Drive (details below). |
| 8. Publish | Manual | YouTube scheduling and the Instagram post are done by hand from the ready-made titles and captions. |

![The control-room Sheet and its custom menu](images/sheet-menu.png)
*The content calendar and the custom menu that runs each step.*

## The renderer (Colab)

`colab/nine_render.py` turns scene images and voice files into a finished short with no video editor:

- **Motion:** gentle zooms and pans on each still, so no frame ever looks frozen.
- **Smart captions:** every spoken line is captioned in the speaker's colour and timed to real pauses in the audio. Edge detection places each caption over the least busy part of the frame, away from faces and the app's on-screen buttons.
- **Sound effects made in code:** clicks, typing, whooshes, dings, alarm buzzes, a cat purr, crickets and a sad trombone, all synthesised, so there are no licensing issues.
- **Signature music:** a quiet marimba loop, also generated in code. It dips under speech, nearly mutes under sound effects and stops right before the punchline.
- **Broadcast-ready audio:** voice levels are evened out and the final mix is normalised to −14 LUFS, the level YouTube normalises playback to.
- **Before-and-after scenes:** an optional "before" image fades into the main image only where the two differ, for example a laptop screen changing.

## Quality control built in

AI does the heavy lifting, and the pipeline checks its own work at every stage:

- Ideas and scripts are scored against a research-based humour checklist and flagged when they fall short.
- Scripts are checked against format limits: a maximum spoken word count, 12 words or fewer per line, and a 35-second cap.
- Only valid voice-expression tags are kept, at most one per line.
- Every voice clip is graded by an AI voice director before rendering.
- An editor picks the ideas and approves scripts and images before anything is published.

![Ideas tab with self-scores and editor notes](images/ideas-tab.png)
*Ideas with AI self-scores and editor decisions.*

![Lines tab with automatic voice checks](images/voice-check.png)
*Every voiced line is graded automatically, with PASS or REDO and the reason.*

## Repository layout

```
apps-script/Code.gs            Sheet automation: ideas, scripts, image naming, voices, voice checks
colab/video_assembly.ipynb     Colab notebook: reads the Sheet, downloads files, renders, uploads
colab/nine_render.py           The renderer on its own, for easy reading
images/                        Screenshots used in this README
```

## Setup (short version)

1. Create a Google Sheet with the tabs **Calendar, Ideas, Videos, Lines, Scenes, Cast, Settings**, then paste `apps-script/Code.gs` into **Extensions → Apps Script**.
2. Add `GEMINI_API_KEY` under **Project Settings → Script Properties**.
3. In the **Settings** tab, set `DRIVE_ROOT_FOLDER` (a Drive folder link), the model names and the limits (`IDEAS_PER_BATCH`, `SCRIPTS_PER_RUN`, `MAX_SPOKEN_WORDS`, `MIN_IDEA_SCORE`).
4. In the **Cast** tab, describe each character and assign a Gemini voice.
5. Open `colab/video_assembly.ipynb` in Google Colab, paste your Sheet ID into step 1, and choose **Runtime → Run all**.

## Tech

Google Apps Script (JavaScript) · Google Sheets · Google Drive · Gemini API (text, vision, text-to-speech and audio understanding) · Python · Google Colab · OpenCV · NumPy · Pillow · FFmpeg

## Want something like this for your business?

I build automations like this for small businesses: content pipelines, reporting, CRM and inbox workflows. Book a free 20-minute call at **[opsanchorhq.com](https://opsanchorhq.com)**.
