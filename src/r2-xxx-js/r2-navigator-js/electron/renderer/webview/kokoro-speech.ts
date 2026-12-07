// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Drop-in replacement for the subset of window.speechSynthesis used by readaloud.ts,
// backed by Kokoro (neural TTS, in-process in main) with per-utterance fallback to Web Speech.
//
// Audio is requested from the host (webview -> host -> main, see main/tts/kokoro.ts),
// played via an <audio> element, and word boundaries are estimated from character position
// so the existing word-highlight logic keeps working (approximate timing, not phoneme-exact).
//
// Prefetch: readaloud.ts asks for the next queue item while the current one plays, so the
// synthesis latency of one sentence is hidden behind the playback of the previous one.

import { ipcRenderer } from "electron";

import {
    IEventPayload_R2_EVENT_TTS_KOKORO_REQ, IEventPayload_R2_EVENT_TTS_KOKORO_RES, R2_EVENT_TTS_KOKORO_REQ,
    R2_EVENT_TTS_KOKORO_RES,
} from "../../common/events";
import { ReadiumElectronWebviewWindow } from "./state";

const win = global.window as ReadiumElectronWebviewWindow;

interface IPendingReq {
    utt: SpeechSynthesisUtterance | undefined; // undefined = prefetch only
    token: number;
    key: string;
}

const _pending = new Map<number, IPendingReq>();
const _inflight = new Map<string, number>(); // cache key -> reqId
let _reqSeq = 0;
// bumped on every cancel(): responses/ended events from an older token are ignored
let _token = 0;

let _audio: HTMLAudioElement | undefined;
let _rafId: number | undefined;

// synthesized WAV (base64) by "voice|rate|text" key: pause/resume and prefetch hits reuse it
const CACHE_MAX = 150; // ~300 KB per sentence: keeps several voices' worth of recently read sentences
const _cache = new Map<string, string>();

function cacheKey(voice: string, rate: number, text: string): string {
    return `${voice}|${rate}|${text}`;
}

function cacheSet(key: string, wavBase64: string) {
    _cache.delete(key);
    _cache.set(key, wavBase64);
    if (_cache.size > CACHE_MAX) {
        const oldest = _cache.keys().next().value;
        if (oldest !== undefined) {
            _cache.delete(oldest);
        }
    }
}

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

// same rate readaloud.ts gives utterances (ttsPlaybackRate, default 1)
function currentRate(): number {
    const r = win.READIUM2.ttsPlaybackRate;
    return r >= 0.1 && r <= 10 ? r : 1;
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

ipcRenderer.on(R2_EVENT_TTS_KOKORO_RES, (_event: unknown, res: IEventPayload_R2_EVENT_TTS_KOKORO_RES) => {
    const req = _pending.get(res.reqId);
    if (!req) {
        return;
    }
    _pending.delete(res.reqId);
    if (_inflight.get(req.key) === res.reqId) {
        _inflight.delete(req.key);
    }
    if (res.error) {
        console.log("Kokoro TTS unavailable, using system voice:", res.error);
        if (req.utt && req.token === _token) {
            speakSystem(req.utt);
        }
        return;
    }
    if (!res.wavBase64) {
        return;
    }
    cacheSet(req.key, res.wavBase64);
    if (req.utt && req.token === _token) {
        setR2Flag(req.utt, "r2_engine", "kokoro");
        playWav(req.utt, res.wavBase64, req.token);
    }
});

function requestSynthesis(text: string, rate: number, voice: string, key: string, utt: SpeechSynthesisUtterance | undefined) {
    const reqId = ++_reqSeq;
    _pending.set(reqId, { utt, token: _token, key });
    _inflight.set(key, reqId);
    const payload: IEventPayload_R2_EVENT_TTS_KOKORO_REQ = { reqId, text, speed: rate, voice };
    ipcRenderer.sendToHost(R2_EVENT_TTS_KOKORO_REQ, payload);
}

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
    const key = cacheKey(voice, rate, utt.text);

    const cached = _cache.get(key);
    if (cached) {
        setR2Flag(utt, "r2_engine", "kokoro");
        playWav(utt, cached, _token);
        return;
    }

    const inflightId = _inflight.get(key);
    if (inflightId !== undefined) {
        // a prefetch for this exact text is already running: attach to it instead of asking twice
        const req = _pending.get(inflightId);
        if (req) {
            req.utt = utt;
            req.token = _token;
            return;
        }
    }
    requestSynthesis(utt.text, rate, voice, key, utt);
}

// Called by readaloud.ts for the next queue item while the current one plays.
function kokoroPrefetch(text: string) {
    if (!text || !text.trim()) {
        return;
    }
    const voice = kokoroVoiceFor();
    if (!voice) {
        return; // Windows voice selected: nothing to prefetch
    }
    const rate = currentRate();
    const key = cacheKey(voice, rate, text);
    if (_cache.has(key) || _inflight.has(key)) {
        return;
    }
    requestSynthesis(text, rate, voice, key, undefined);
}

function kokoroCancel() {
    _token++;
    // in-flight prefetches keep running and still land in the cache; only the playing request is dropped
    for (const req of _pending.values()) {
        req.utt = undefined;
    }
    stopAudio();
    win.speechSynthesis.cancel();
}

// Same shape as window.speechSynthesis for what readaloud.ts uses, plus prefetch().
export const speechApi = {
    get speaking(): boolean {
        return !!_audio || win.speechSynthesis.speaking;
    },
    get pending(): boolean {
        for (const req of _pending.values()) {
            if (req.utt) {
                return true;
            }
        }
        return win.speechSynthesis.pending;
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
    prefetch(text: string) {
        kokoroPrefetch(text);
    },
};
