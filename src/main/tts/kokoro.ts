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
import * as path from "node:path";
import { R2_EVENT_TTS_KOKORO_SYNTH } from "@r2-navigator-js/electron/common/events";

const DEFAULT_VOICE = "af_heart";
const COOLDOWN_MS = 30000;

// after a failure, skip Kokoro for a while so each sentence doesn't retry a dead backend
let downUntil = 0;

// ---- worker process ----

let child: UtilityProcess | undefined;
let nextId = 0;
const waiters = new Map<number, { resolve: (wav: string) => void; reject: (err: Error) => void }>();

function getChild(): UtilityProcess {
    if (child === undefined) {
        const c = utilityProcess.fork(path.join(__dirname, "kokoro-worker.js"), [], { serviceName: "kokoro-tts" });
        c.on("message", (msg: { id: number; wavBase64?: string; error?: string }) => {
            const w = waiters.get(msg.id);
            if (!w) {
                return;
            }
            waiters.delete(msg.id);
            if (msg.error !== undefined) {
                w.reject(new Error(msg.error));
            } else {
                w.resolve(msg.wavBase64 ?? "");
            }
        });
        c.on("exit", () => {
            child = undefined;
            for (const w of waiters.values()) {
                w.reject(new Error("kokoro worker exited"));
            }
            waiters.clear();
        });
        c.postMessage({ type: "init", cacheDir: path.join(app.getPath("userData"), "kokoro-models") });
        child = c;
    }
    return child;
}

function synthesizeInWorker(text: string, speed: number, voice: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const id = ++nextId;
        waiters.set(id, { resolve, reject });
        getChild().postMessage({ type: "synth", id, text, speed, voice });
    });
}

// ---- external server (optional override) ----

async function synthesizeViaServer(url: string, text: string, speed: number, voice: string): Promise<string> {
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "kokoro-82m", input: text, voice, response_format: "wav", speed }),
    });
    if (!res.ok) {
        throw new Error(`kokoro server HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer()).toString("base64");
}

// one synthesis at a time: keeps the worker's ONNX session from being hammered by parallel requests
let chain: Promise<unknown> = Promise.resolve();

ipcMain.handle(R2_EVENT_TTS_KOKORO_SYNTH, (_event, text: string, speed: number, voiceRequested: string): Promise<string> => {
    const job = chain.then(async (): Promise<string> => {
        if (process.env.THORIUM_TTS_ENGINE === "system") {
            throw new Error("kokoro disabled");
        }
        if (Date.now() < downUntil) {
            throw new Error("kokoro unavailable (cooldown)");
        }
        const voice = process.env.THORIUM_KOKORO_VOICE || voiceRequested || DEFAULT_VOICE;
        const safeSpeed = Math.min(4, Math.max(0.25, Number.isFinite(speed) ? speed : 1));
        try {
            const external = process.env.THORIUM_KOKORO_URL;
            return external
                ? await synthesizeViaServer(external, text, safeSpeed, voice)
                : await synthesizeInWorker(text, safeSpeed, voice);
        } catch (err) {
            downUntil = Date.now() + COOLDOWN_MS;
            throw err;
        }
    });
    chain = job.catch((): undefined => undefined);
    return job;
});
