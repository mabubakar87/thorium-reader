// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Drop-in replacement for the subset of window.speechSynthesis used by readaloud.ts,
// backed by Kokoro (neural TTS, local HTTP server) with per-utterance fallback to Web Speech.
//
// Audio is requested from the host (webview -> host -> main, see main/tts/kokoro.ts),
// played via an <audio> element, and word boundaries are estimated from character position
// so the existing word-highlight logic keeps working (approximate timing, not phoneme-exact).

import { ipcRenderer } from "electron";

import {
    IEventPayload_R2_EVENT_TTS_KOKORO_REQ, IEventPayload_R2_EVENT_TTS_KOKORO_RES, R2_EVENT_TTS_KOKORO_REQ,
    R2_EVENT_TTS_KOKORO_RES,
} from "../../common/events";
import { ReadiumElectronWebviewWindow } from "./state";

const win = global.window as ReadiumElectronWebviewWindow;

interface IPendingReq {
    utt: SpeechSynthesisUtterance;
    token: number;
    rate: number;
    voice: string;
}

const _pending = new Map<number, IPendingReq>();
let _reqSeq = 0;
// bumped on every cancel(): responses/ended events from an older token are ignored
let _token = 0;

let _audio: HTMLAudioElement | undefined;
let _rafId: number | undefined;

// same utterance replayed (pause/resume) at the same rate: reuse audio, no second request
const _cache = new WeakMap<SpeechSynthesisUtterance, { rate: number; voice: string; wavBase64: string }>();

// Kokoro voice chosen in the TTS dropdown ("kokoro:<id>" voiceURI, see kokoroVoices.ts).
// undefined = a Windows/OS voice is selected -> use Web Speech.
// No selection at all -> Kokoro default af_heart.
const KOKORO_DEFAULT_VOICE = "af_heart";
function kokoroVoiceFor(): string | undefined {
    const voices = win.READIUM2.ttsVoices || [];
    if (voices.length === 0) {
        return KOKORO_DEFAULT_VOICE;
    }
    const kokoro = voices.find((v) => !!v.voiceURI && v.voiceURI.startsWith("kokoro:"));
    return kokoro ? kokoro.voiceURI.substring("kokoro:".length) : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const setR2Flag = (utt: SpeechSynthesisUtterance, key: string, val: any) => { (utt as any)[key] = val; };

function isKokoroLang(utt: SpeechSynthesisUtterance): boolean {
    // Kokoro voices here are English-only; other languages stay on Web Speech
    return !utt.lang || utt.lang.toLowerCase().startsWith("en");
}

function speakSystem(utt: SpeechSynthesisUtterance) {
    setR2Flag(utt, "r2_engine", "system");
    win.speechSynthesis.speak(utt);
}

function fireBoundary(utt: SpeechSynthesisUtterance, charIndex: number, charLength: number) {
    if (utt.onboundary) {
        utt.onboundary({ name: "word", charIndex, charLength } as unknown as SpeechSynthesisEvent);
    }
}

function fireEnd(utt: SpeechSynthesisUtterance) {
    if (utt.onend) {
        utt.onend({} as SpeechSynthesisEvent);
    }
}

function stopAudio() {
    if (_rafId !== undefined) {
        win.cancelAnimationFrame(_rafId);
        _rafId = undefined;
    }
    if (_audio) {
        _audio.onended = null;
        _audio.onerror = null;
        _audio.pause();
        _audio.removeAttribute("src");
        _audio.load();
        _audio = undefined;
    }
}

function playWav(utt: SpeechSynthesisUtterance, wavBase64: string, token: number) {
    const audio = new Audio(`data:audio/wav;base64,${wavBase64}`);
    _audio = audio;

    // word start offsets (char index) -> estimated time as fraction of total chars
    const text = utt.text;
    const words: Array<{ charIndex: number; charLength: number; frac: number }> = [];
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        words.push({ charIndex: m.index, charLength: m[0].length, frac: m.index / Math.max(1, text.length) });
    }
    let nextWord = 0;

    const tick = () => {
        if (_audio !== audio || token !== _token) {
            return;
        }
        const d = audio.duration;
        if (d > 0 && isFinite(d)) {
            while (nextWord < words.length && audio.currentTime >= words[nextWord].frac * d) {
                const w = words[nextWord];
                fireBoundary(utt, w.charIndex, w.charLength);
                nextWord++;
            }
        }
        _rafId = win.requestAnimationFrame(tick);
    };

    audio.onended = () => {
        if (_audio !== audio || token !== _token) {
            return;
        }
        stopAudio();
        fireEnd(utt);
    };
    audio.onerror = () => {
        if (_audio !== audio || token !== _token) {
            return;
        }
        stopAudio();
        speakSystem(utt); // could not decode: fall back for this utterance
    };

    audio.play().then(() => {
        if (_audio === audio && token === _token) {
            _rafId = win.requestAnimationFrame(tick);
        }
    }).catch(() => {
        if (_audio === audio && token === _token) {
            stopAudio();
            speakSystem(utt);
        }
    });
}

function playOrFallback(utt: SpeechSynthesisUtterance, rate: number, voice: string, token: number, wavBase64: string | undefined) {
    if (token !== _token) {
        return; // cancelled while waiting
    }
    if (!wavBase64) {
        speakSystem(utt);
        return;
    }
    _cache.set(utt, { rate, voice, wavBase64 });
    setR2Flag(utt, "r2_engine", "kokoro");
    playWav(utt, wavBase64, token);
}

ipcRenderer.on(R2_EVENT_TTS_KOKORO_RES, (_event: unknown, res: IEventPayload_R2_EVENT_TTS_KOKORO_RES) => {
    const req = _pending.get(res.reqId);
    if (!req) {
        return;
    }
    _pending.delete(res.reqId);
    if (res.error) {
        console.log("Kokoro TTS unavailable, using system voice:", res.error);
        if (req.token === _token) {
            speakSystem(req.utt);
        }
        return;
    }
    playOrFallback(req.utt, req.rate, req.voice, req.token, res.wavBase64);
});

function kokoroSpeak(utt: SpeechSynthesisUtterance) {
    if (!isKokoroLang(utt)) {
        speakSystem(utt);
        return;
    }
    const rate = utt.rate || 1;
    const voice = kokoroVoiceFor();
    if (!voice) {
        speakSystem(utt);
        return;
    }
    const token = _token;

    const cached = _cache.get(utt);
    if (cached && cached.rate === rate && cached.voice === voice) {
        playOrFallback(utt, rate, voice, token, cached.wavBase64);
        return;
    }

    const reqId = ++_reqSeq;
    _pending.set(reqId, { utt, token, rate, voice });
    const payload: IEventPayload_R2_EVENT_TTS_KOKORO_REQ = { reqId, text: utt.text, speed: rate, voice };
    ipcRenderer.sendToHost(R2_EVENT_TTS_KOKORO_REQ, payload);
}

function kokoroCancel() {
    _token++;
    _pending.clear();
    stopAudio();
    win.speechSynthesis.cancel();
}

// Same shape as window.speechSynthesis for what readaloud.ts uses.
export const speechApi = {
    get speaking(): boolean {
        return !!_audio || win.speechSynthesis.speaking;
    },
    get pending(): boolean {
        return _pending.size > 0 || win.speechSynthesis.pending;
    },
    get paused(): boolean {
        return win.speechSynthesis.paused;
    },
    speak(utt: SpeechSynthesisUtterance) {
        kokoroSpeak(utt);
    },
    cancel() {
        kokoroCancel();
    },
};
