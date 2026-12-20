const axios = require('axios');
const fs = require('fs');
const path = require('path');
const ytSearch = require('yt-search');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffmpeg = require('fluent-ffmpeg');

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const MAX_DURATION_SECONDS = 600; // 10 minutes
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MIN_FILE_BYTES = 10 * 1024; // 10 KB
const DOWNLOAD_TIMEOUT_MS = 60000;

let ytdlModulePromise = null;
let fastYtdlInstance = null;
let defaultYtdlInstance = null;

async function getYtdl() {
    if (!ytdlModulePromise) {
        ytdlModulePromise = import('@distube/ytdl-core');
    }
    const mod = await ytdlModulePromise;
    const baseOpts = {
        timeoutMs: 30000,
        ...(process.env.YT_COOKIE ? { cookie: process.env.YT_COOKIE } : {}),
    };
    if (!fastYtdlInstance) {
        fastYtdlInstance = new mod.Ytdl({
            ...baseOpts,
            clients: [mod.Client.VisionOS, mod.Client.Tv, mod.Client.WebEmbedded],
        });
    }
    if (!defaultYtdlInstance) {
        defaultYtdlInstance = new mod.Ytdl(baseOpts);
    }
    return {
        ytdl: fastYtdlInstance,
        fallbackYtdl: defaultYtdlInstance,
        Quality: mod.Quality,
    };
}

function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
}

function sanitizeFileName(name) {
    const cleaned = String(name || 'audio')
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return (cleaned || 'audio').substring(0, 60);
}

function isValidMp3File(filePath) {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    if (stats.size < MIN_FILE_BYTES || stats.size > MAX_FILE_BYTES) return false;

    const fd = fs.openSync(filePath, 'r');
    try {
        const header = Buffer.alloc(4);
        const bytesRead = fs.readSync(fd, header, 0, 4, 0);
        if (bytesRead < 3) return false;
        const isId3 = header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33; // "ID3"
        const isMpegSync = header[0] === 0xff && (header[1] & 0xe0) === 0xe0;
        return isId3 || isMpegSync;
    } finally {
        fs.closeSync(fd);
    }
}

function transcodeStreamToMp3(inputStream, outputPath, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve();
        };

        let proc;
        const timer = setTimeout(() => {
            try { inputStream?.destroy?.(); } catch {}
            try { proc?.kill?.('SIGKILL'); } catch {}
            finish(new Error('Délai de téléchargement dépassé (timeout)'));
        }, timeoutMs);

        inputStream.on('error', (err) => {
            try { proc?.kill?.('SIGKILL'); } catch {}
            finish(err);
        });

        proc = ffmpeg(inputStream)
            .audioCodec('libmp3lame')
            .audioBitrate(128)
            .audioFrequency(44100)
            .audioChannels(2)
            .format('mp3')
            .on('error', (err) => finish(err))
            .on('end', () => finish())
            .save(outputPath);
    });
}

async function searchYouTubeCandidates(query) {
    try {
        const searchResult = await ytSearch(query);
        const videos = (searchResult?.videos || []).filter(
            v => v?.url && !v.live && v.duration?.seconds > 0 && v.duration.seconds <= MAX_DURATION_SECONDS
        );
        if (videos.length > 0) {
            return videos.slice(0, 3).map(v => ({
                title: v.title,
                url: v.url,
                timestamp: v.timestamp || formatDuration(v.duration.seconds),
                seconds: v.duration.seconds,
            }));
        }
    } catch (err) {
        console.warn('[PLAY] yt-search erreur:', err.message);
    }

    try {
        const { ytdl } = await getYtdl();
        const res = await ytdl.search(query, { limit: 5 });
        const videos = (res?.results || []).filter(
            v => v?.url && v.duration > 0 && v.duration <= MAX_DURATION_SECONDS
        );
        return videos.slice(0, 3).map(v => ({
            title: v.title,
            url: v.url,
            timestamp: formatDuration(v.duration),
            seconds: v.duration,
        }));
    } catch (err) {
        console.warn('[PLAY] ytdl.search erreur:', err.message);
        return [];
    }
}

