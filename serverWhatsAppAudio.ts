import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Transcodes any supported audio buffer (WAV, MP3, WebM, M4A, OGG) into
 * WhatsApp Cloud API native voice-note format: OGG container with Opus codec
 * (mono, 48kHz, 32kbps VBR), strictly using execFile without a shell.
 */
export async function convertAudioToOggOpus(
  inputBuffer: Buffer,
  sourceExt: string,
): Promise<{ buffer: Buffer; mimeType: 'audio/ogg'; durationSec: number }> {
  const safeExt = sourceExt.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || 'wav';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'relaytone-wa-vn-'));
  const token = crypto.randomBytes(6).toString('hex');
  const inputPath = path.join(tempDir, `in-${token}.${safeExt}`);
  const outputPath = path.join(tempDir, `out-${token}.ogg`);
  try {
    await fs.writeFile(inputPath, inputBuffer);
    await new Promise<void>((resolve, reject) => {
      execFile(
        'ffmpeg',
        [
          '-nostdin',
          '-y',
          '-v',
          'error',
          '-i',
          inputPath,
          '-vn',
          '-c:a',
          'libopus',
          '-b:a',
          '32k',
          '-vbr',
          'on',
          '-application',
          'voip',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-t',
          '120',
          '-f',
          'ogg',
          outputPath,
        ],
        { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = (stderr || err.message || '').trim().slice(0, 180);
            reject(new Error(`Could not encode WhatsApp voice note (${detail || 'ffmpeg error'}).`));
            return;
          }
          resolve();
        },
      );
    });
    const outBuf = await fs.readFile(outputPath);
    if (outBuf.length < 300) {
      throw new Error('Encoded voice note was empty.');
    }
    // At 32kbps VBR (~4 KB/s), estimate duration safely with a minimum of 1s
    const estimatedSec = Math.max(1, Math.min(120, Math.round(outBuf.length / 4000)));
    return {
      buffer: Buffer.from(outBuf),
      mimeType: 'audio/ogg',
      durationSec: estimatedSec,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function extensionFromAudioMime(mimeType: string): string {
  const m = (mimeType || '').toLowerCase();
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('webm')) return 'webm';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  return 'wav';
}
