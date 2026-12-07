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
//   out: { id, wavBase64 } | { id, error }

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const MODEL_DTYPE = "q8";
const ONNX_THREADS = 4;
// Kokoro's context is ~510 tokens; longer input is silently truncated, so synthesize in chunks.
const MAX_CHUNK_CHARS = 350;

type KokoroTTSInstance = {
    generate: (text: string, opts: { voice: string; speed: number }) => Promise<{ audio: Float32Array; sampling_rate: number }>;
};

interface IParentPort {
    on: (event: "message", cb: (e: { data: unknown }) => void) => void;
    postMessage: (msg: unknown) => void;
}
const parentPort = (process as unknown as { parentPort: IParentPort }).parentPort;

let cacheDir: string | undefined;
let ttsPromise: Promise<KokoroTTSInstance> | undefined;

function loadModel(): Promise<KokoroTTSInstance> {
    if (ttsPromise === undefined) {
        ttsPromise = (async () => {
            const transformers = await import("@huggingface/transformers");
            if (cacheDir) {
                transformers.env.cacheDir = cacheDir; // weights go to user data, not the app bundle
            }
            const { KokoroTTS } = await import("kokoro-js");
            const options = {
                dtype: MODEL_DTYPE,
                device: "cpu",
                session_options: { intraOpNumThreads: ONNX_THREADS, interOpNumThreads: 1 },
            };
            return (await KokoroTTS.from_pretrained(MODEL_ID, options as Parameters<typeof KokoroTTS.from_pretrained>[1])) as unknown as KokoroTTSInstance;
        })().catch((err) => {
            ttsPromise = undefined; // allow retry on next request
            throw err;
        });
    }
    return ttsPromise;
}

// split on sentence ends / line breaks, pack into chunks under MAX_CHUNK_CHARS
function chunkText(text: string): string[] {
    const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 0);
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

async function synthesize(text: string, speed: number, voice: string): Promise<string> {
    const tts = await loadModel();
    const parts: Float32Array[] = [];
    let sampleRate = 24000;
    for (const chunk of chunkText(text)) {
        const a = await tts.generate(chunk, { voice, speed });
        sampleRate = a.sampling_rate;
        parts.push(a.audio);
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const p of parts) {
        merged.set(p, offset);
        offset += p.length;
    }
    const transformers = await import("@huggingface/transformers");
    const wav = new transformers.RawAudio(merged, sampleRate).toWav();
    return Buffer.from(wav).toString("base64");
}

interface IInitMsg { type: "init"; cacheDir: string }
interface ISynthMsg { type: "synth"; id: number; text: string; speed: number; voice: string }

parentPort.on("message", (e) => {
    const msg = e.data as IInitMsg | ISynthMsg;
    if (msg.type === "init") {
        cacheDir = msg.cacheDir;
        return;
    }
    if (msg.type === "synth") {
        synthesize(msg.text, msg.speed, msg.voice)
            .then((wavBase64) => parentPort.postMessage({ id: msg.id, wavBase64 }))
            .catch((err: unknown) => parentPort.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) }));
    }
});
