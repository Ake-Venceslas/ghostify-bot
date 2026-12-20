// commands/extract.js
const {
    downloadContentFromMessage,
    downloadMediaMessage,
    extractMessageContent
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const log = require('../logger')(module);

const silentLogger = pino({ level: 'silent' });

function detectMedia(content) {
    const unwrapped = extractMessageContent(content);
    if (!unwrapped) return { mediaType: null, mediaContent: null };

    if (unwrapped.imageMessage) return { mediaType: 'image', mediaContent: unwrapped.imageMessage };
    if (unwrapped.videoMessage) return { mediaType: 'video', mediaContent: unwrapped.videoMessage };
    if (unwrapped.audioMessage) return { mediaType: 'audio', mediaContent: unwrapped.audioMessage };
    if (unwrapped.documentMessage) return { mediaType: 'document', mediaContent: unwrapped.documentMessage };

    return { mediaType: null, mediaContent: null };
}

module.exports = {
    name: 'extract',
    description: 'Extrait et sauvegarde un média (image, vidéo, audio, document), y compris view once.',
    adminOnly: false,
    run: async ({ sock, msg, replyWithTag, messageStore }) => {
        let tempPath;
        try {
            const tempDir = path.join(__dirname, '../temp');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

            const remoteJid = msg.key.remoteJid;
            const reactorJid = msg.key.fromMe ? remoteJid : (msg.key.participant || remoteJid);

            const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
            const stanzaId = contextInfo?.stanzaId;
            const quotedMessage = contextInfo?.quotedMessage;

            // Privilégier le message original mis en cache (indispensable pour les vues uniques)
            const cachedMsg = stanzaId && messageStore ? messageStore.get(stanzaId) : null;
            const targetContent = cachedMsg?.message || quotedMessage || msg.message;

            const { mediaType, mediaContent } = detectMedia(targetContent);

            if (!mediaType || !mediaContent) {
                return replyWithTag(sock, remoteJid, msg, "❌ Veuillez répondre à une image, vidéo, audio ou document (view once inclus).");
            }

            if (!mediaContent.mediaKey || (!mediaContent.url && !mediaContent.directPath)) {
                return replyWithTag(
                    sock,
                    remoteJid,
                    msg,
                    "❌ Impossible de récupérer ce média : WhatsApp n'a pas inclus les clés de déchiffrement dans la citation (le bot doit avoir reçu la vue unique avant `!extract`)."
                );
            }

            const mime = mediaContent.mimetype || '';
            const rawExt = mime.split('/')[1]?.split(';')[0]?.trim();
            const ext = rawExt || (
                mediaType === 'image' ? 'jpg' :
                mediaType === 'video' ? 'mp4' :
                mediaType === 'audio' ? 'ogg' : 'bin'
            );
            tempPath = path.join(tempDir, `media_${Date.now()}.${ext}`);

            await replyWithTag(sock, remoteJid, msg, '⏳ Téléchargement en cours...');

            // --- Télécharger le média ---
            let buffer;
            if (cachedMsg) {
                buffer = await downloadMediaMessage(
                    cachedMsg,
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

            fs.writeFileSync(tempPath, buffer);
            log(`[EXTRACT] Média téléchargé: ${tempPath} (${buffer.length} bytes)`);

            // --- Préparer l'objet d'envoi ---
            let sendObj;
            if (mediaType === 'image') sendObj = { image: { url: tempPath }, caption: "📸 Média extrait" };
            else if (mediaType === 'video') sendObj = { video: { url: tempPath }, caption: "🎬 Média extrait" };
            else if (mediaType === 'audio') sendObj = { audio: { url: tempPath }, mimetype: mime || 'audio/ogg' };
            else sendObj = { document: { url: tempPath }, mimetype: mime || 'application/octet-stream', fileName: mediaContent.fileName || `document.${ext}` };

            // --- Envoi directement dans le chat privé du réacteur ---
            await sock.sendMessage(reactorJid, sendObj);
            log(`[EXTRACT] Média envoyé à ${reactorJid} ✅`);

        } catch (err) {
            console.error('[EXTRACT] Erreur:', err);
            await replyWithTag(sock, msg.key.remoteJid, msg, "❌ Impossible de récupérer le média.");
        } finally {
            try {
                if (tempPath && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
                log('[EXTRACT] Nettoyage terminé.');
            } catch {}
        }
    }
};
