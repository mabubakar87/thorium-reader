// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Main-process bridge to a local Kokoro TTS server (VocalForge-2 serve.py, OpenAI-compatible).
// Lives in main because the reader webview cannot reliably fetch localhost (CORS / private-network rules).
//
// Env overrides:
//   THORIUM_TTS_ENGINE=system      disable Kokoro, always use Web Speech (speechSynthesis)
//   THORIUM_KOKORO_URL=...         default http://127.0.0.1:8969/v1/audio/speech
//   THORIUM_KOKORO_VOICE=...       forces one voice for all text (otherwise the webview's choice is used, default af_heart)

import { ipcMain } from "electron";
import { R2_EVENT_TTS_KOKORO_SYNTH } from "@r2-navigator-js/electron/common/events";

const DEFAULT_URL = "http://127.0.0.1:8969/v1/audio/speech";
const DEFAULT_VOICE = "af_heart";
const COOLDOWN_MS = 30000;

// after a network failure, skip Kokoro for a while so each sentence doesn't wait on a dead server
let downUntil = 0;

ipcMain.handle(R2_EVENT_TTS_KOKORO_SYNTH, async (_event, text: string, speed: number, voiceRequested: string): Promise<string> => {
    if (process.env.THORIUM_TTS_ENGINE === "system") {
        throw new Error("kokoro disabled");
    }
    if (Date.now() < downUntil) {
        throw new Error("kokoro unavailable (cooldown)");
    }

    const url = process.env.THORIUM_KOKORO_URL || DEFAULT_URL;
    const voice = process.env.THORIUM_KOKORO_VOICE || voiceRequested || DEFAULT_VOICE;
    const safeSpeed = Math.min(4, Math.max(0.25, Number.isFinite(speed) ? speed : 1));

    let res: Response;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                model: "kokoro-82m",
                input: text,
                voice,
                response_format: "wav",
                speed: safeSpeed,
            }),
        });
    } catch (err) {
        downUntil = Date.now() + COOLDOWN_MS;
        throw err;
    }
    if (!res.ok) {
        throw new Error(`kokoro HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.toString("base64");
});