async function downloadFromYouTube(candidate, outputPath) {
    const { ytdl, fallbackYtdl, Quality } = await getYtdl();

    for (const [label, client] of [['rapide', ytdl], ['complet', fallbackYtdl]]) {
        const controller = new AbortController();
        const lookupTimer = setTimeout(() => controller.abort(), 45000);
        try {
            const info = await client.getInfo(candidate.url, { signal: controller.signal });
            clearTimeout(lookupTimer);

            const audioFormats = (info.formats || []).filter(f => f.hasAudio && !f.hasVideo);
            const streamFilter = audioFormats.length > 0
                ? (f => f.hasAudio && !f.hasVideo)
                : (f => f.hasAudio);

            const stream = client.download(info, {
                quality: Quality.HighestAudio,
                filter: streamFilter,
            });

            await transcodeStreamToMp3(stream, outputPath, DOWNLOAD_TIMEOUT_MS);

            if (!isValidMp3File(outputPath)) {
                throw new Error('Fichier MP3 généré invalide ou trop volumineux');
            }

            return {
                title: info.videoDetails?.title || candidate.title,
                timestamp: candidate.timestamp || formatDuration(info.videoDetails?.lengthSeconds),
            };
        } catch (err) {
            clearTimeout(lookupTimer);
            console.warn(`[PLAY] Client ${label} échoué (${candidate.title}):`, err.message);
            if (label === 'complet') throw err;
        }
    }
}

async function downloadFromConfiguredCobalt(candidate, outputPath) {
    const baseUrl = process.env.COBALT_API_URL?.trim()?.replace(/\/+$/, '');
    if (!baseUrl) {
        throw new Error('COBALT_API_URL non configuré');
    }

    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
    };
    if (process.env.COBALT_API_KEY) {
        headers.Authorization = `Api-Key ${process.env.COBALT_API_KEY}`;
    }

    const response = await axios.post(
        `${baseUrl}/`,
        {
            url: candidate.url,
            downloadMode: 'audio',
            audioFormat: 'mp3',
        },
        { headers, timeout: 25000 }
    );

    const mediaUrl = response.data?.url;
    if (!mediaUrl) {
        throw new Error('URL audio absente de la réponse Cobalt');
    }

    const streamRes = await axios.get(mediaUrl, {
        responseType: 'stream',
        timeout: 30000,
        maxContentLength: MAX_FILE_BYTES,
    });

    await transcodeStreamToMp3(streamRes.data, outputPath, DOWNLOAD_TIMEOUT_MS);
    if (!isValidMp3File(outputPath)) {
        throw new Error('Fichier MP3 Cobalt invalide');
    }

    return {
        title: candidate.title,
        timestamp: candidate.timestamp,
    };
}

async function downloadFromAudius(query, outputPath) {
    const searchRes = await axios.get('https://discoveryprovider.audius.co/v1/tracks/search', {
        params: { query, app_name: 'ghostify-bot' },
        timeout: 12000,
    });

    const tracks = (searchRes.data?.data || []).filter(
        t => t?.id && t?.is_streamable !== false && (!t.duration || t.duration <= MAX_DURATION_SECONDS)
    );
    if (tracks.length === 0) {
        throw new Error('Aucun titre disponible sur Audius');
    }

    const track = tracks[0];
    const streamRes = await axios.get(
        `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(track.id)}/stream`,
        {
            params: { app_name: 'ghostify-bot' },
            responseType: 'stream',
            timeout: 25000,
            maxContentLength: MAX_FILE_BYTES,
        }
    );

    await transcodeStreamToMp3(streamRes.data, outputPath, DOWNLOAD_TIMEOUT_MS);
    if (!isValidMp3File(outputPath)) {
        throw new Error('Fichier MP3 Audius invalide');
    }

    const artist = track.user?.name ? `${track.user.name} - ` : '';
    return {
        title: `${artist}${track.title}`,
        timestamp: formatDuration(track.duration),
    };
}

