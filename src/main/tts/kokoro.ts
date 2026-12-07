// ==LICENSE-BEGIN==
// Copyright 2017 European Digital Reading Lab. All rights reserved.
// Licensed to the Readium Foundation under one or more contributor license agreements.
// Use of this source code is governed by a BSD-style license
// that can be found in the LICENSE file exposed on Github (readium) in the project repository.
// ==LICENSE-END==

// Main-process Kokoro neural TTS (Kokoro-82M via kokoro-js / ONNX Runtime).
// Synthesis runs in a utilityProcess (kokoro-worker.ts) so the UI process stays responsive.
// The reader webview cannot reliably fetch localhost (CORS / private-network rules), so requests come through here.
//
// Env overrides:
//   THORIUM_TTS_ENGINE=system      disable Kokoro, always use Web Speech (speechSynthesis)
//   THORIUM_KOKORO_URL=...         use an external OpenAI-compatible server instead (e.g. VocalForge serve.py, /v1/audio/speech)
//   THORIUM_KOKORO_VOICE=...       forces one voice for all text (otherwise the reader's choice is used, default af_heart)

import { app, ipcMain, utilityProcess } from "electron";
import type { UtilityProcess } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { IKokoroAudio, R2_EVENT_TTS_KOKORO_CANCEL, R2_EVENT_TTS_KOKORO_SYNTH } from "@r2-navigator-js/electron/common/events";

const DEFAULT_VOICE = "af_heart";
const COOLDOWN_MS = 30000;
const MODEL_FILE = path.join("onnx-community", "Kokoro-82M-v1.0-ONNX", "onnx", "model_fp16.onnx");

// after a failure, skip Kokoro for a while so each sentence doesn't retry a dead backend
let downUntil = 0;

// ---- worker process ----

let child: UtilityProcess | undefined;
let nextId = 0;
// worker reply: 16-bit PCM at sampleRate
const waiters = new Map<number, { resolve: (res: { pcm: Uint8Array; sampleRate: number }) => void; reject: (err: Error) => void }>();

function cacheDirectory(): string {
    return path.join(app.getPath("userData"), "kokoro-models");
}

function getChild(): UtilityProcess {
    if (child === undefined) {
        const c = utilityProcess.fork(path.join(__dirname, "kokoro-worker.js"), [], { serviceName: "kokoro-tts" });
        c.on("message", (msg: { id: number; pcm?: ArrayBuffer; sampleRate?: number; error?: string }) => {
            const w = waiters.get(msg.id);
            if (!w) {
                return;
            }
            waiters.delete(msg.id);
            if (msg.error !== undefined) {
                w.reject(new Error(msg.error));
            } else {
                w.resolve({ pcm: new Uint8Array(msg.pcm ?? new ArrayBuffer(0)), sampleRate: msg.sampleRate ?? 24000 });
            }
        });
        c.on("exit", () => {
            child = undefined;
            for (const w of waiters.values()) {
                w.reject(new Error("kokoro worker exited"));
            }
            waiters.clear();
        });
        c.postMessage({ type: "init", cacheDir: cacheDirectory() });
        child = c;
    }
    return child;
}

// ---- jobs: one synthesis at a time, cancellable ----

interface IJob {
    workerId: number | undefined; // set while the worker is running this job
    cancelled: boolean;
}
const jobs = new Map<string, IJob>();

function synthesizeInWorker(job: IJob, text: string, speed: number, voice: string): Promise<IKokoroAudio> {
    return new Promise<{ pcm: Uint8Array; sampleRate: number }>((resolve, reject) => {
        const id = ++nextId;
        waiters.set(id, { resolve, reject });
        job.workerId = id;
        getChild().postMessage({ type: "synth", id, text, speed, voice });
    }).then((res) => ({ format: "pcm16", sampleRate: res.sampleRate, data: res.pcm }));
}

// ---- external server (optional override) ----

async function synthesizeViaServer(url: string, text: string, speed: number, voice: string): Promise<IKokoroAudio> {
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "kokoro-82m", input: text, voice, response_format: "wav", speed }),
    });
    if (!res.ok) {
        throw new Error(`kokoro server HTTP ${res.status}`);
    }
    // external servers answer with a complete WAV file
    return { format: "wav", sampleRate: 0, data: new Uint8Array(await res.arrayBuffer()) };
}

// one synthesis at a time. A cancelled job that is still waiting is skipped; a running one stops at the next chunk.
let chain: Promise<unknown> = Promise.resolve();

ipcMain.handle(R2_EVENT_TTS_KOKORO_SYNTH, (_event, text: string, speed: number, voiceRequested: string, key: string): Promise<IKokoroAudio> => {
    const job: IJob = { workerId: undefined, cancelled: false };
    jobs.set(key, job);
    const run = chain.then(async (): Promise<IKokoroAudio> => {
        let attempted = false; // only a real synthesis failure starts the cooldown
        try {
            if (process.env.THORIUM_TTS_ENGINE === "system") {
                throw new Error("kokoro disabled");
            }
            if (job.cancelled) {
                throw new Error("cancelled");
            }
            if (Date.now() < downUntil) {
                throw new Error("kokoro unavailable (cooldown)");
            }
            const voice = process.env.THORIUM_KOKORO_VOICE || voiceRequested || DEFAULT_VOICE;
            const safeSpeed = Math.min(4, Math.max(0.25, Number.isFinite(speed) ? speed : 1));
            const external = process.env.THORIUM_KOKORO_URL;
            attempted = true;
            return external
                ? await synthesizeViaServer(external, text, safeSpeed, voice)
                : await synthesizeInWorker(job, text, safeSpeed, voice);
        } catch (err) {
            if (attempted && !job.cancelled) {
                downUntil = Date.now() + COOLDOWN_MS;
            }
            throw err;
        } finally {
            job.workerId = undefined;
            jobs.delete(key);
        }
    });
    chain = run.catch((): undefined => undefined);
    return run;
});

ipcMain.on(R2_EVENT_TTS_KOKORO_CANCEL, (_event, keys: string[]) => {
    for (const key of keys) {
        const job = jobs.get(key);
        if (!job) {
            continue;
        }
        job.cancelled = true;
        if (job.workerId !== undefined && child !== undefined) {
            child.postMessage({ type: "cancel", id: job.workerId });
        }
    }
});

// warm up shortly after startup, but only when the model is already on disk (no surprise download).
// Delayed so the app's own launch isn't competing with model loading; users who never read aloud
// still pay the memory cost, so this is skipped when the model is missing.
const WARM_DELAY_MS = 10000;
app.whenReady().then(() => {
    if (process.env.THORIUM_TTS_ENGINE === "system" || process.env.THORIUM_KOKORO_URL) {
        return;
    }
    setTimeout(() => {
        if (fs.existsSync(path.join(cacheDirectory(), MODEL_FILE))) {
            getChild();
        }
    }, WARM_DELAY_MS);
}).catch((): undefined => undefined);
