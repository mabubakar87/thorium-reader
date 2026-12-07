// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Kokoro synthesis worker. Runs in an Electron utilityProcess (spawned by main/tts/kokoro.ts),
// so ONNX inference and phonemization never block the main/UI process.
// Protocol (parentPort):
//   in:  { type: "init", cacheDir }                       once, before any synth
//        { type: "synth", id, text, speed, voice }
//        { type: "cancel", id }                               stops a running synth at the next chunk
//   out: { id, pcm, sampleRate } | { id, error }   pcm = 16-bit mono PCM (ArrayBuffer, transferred)

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const MODEL_DTYPE = "fp16"; // model_fp16.onnx (155.7 MB): closest to the VocalForge quality, and faster on CPU than q8 in tests
// fp16 sometimes overflows to NaN on certain sentences (silent/broken audio). Those chunks are redone with q8,
// which is loaded lazily, only when needed.
const FALLBACK_DTYPE = "q8";
const ONNX_THREADS = 4;
// Kokoro's context is ~510 tokens; longer input is silently truncated, so synthesize in chunks.
const MAX_CHUNK_CHARS = 300; // 319-char chunks were fine, a 498-char one was cut at ~25 s

type KokoroTTSInstance = {
    generate: (text: string, opts: { voice: string; speed: number }) => Promise<{ audio: Float32Array; sampling_rate: number }>;
};

interface IParentPort {
    on: (event: "message", cb: (e: { data: unknown }) => void) => void;
    postMessage: (msg: unknown, transfer?: ArrayBuffer[]) => void;
}
const parentPort = (process as unknown as { parentPort: IParentPort }).parentPort;

let cacheDir: string | undefined;
const cancelled = new Set<number>();
const ttsPromises = new Map<string, Promise<KokoroTTSInstance>>();

function loadModel(dtype: string): Promise<KokoroTTSInstance> {
    let p = ttsPromises.get(dtype);
    if (p === undefined) {
        p = (async () => {
            const transformers = await import("@huggingface/transformers");
            if (cacheDir) {
                transformers.env.cacheDir = cacheDir; // weights go to user data, not the app bundle
            }
            const { KokoroTTS } = await import("kokoro-js");
            const options = {
                dtype,
                device: "cpu",
                session_options: { intraOpNumThreads: ONNX_THREADS, interOpNumThreads: 1 },
            };
            return (await KokoroTTS.from_pretrained(MODEL_ID, options as Parameters<typeof KokoroTTS.from_pretrained>[1])) as unknown as KokoroTTSInstance;
        })().catch((err) => {
            ttsPromises.delete(dtype); // allow retry on next request
            throw err;
        });
        ttsPromises.set(dtype, p);
    }
    return p;
}

function hasNaN(audio: Float32Array): boolean {
    for (let i = 0; i < audio.length; i++) {
        if (Number.isNaN(audio[i])) {
            return true;
        }
    }
    return false;
}

// a single over-long sentence (no . ! ? for a long stretch) would be cut by Kokoro: split it at clauses, then words
function wrapLong(s: string): string[] {
    const pieces = s.split(/(?<=[,;:])\s+/).flatMap((p) => (p.length <= MAX_CHUNK_CHARS ? [p] : p.split(/\s+/)));
    const out: string[] = [];
    let cur = "";
    for (const p of pieces) {
        if (cur && (cur + " " + p).length > MAX_CHUNK_CHARS) {
            out.push(cur);
            cur = p;
        } else {
            cur = cur ? cur + " " + p : p;
        }
    }
    if (cur) {
        out.push(cur);
    }
    return out;
}

// split on sentence ends / line breaks, pack into chunks under MAX_CHUNK_CHARS
function chunkText(text: string): string[] {
    const sentences = text.split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .flatMap((s) => (s.length > MAX_CHUNK_CHARS ? wrapLong(s) : [s]));
    const out: string[] = [];
    let cur = "";
    for (const s of sentences) {
        if (cur && (cur + " " + s).length > MAX_CHUNK_CHARS) {
            out.push(cur.trim());
            cur = s;
        } else {
            cur = cur ? cur + " " + s : s;
        }
    }
    if (cur.trim()) {
        out.push(cur.trim());
    }
    return out;
}

// q8 is loaded once in the background so a NaN fallback doesn't stall on a download/load
let fallbackWarmStarted = false;
function warmFallback() {
    if (!fallbackWarmStarted) {
        fallbackWarmStarted = true;
        loadModel(FALLBACK_DTYPE).catch((): undefined => {
            fallbackWarmStarted = false; // e.g. offline: retry on a later synth
            return undefined;
        });
    }
}

interface ISynthResult { pcm: ArrayBuffer; sampleRate: number }

async function synthesize(id: number, text: string, speed: number, voice: string): Promise<ISynthResult> {
    const tts = await loadModel(MODEL_DTYPE);
    warmFallback();
    const parts: Float32Array[] = [];
    let sampleRate = 24000;
    for (const chunk of chunkText(text)) {
        if (cancelled.has(id)) {
            throw new Error("cancelled");
        }
        let a = await tts.generate(chunk, { voice, speed });
        if (hasNaN(a.audio)) {
            const fallback = await loadModel(FALLBACK_DTYPE);
            a = await fallback.generate(chunk, { voice, speed });
            for (let i = 0; i < a.audio.length; i++) {
                if (Number.isNaN(a.audio[i])) {
                    a.audio[i] = 0; // still broken: keep the gap silent rather than corrupt the WAV
                }
            }
        }
        sampleRate = a.sampling_rate;
        parts.push(a.audio);
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    // float [-1, 1] -> 16-bit PCM: half the bytes of the float32 WAV, and no base64 step
    const pcm = new Int16Array(total);
    let offset = 0;
    for (const p of parts) {
        for (let i = 0; i < p.length; i++) {
            const x = Math.max(-1, Math.min(1, p[i]));
            pcm[offset++] = x < 0 ? x * 32768 : x * 32767;
        }
    }
    return { pcm: pcm.buffer as ArrayBuffer, sampleRate };
}

interface IInitMsg { type: "init"; cacheDir: string }
interface ISynthMsg { type: "synth"; id: number; text: string; speed: number; voice: string }
interface ICancelMsg { type: "cancel"; id: number }

parentPort.on("message", (e) => {
    const msg = e.data as IInitMsg | ISynthMsg | ICancelMsg;
    if (msg.type === "init") {
        cacheDir = msg.cacheDir;
        // warm up: load the model now, so the first sentence doesn't wait for it
        loadModel(MODEL_DTYPE).then(() => warmFallback()).catch((): undefined => undefined);
        return;
    }
    if (msg.type === "cancel") {
        cancelled.add(msg.id);
        return;
    }
    if (msg.type === "synth") {
        synthesize(msg.id, msg.text, msg.speed, msg.voice)
            .then((res) => parentPort.postMessage({ id: msg.id, pcm: res.pcm, sampleRate: res.sampleRate }, [res.pcm]))
            .catch((err: unknown) => parentPort.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) }))
            .finally(() => cancelled.delete(msg.id));
    }
});
