// commands/extract.js
const {
    downloadContentFromMessage,
    downloadMediaMessage,
    extractMessageContent
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const log = require('../logger')(module);

const silentLogger = pino({ level: 'silent' });

function detectMedia(content) {
    if (!content) return { mediaType: null, mediaContent: null };
    const unwrapped = extractMessageContent(content);
    if (!unwrapped) return { mediaType: null, mediaContent: null };

    if (unwrapped.imageMessage) return { mediaType: 'image', mediaContent: unwrapped.imageMessage };
    if (unwrapped.videoMessage) return { mediaType: 'video', mediaContent: unwrapped.videoMessage };
    if (unwrapped.ptvMessage) return { mediaType: 'video', mediaContent: unwrapped.ptvMessage };
    if (unwrapped.audioMessage) return { mediaType: 'audio', mediaContent: unwrapped.audioMessage };
    if (unwrapped.stickerMessage) return { mediaType: 'sticker', mediaContent: unwrapped.stickerMessage };
    if (unwrapped.documentMessage) return { mediaType: 'document', mediaContent: unwrapped.documentMessage };

    return { mediaType: null, mediaContent: null };
}

function getContextInfo(message) {
    const unwrapped = extractMessageContent(message) || message;
    return (
        unwrapped?.extendedTextMessage?.contextInfo ||
        unwrapped?.imageMessage?.contextInfo ||
        unwrapped?.videoMessage?.contextInfo ||
        unwrapped?.documentMessage?.contextInfo ||
        message?.extendedTextMessage?.contextInfo ||
        null
    );
}

function hasDownloadKeys(mediaContent) {
    return Boolean(mediaContent?.mediaKey && (mediaContent?.url || mediaContent?.directPath));
}

function buildSendObj(mediaType, buffer, mime, fileName) {
    const rawExt = (mime || '').split('/')[1]?.split(';')[0]?.trim();
    const ext = rawExt || (
        mediaType === 'image' ? 'jpg' :
        mediaType === 'video' ? 'mp4' :
        mediaType === 'audio' ? 'ogg' :
        mediaType === 'sticker' ? 'webp' : 'bin'
    );

    if (mediaType === 'image') return { image: buffer, caption: "📸 Média extrait" };
    if (mediaType === 'video') return { video: buffer, caption: "🎬 Média extrait" };
    if (mediaType === 'audio') return { audio: buffer, mimetype: mime || 'audio/ogg' };
    if (mediaType === 'sticker') return { sticker: buffer };
    return {
        document: buffer,
        mimetype: mime || 'application/octet-stream',
        fileName: fileName || `document.${ext}`
    };
}

module.exports = {
    name: 'extract',
    description: 'Extrait et sauvegarde un média (image, vidéo, audio, sticker, document), y compris view once.',
    adminOnly: false,
    run: async ({ sock, msg, replyWithTag, messageStore, getCachedViewOnce, unavailableViewOnceIds }) => {
        try {
            const remoteJid = msg.key.remoteJid;
            const reactorJid = msg.key.fromMe ? remoteJid : (msg.key.participant || remoteJid);

            const contextInfo = getContextInfo(msg.message);
            const stanzaId = contextInfo?.stanzaId;
            const quotedMessage = contextInfo?.quotedMessage;

            // 1. Vérifier si la vue unique a déjà été pré-téléchargée (ou est en cours de pré-téléchargement)
            const preCached = stanzaId && typeof getCachedViewOnce === 'function'
                ? await getCachedViewOnce(stanzaId)
                : null;

            if (preCached) {
                log(`[EXTRACT] Média trouvé en pré-cache (${stanzaId}, ${preCached.buffer.length} bytes)`);
                await replyWithTag(sock, remoteJid, msg, '⏳ Envoi du média...');
                const sendObj = buildSendObj(preCached.mediaType, preCached.buffer, preCached.mimetype, preCached.fileName);
                await sock.sendMessage(reactorJid, sendObj, { quoted: reactorJid === remoteJid ? msg : undefined });
                log(`[EXTRACT] Média pré-caché envoyé à ${reactorJid} ✅`);
                return;
            }

            const cachedMsg = stanzaId && messageStore ? messageStore.get(stanzaId) : null;
            const cachedDetected = detectMedia(cachedMsg?.message);
            const quotedDetected = detectMedia(quotedMessage);
            const selfDetected = detectMedia(msg.message);

            let sourceMsg = null;
            let detected = { mediaType: null, mediaContent: null };

            if (hasDownloadKeys(cachedDetected.mediaContent)) {
                sourceMsg = cachedMsg;
                detected = cachedDetected;
            } else if (hasDownloadKeys(quotedDetected.mediaContent)) {
                detected = quotedDetected;
            } else if (hasDownloadKeys(selfDetected.mediaContent)) {
                sourceMsg = msg;
                detected = selfDetected;
            } else if (cachedDetected.mediaType) {
                detected = cachedDetected;
            } else if (quotedDetected.mediaType) {
                detected = quotedDetected;
            } else if (selfDetected.mediaType) {
                detected = selfDetected;
            }

            const { mediaType, mediaContent } = detected;
            const wasUnavailableViewOnce = Boolean(stanzaId && unavailableViewOnceIds?.has(stanzaId));

            log(
                `[EXTRACT] stanzaId=${stanzaId || 'none'} cached=${Boolean(cachedMsg)} ` +
                `unavailableVO=${wasUnavailableViewOnce} type=${mediaType || 'none'} ` +
                `hasKey=${Boolean(mediaContent?.mediaKey)} hasUrl=${Boolean(mediaContent?.url)} ` +
                `hasDirectPath=${Boolean(mediaContent?.directPath)}`
            );

            if (wasUnavailableViewOnce && !hasDownloadKeys(mediaContent)) {
                return replyWithTag(
                    sock,
                    remoteJid,
                    msg,
                    "❌ WhatsApp a bloqué l'envoi du contenu de cette vue unique vers l'appareil lié (`unavailable: view_once`). Ce média n'est accessible que sur le téléphone principal."
                );
            }

            if (!mediaType || !mediaContent) {
                return replyWithTag(sock, remoteJid, msg, "❌ Veuillez répondre à une image, vidéo, audio, sticker ou document (view once inclus).");
            }

            if (!hasDownloadKeys(mediaContent)) {
                return replyWithTag(
                    sock,
                    remoteJid,
                    msg,
                    "❌ Impossible de télécharger : les clés de déchiffrement de ce média sont absentes (message reçu avant le démarrage du bot ou vue unique restreinte par WhatsApp)."
                );
            }

            await replyWithTag(sock, remoteJid, msg, '⏳ Téléchargement en cours...');

            // --- Télécharger le média ---
            let buffer;
            if (sourceMsg) {
                buffer = await downloadMediaMessage(
                    sourceMsg,
                    'buffer',
                    {},
                    {
                        logger: silentLogger,
                        reuploadRequest: sock.updateMediaMessage
                    }
                );
            } else {
                const chunks = [];
                const stream = await downloadContentFromMessage(mediaContent, mediaType);
                for await (const chunk of stream) chunks.push(chunk);
                buffer = Buffer.concat(chunks);
            }

            if (!buffer || buffer.length === 0) {
                throw new Error('Buffer média vide');
            }

            log(`[EXTRACT] Média téléchargé (${buffer.length} bytes), envoi vers ${reactorJid}...`);

            // --- Préparer et afficher le média ---
            const sendObj = buildSendObj(mediaType, buffer, mediaContent.mimetype, mediaContent.fileName);

            await sock.sendMessage(reactorJid, sendObj, { quoted: reactorJid === remoteJid ? msg : undefined });
            log(`[EXTRACT] Média envoyé à ${reactorJid} ✅`);

        } catch (err) {
            console.error('[EXTRACT] Erreur:', err);
            await replyWithTag(sock, msg.key.remoteJid, msg, "❌ Impossible de récupérer le média.");
        }
    }
};
