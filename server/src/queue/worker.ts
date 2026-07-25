import { parentPort } from 'node:worker_threads';
import { analyze } from '../analysis/pipeline.js';
import type { AnalysisResult } from '../analysis/types.js';

export interface WorkerRequest {
    scriptId: number;
    source: string;
}

export interface WorkerResponse extends AnalysisResult {
    scriptId: number;
}

/**
 * Analysis workers are pure: source in, findings out. They never touch the
 * database or the filesystem, which keeps SQLite single-writer and means a
 * worker can be killed mid-job without leaving anything inconsistent.
 */
if (parentPort) {
    parentPort.on('message', (req: WorkerRequest) => {
        try {
            const result = analyze(req.source);
            parentPort!.postMessage({ scriptId: req.scriptId, ...result } satisfies WorkerResponse);
        } catch (err) {
            parentPort!.postMessage({
                scriptId: req.scriptId,
                findings: [],
                status: 'error',
                parseError: (err as Error).message,
                durationMs: 0
            } satisfies WorkerResponse);
        }
    });
}
