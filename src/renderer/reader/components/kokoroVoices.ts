// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Kokoro (local neural TTS, see main/tts/kokoro.ts) voices, listed in the TTS voice dropdown
// next to the Windows/OS voices. Selecting one routes that language's speech to Kokoro.
// voiceURI carries the Kokoro voice id: "kokoro:<id>". The webview reads it back in kokoro-speech.ts.

import type { ReadiumSpeechVoice } from "@readium/speech";

export const KOKORO_VOICE_URI_PREFIX = "kokoro:";

interface IKokoroVoiceDef {
    id: string;
    name: string;
    lang: string; // BCP47, drives dropdown language + region grouping
}

// subset of the 54 Kokoro voices, English only (other languages need other Kokoro lang_codes)
const KOKORO_VOICES: IKokoroVoiceDef[] = [
    { id: "af_heart", name: "Heart", lang: "en-US" },
    { id: "af_bella", name: "Bella", lang: "en-US" },
    { id: "am_adam", name: "Adam", lang: "en-US" },
    { id: "bf_emma", name: "Emma", lang: "en-GB" },
    { id: "bf_isabella", name: "Isabella", lang: "en-GB" },
    { id: "bm_george", name: "George", lang: "en-GB" },
];

export function isKokoroVoiceURI(voiceURI: string | undefined): boolean {
    return !!voiceURI && voiceURI.startsWith(KOKORO_VOICE_URI_PREFIX);
}

export function kokoroReadiumVoices(): ReadiumSpeechVoice[] {
    return KOKORO_VOICES.map((def) => ({
        source: "kokoro",
        label: `Kokoro ${def.name} (${def.id})`,
        name: `Kokoro ${def.name}`,
        originalName: `Kokoro ${def.name}`,
        voiceURI: `${KOKORO_VOICE_URI_PREFIX}${def.id}`,
        language: def.lang,
        offlineAvailability: true,
        quality: "high",
    }) as unknown as ReadiumSpeechVoice);
}