module.exports = {
    name: 'play',
    description: 'Recherche et envoie une piste audio au format MP3 (utilisation : !play <titre>)',
    adminOnly: false,
    run: async ({ sock, msg, args, replyWithTag }) => {
        const from = msg.key.remoteJid;
        const query = args.join(' ').trim();
        if (!query) {
            return replyWithTag(sock, from, msg, '❌ Merci de préciser un titre ! Exemple : `!play Black Clover Black Rover`');
        }

        await replyWithTag(sock, from, msg, `🔎 Recherche de *${query}*...`);

        const tempDir = path.join(__dirname, '../temp');
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
        const tempFile = path.join(tempDir, `music_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp3`);

        try {
            const candidates = await searchYouTubeCandidates(query);
            let resultMeta = null;
            const errors = [];

            if (candidates.length > 0) {
                const primary = candidates[0];
                await replyWithTag(sock, from, msg, `⬇️ Téléchargement de *${primary.title}*...\n⏱️ Durée : ${primary.timestamp}`);

                for (const candidate of candidates) {
                    try {
                        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
                        console.log(`[PLAY] Essai YouTube: ${candidate.url} (${candidate.title})`);
                        resultMeta = await downloadFromYouTube(candidate, tempFile);
                        break;
                    } catch (err) {
                        console.warn(`[PLAY] Échec YouTube (${candidate.title}):`, err.message);
                        errors.push(`YouTube: ${err.message}`);
                    }
                }

                if (!resultMeta && process.env.COBALT_API_URL) {
                    try {
                        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
                        console.log('[PLAY] Essai Cobalt configuré...');
                        resultMeta = await downloadFromConfiguredCobalt(primary, tempFile);
                    } catch (err) {
                        console.warn('[PLAY] Échec Cobalt:', err.message);
                        errors.push(`Cobalt: ${err.message}`);
                    }
                }
            } else {
                errors.push('Aucun résultat YouTube de moins de 10 minutes');
            }

            if (!resultMeta) {
                try {
                    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
                    console.log('[PLAY] Essai source de secours Audius...');
                    resultMeta = await downloadFromAudius(query, tempFile);
                } catch (err) {
                    console.warn('[PLAY] Échec Audius:', err.message);
                    errors.push(`Audius: ${err.message}`);
                }
            }

            if (!resultMeta || !isValidMp3File(tempFile)) {
                console.error('[PLAY] Toutes les sources ont échoué:', errors.join(' | '));
                return replyWithTag(
                    sock,
                    from,
                    msg,
                    '❌ Impossible de télécharger cette piste pour le moment (sources indisponibles ou restreintes).'
                );
            }

            const fileSizeKb = Math.round(fs.statSync(tempFile).size / 1024);
            console.log(`[PLAY] Envoi audio (${fileSizeKb} KB) : ${resultMeta.title}`);

            await sock.sendMessage(
                from,
                {
                    audio: { url: tempFile },
                    mimetype: 'audio/mpeg',
                    fileName: `${sanitizeFileName(resultMeta.title)}.mp3`,
                },
                { quoted: msg }
            );

            await replyWithTag(
                sock,
                from,
                msg,
                `✅ *${resultMeta.title}*\n⏱️ Durée : ${resultMeta.timestamp}\n🎵 Envoyé avec succès !`
            );
            console.log('[PLAY] ✅ Envoi terminé');
        } catch (err) {
            console.error('[PLAY] Erreur inattendue:', err);
            await replyWithTag(sock, from, msg, `❌ Erreur lors du téléchargement : ${err.message || 'erreur inconnue'}.`);
        } finally {
            try {
                if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
            } catch {}
        }
    },
};
