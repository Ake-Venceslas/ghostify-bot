// ===============================
//  GHOSTIFY BOT - MultiSession Ready ⚡
//  Auteur : Mr. Kuete
//  Version : 1.1.0 - Production Ready
// ===============================

// Charger les variables d'environnement en premier
require('dotenv').config();

const express = require('express');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    jidDecode,
    proto,
    extractMessageContent,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const db = require('./database');
const { initOpenAI, generateResponse, isAIAvailable } = require('./ai');
const startTime = new Date();

// ============================================
// Gestionnaires d'erreurs globaux (anti-crash)
// ============================================
process.on('uncaughtException', (error) => {
    console.error('💥 [CRASH PREVENTED] Uncaught Exception:', error.message);
    console.error(error.stack);
    // Ne pas quitter - continuer à fonctionner
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('💥 [CRASH PREVENTED] Unhandled Promise Rejection:', reason);
    // Ne pas quitter - continuer à fonctionner
});

// Initialiser OpenAI
initOpenAI();

// --- CONFIG ---
const SESSIONS_FOLDER = path.join(__dirname, "sessions"); // nouveau dossier
if (!fs.existsSync(SESSIONS_FOLDER)) fs.mkdirSync(SESSIONS_FOLDER);

const PREFIX = "!";
const BOT_NAME = "GHOSTIFY BOT";
const BOT_TAG = `*${BOT_NAME}* 👨🏻‍💻`;

let latestQR = null; // QR actuel

// --- Chargement des commandes dynamiques ---
const commands = new Map();
const commandFolder = path.join(__dirname, 'commands');
if (!fs.existsSync(commandFolder)) fs.mkdirSync(commandFolder);

// --- Cache en mémoire + persistance légère des messages récents (pour !extract sur les vues uniques) ---
const MAX_CACHED_MESSAGES = 2000;
const MAX_HISTORY_CACHED = 500;
const MAX_PERSISTED_MEDIA = 100;
const MAX_VIEWONCE_FILES = 30;
const MAX_VIEWONCE_BYTES = 25 * 1024 * 1024;
const MESSAGE_CACHE_FILE = path.join(__dirname, 'temp', 'message_cache.json');
const VIEWONCE_CACHE_DIR = path.join(__dirname, 'temp', 'viewonce_cache');
const messageStore = new Map();
const historyMessageStore = new Map();
const unavailableViewOnceIds = new Set();
const viewOnceInFlight = new Map();
const silentBaileysLogger = pino({ level: 'silent' });
let isReconnecting = false;

function extractMediaFromMessage(message) {
    if (!message) return null;
    const unwrapped = extractMessageContent(message);
    if (!unwrapped) return null;
    if (unwrapped.imageMessage) return { mediaType: 'image', mediaContent: unwrapped.imageMessage };
    if (unwrapped.videoMessage) return { mediaType: 'video', mediaContent: unwrapped.videoMessage };
    if (unwrapped.ptvMessage) return { mediaType: 'video', mediaContent: unwrapped.ptvMessage };
    if (unwrapped.audioMessage) return { mediaType: 'audio', mediaContent: unwrapped.audioMessage };
    if (unwrapped.stickerMessage) return { mediaType: 'sticker', mediaContent: unwrapped.stickerMessage };
    if (unwrapped.documentMessage) return { mediaType: 'document', mediaContent: unwrapped.documentMessage };
    return null;
}

function isViewOnceMessage(message) {
    if (!message) return false;
    if (
        message.viewOnceMessage ||
        message.viewOnceMessageV2 ||
        message.viewOnceMessageV2Extension ||
        message.ephemeralMessage?.message?.viewOnceMessage ||
        message.ephemeralMessage?.message?.viewOnceMessageV2 ||
        message.ephemeralMessage?.message?.viewOnceMessageV2Extension
    ) {
        return true;
    }
    const media = extractMediaFromMessage(message);
    return Boolean(media?.mediaContent?.viewOnce);
}

function sanitizeCacheId(id) {
    return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getCachedViewOnce(id) {
    if (!id) return null;
    try {
        const safeId = sanitizeCacheId(id);
        const metaPath = path.join(VIEWONCE_CACHE_DIR, `${safeId}.json`);
        const binPath = path.join(VIEWONCE_CACHE_DIR, `${safeId}.bin`);
        if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return null;
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const buffer = fs.readFileSync(binPath);
        if (!meta?.mediaType || !buffer?.length) return null;
        return { ...meta, buffer };
    } catch {
        return null;
    }
}

function pruneViewOnceCache() {
    try {
        if (!fs.existsSync(VIEWONCE_CACHE_DIR)) return;
        const metaFiles = fs.readdirSync(VIEWONCE_CACHE_DIR)
            .filter(f => f.endsWith('.json'))
            .map(f => ({
                name: f,
                mtime: fs.statSync(path.join(VIEWONCE_CACHE_DIR, f)).mtimeMs
            }))
            .sort((a, b) => a.mtime - b.mtime);

        while (metaFiles.length > MAX_VIEWONCE_FILES) {
            const oldest = metaFiles.shift();
            const base = oldest.name.replace(/\.json$/, '');
            try { fs.unlinkSync(path.join(VIEWONCE_CACHE_DIR, `${base}.json`)); } catch {}
            try { fs.unlinkSync(path.join(VIEWONCE_CACHE_DIR, `${base}.bin`)); } catch {}
        }
    } catch {}
}

async function precacheViewOnce(sock, m) {
    const id = m?.key?.id;
    if (!id || !m?.message || !isViewOnceMessage(m.message)) return;
    if (viewOnceInFlight.has(id)) return viewOnceInFlight.get(id);

    const task = (async () => {
        try {
            const media = extractMediaFromMessage(m.message);
            if (!media?.mediaContent?.mediaKey || (!media.mediaContent.url && !media.mediaContent.directPath)) return;

            const safeId = sanitizeCacheId(id);
            const metaPath = path.join(VIEWONCE_CACHE_DIR, `${safeId}.json`);
            const binPath = path.join(VIEWONCE_CACHE_DIR, `${safeId}.bin`);
            if (fs.existsSync(metaPath) && fs.existsSync(binPath)) return;

            const buffer = await downloadMediaMessage(
                m,
                'buffer',
                {},
                {
                    logger: silentBaileysLogger,
                    reuploadRequest: sock.updateMediaMessage
                }
            );
            if (!buffer || buffer.length === 0 || buffer.length > MAX_VIEWONCE_BYTES) return;

            if (!fs.existsSync(VIEWONCE_CACHE_DIR)) fs.mkdirSync(VIEWONCE_CACHE_DIR, { recursive: true });
            fs.writeFileSync(binPath, buffer);
            fs.writeFileSync(metaPath, JSON.stringify({
                mediaType: media.mediaType,
                mimetype: media.mediaContent.mimetype || '',
                fileName: media.mediaContent.fileName || ''
            }));
            pruneViewOnceCache();
            console.log(`[Cache] 📸 Vue unique pré-téléchargée (${id}, ${buffer.length} bytes)`);
        } catch (err) {
            console.warn(`[Cache] ⚠️ Pré-téléchargement vue unique échoué (${id}):`, err.message);
        } finally {
            viewOnceInFlight.delete(id);
        }
    })();

    viewOnceInFlight.set(id, task);
    return task;
}

async function awaitAndGetCachedViewOnce(id) {
    if (!id) return null;
    if (viewOnceInFlight.has(id)) {
        try { await viewOnceInFlight.get(id); } catch {}
    }
    return getCachedViewOnce(id);
}

function hasMediaPayload(message) {
    const unwrapped = extractMessageContent(message);
    if (!unwrapped) return false;
    return Boolean(
        unwrapped.imageMessage ||
        unwrapped.videoMessage ||
        unwrapped.audioMessage ||
        unwrapped.documentMessage
    );
}

function loadPersistedMessages() {
    try {
        if (!fs.existsSync(MESSAGE_CACHE_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(MESSAGE_CACHE_FILE, 'utf8'));
        if (!Array.isArray(raw)) return;
        for (const item of raw) {
            if (!item?.id || !item?.b64) continue;
            const decoded = proto.WebMessageInfo.decode(Buffer.from(item.b64, 'base64'));
            if (decoded?.key?.id && decoded?.message) {
                messageStore.set(decoded.key.id, decoded);
            }
        }
        console.log(`[Cache] ✅ ${messageStore.size} message(s) média restaurés.`);
    } catch (err) {
        console.warn('[Cache] ⚠️ Impossible de charger le cache:', err.message);
    }
}

let saveCacheTimer = null;
function scheduleSaveMediaCache() {
    if (saveCacheTimer) return;
    saveCacheTimer = setTimeout(() => {
        saveCacheTimer = null;
        try {
            const dir = path.dirname(MESSAGE_CACHE_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const mediaEntries = [];
            for (const [id, m] of messageStore.entries()) {
                if (hasMediaPayload(m.message)) {
                    const bytes = proto.WebMessageInfo.encode(m).finish();
                    mediaEntries.push({ id, b64: Buffer.from(bytes).toString('base64') });
                }
            }
            const trimmed = mediaEntries.slice(-MAX_PERSISTED_MEDIA);
            fs.writeFileSync(MESSAGE_CACHE_FILE, JSON.stringify(trimmed));
        } catch (err) {
            console.warn('[Cache] ⚠️ Impossible de sauvegarder le cache:', err.message);
        }
    }, 1000);
}

function cacheMessage(m, fromHistory = false) {
    if (!m?.key?.id) return;
    if (m.key.isViewOnce && !m.message) {
        unavailableViewOnceIds.add(m.key.id);
        if (unavailableViewOnceIds.size > MAX_CACHED_MESSAGES) {
            const oldest = unavailableViewOnceIds.values().next().value;
            unavailableViewOnceIds.delete(oldest);
        }
        return;
    }
    if (!m.message) return;
    unavailableViewOnceIds.delete(m.key.id);

    if (fromHistory) {
        if (!hasMediaPayload(m.message)) return;
        historyMessageStore.set(m.key.id, m);
        if (historyMessageStore.size > MAX_HISTORY_CACHED) {
            const oldestKey = historyMessageStore.keys().next().value;
            historyMessageStore.delete(oldestKey);
        }
        return;
    }

    messageStore.set(m.key.id, m);
    if (messageStore.size > MAX_CACHED_MESSAGES) {
        const oldestKey = messageStore.keys().next().value;
        messageStore.delete(oldestKey);
    }
    if (hasMediaPayload(m.message)) {
        scheduleSaveMediaCache();
    }
}

function getStoredMessage(id) {
    if (!id) return null;
    return messageStore.get(id) || historyMessageStore.get(id) || null;
}

loadPersistedMessages();

function loadCommands() {
    commands.clear();
    fs.readdirSync(commandFolder)
        .filter(f => f.endsWith('.js'))
        .forEach(file => {
            try {
                const fullPath = path.join(commandFolder, file);
                delete require.cache[require.resolve(fullPath)];
                let command = require(fullPath);
                if (command && command.__esModule && command.default) command = command.default;
                const inferredName = path.basename(file, '.js');
                const commandName = command?.name || inferredName;

                if (!command || typeof command.run !== 'function') {
                    console.error(`[CommandLoader] Erreur: ${file} n'a pas de fonction run()`);
                    return;
                }

                commands.set(commandName, command);
                console.log(`[CommandLoader] ✅ Commande chargée : ${commandName}`);
            } catch (err) {
                console.error(`[CommandLoader] ❌ Erreur lors du chargement de ${file}:`, err);
            }
        });
}
loadCommands();

// --- Fonctions utilitaires ---
function replyWithTag(sock, jid, quoted, text) {
    return sock.sendMessage(jid, { text: `${BOT_TAG}\n\n${text}` }, { quoted });
}

function getMessageText(msg) {
    const m = extractMessageContent(msg?.message) || msg?.message;
    if (!m) return "";
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        ""
    );
}

// --- Chargement du MP3 principal ---
let mp3Buffer = null;
try {
    const mp3Path = path.join(__dirname, 'fichier.mp3');
    if (fs.existsSync(mp3Path)) {
        mp3Buffer = fs.readFileSync(mp3Path);
        console.log('[MP3] ✅ fichier.mp3 chargé.');
    } else {
        console.warn('[MP3] ⚠ fichier.mp3 introuvable.');
    }
} catch (err) {
    console.error('[MP3] ❌ Erreur lecture fichier.mp3:', err);
}

// --- Démarrage du bot ---
async function startBot() {
    console.log("🚀 Démarrage du bot WhatsApp...");
    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await useMultiFileAuthState(SESSIONS_FOLDER); // 🔥 gestion multi session

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: "silent" }),
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: (msg) =>
            msg?.syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP ||
            msg?.syncType === proto.HistorySync.HistorySyncType.RECENT,
        getMessage: async (key) => getStoredMessage(key?.id)?.message,
    });

    // --- Gestion de la connexion ---
    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            latestQR = qr;
            console.log("[QR] Nouveau QR généré. Accédez à 👉 http://localhost:3000/qr pour le scanner.");
        }

        if (connection === "close") {
            const code = lastDisconnect?.error?.output?.statusCode;
            const reason = DisconnectReason[code] || code;
            console.log(`⚠️ Connexion fermée - Raison: ${reason} (code: ${code})`);
            
            if (code === DisconnectReason.loggedOut) {
                console.log("❌ Déconnecté définitivement. Supprime le dossier sessions/ pour reconnecter.");
            } else if (!isReconnecting) {
                isReconnecting = true;
                const delay = 5000;
                console.log(`🔄 Reconnexion dans ${delay/1000} secondes...`);
                setTimeout(() => {
                    isReconnecting = false;
                    console.log("🔄 Tentative de reconnexion...");
                    startBot();
                }, delay);
            }
        } else if (connection === "open") {
            latestQR = null;
            sock.sendPresenceUpdate('unavailable').catch(() => {});
            console.log("");
            console.log("═══════════════════════════════════════");
            console.log(`✅ ${BOT_NAME} connecté à WhatsApp !`);
            console.log("═══════════════════════════════════════");
            console.log("📝 Le bot répond quand il est mentionné avec @");
            console.log("");
        }
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("messaging-history.set", ({ messages }) => {
        if (!Array.isArray(messages)) return;
        let mediaCount = 0;
        for (const m of messages) {
            if (m?.message && hasMediaPayload(m.message)) {
                cacheMessage(m, true);
                mediaCount++;
            }
        }
        if (mediaCount > 0) {
            console.log(`[Cache] 🔄 Synchronisation récente: ${mediaCount} média(s) indexé(s).`);
        }
    });

    sock.ev.on("group-participants.update", async ({ id, participants, action, author }) => {
        if (action !== "add" || !Array.isArray(participants)) return;
        for (const p of participants) {
            const pId = typeof p === "string" ? p : p?.id;
            const pPhone = typeof p === "string" ? null : p?.phoneNumber;
            const candidate = pId || pPhone;
            if (!candidate) continue;

            const banned = db.isUserBanned(id, pId) || (pPhone && db.isUserBanned(id, pPhone));
            if (!banned) continue;

            const addedByAdmin = author && author !== pId && author !== pPhone;
            if (addedByAdmin) {
                if (pId) await db.unbanUser(id, pId);
                if (pPhone) await db.unbanUser(id, pPhone);
                continue;
            }

            try {
                await sock.groupParticipantsUpdate(id, [candidate], "remove");
                await sock.sendMessage(id, {
                    text: `🚫 @${candidate.split("@")[0]} est banni de ce groupe.`,
                    mentions: [candidate]
                });
                console.log(`[BAN] Auto-expulsion de ${candidate} dans ${id}`);
            } catch (err) {
                console.error("[BAN] Auto-expulsion échouée:", err.message);
            }
        }
    });

    // --- Gestion des messages ---
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (Array.isArray(messages)) {
            for (const m of messages) {
                cacheMessage(m);
                precacheViewOnce(sock, m);
            }
        }
        if (type !== "notify" || !Array.isArray(messages)) return;
        for (const msg of messages) {
            if (!msg?.message) continue;
            await handleIncomingMessage(sock, msg);
        }
    });
}

async function handleIncomingMessage(sock, msg) {
        const remoteJid = msg.key.remoteJid;
        const senderId = msg.key.fromMe
            ? sock.user.id.split(':')[0] + '@s.whatsapp.net'
            : (remoteJid.endsWith('@g.us') ? msg.key.participant : remoteJid);

        await db.getOrRegisterUser(senderId, msg.pushName || "Unknown");

        const text = getMessageText(msg);
        const isGroup = remoteJid.endsWith('@g.us');

        // --- Réponse AI si le bot est mentionné avec @ ---
        if (isGroup) {
            // Vérifier si le bot est mentionné via les métadonnées Baileys
            const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
            const botNumber = sock.user.id.split(':')[0];
            
            // Baileys stocke les mentions dans contextInfo.mentionedJid
            const mentionedJids = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            const isMentionedInMeta = mentionedJids.some(jid => jid.includes(botNumber));
            
            // Aussi vérifier si @numéro apparaît dans le texte
            const mentionPattern = new RegExp(`@${botNumber}`, 'i');
            const isMentionedInText = mentionPattern.test(text);
            
            const isBotMentioned = isMentionedInMeta || isMentionedInText;

            if (isBotMentioned && text.trim()) {
                console.log(`[AI] 🔔 Bot mentionné par ${msg.pushName || 'inconnu'}`);
                console.log(`[AI] 📝 Message: "${text}"`);
                console.log(`[AI] 🔧 AI disponible: ${isAIAvailable()}`);
                
                // Vérifier si l'AI est disponible
                if (!isAIAvailable()) {
                    console.log('[AI] ⚠️ OpenAI non configuré - OPENAI_API_KEY manquant dans .env');
                    await sock.sendMessage(remoteJid, { 
                        text: `${BOT_TAG}\n\n⚠️ L'IA n'est pas configurée. Le fichier .env avec OPENAI_API_KEY est requis.` 
                    }, { quoted: msg });
                    return;
                }

                try {
                    // Nettoyer le message - retirer la mention @
                    let cleanedMessage = text.replace(/@\d+/g, '').trim();
                    if (!cleanedMessage) cleanedMessage = 'Salut !';

                    const userName = msg.pushName || 'Quelqu\'un';
                    console.log(`[AI] 📨 ${userName}: ${cleanedMessage}`);

                    // Indicateur de frappe (non-bloquant)
                    sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

                    // Générer la réponse AI
                    const startTime = Date.now();
                    const result = await generateResponse(cleanedMessage, senderId, userName);
                    console.log(`[AI] ⏱️ Temps total: ${Date.now() - startTime}ms`);

                    // Arrêter l'indicateur de frappe (non-bloquant)
                    sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});

                    if (result.success) {
                        console.log(`[AI] 📤 Réponse envoyée à ${userName}`);
                        await sock.sendMessage(remoteJid, { 
                            text: `${BOT_TAG}\n\n${result.response}` 
                        }, { quoted: msg });
                    } else {
                        await sock.sendMessage(remoteJid, { 
                            text: `${BOT_TAG}\n\n${result.error}` 
                        }, { quoted: msg });
                    }
                } catch (err) {
                    console.error('[AI] Erreur:', err.message);
                    try {
                        await sock.sendMessage(remoteJid, { 
                            text: `${BOT_TAG}\n\nOups ! Une erreur est survenue. 😅` 
                        }, { quoted: msg });
                    } catch { }
                }
            }
        }

        // --- Envoi auto d'un mp3 si "bot" est mentionné (optionnel, désactivé par défaut) ---
        // if (isGroup && mp3Buffer && text.toLowerCase().includes('bot')) {
        //     try {
        //         await sock.sendMessage(remoteJid, {
        //             audio: mp3Buffer,
        //             mimetype: 'audio/mpeg',
        //             fileName: 'fichier.mp3'
        //         }, { quoted: msg });
        //         console.log(`[MP3] fichier.mp3 envoyé à ${senderId}`);
        //     } catch (err) {
        //         console.error('[MP3] Erreur lors de l\'envoi:', err);
        //     }
        // }

        // --- Commande spéciale !downloadbot ---
    if (text.toLowerCase() === `${PREFIX}downloadbot`) {
            const mp3Files = ['fichier1.mp3', 'fichier2.mp3', 'fichier3.mp3'];
            for (const file of mp3Files) {
                const mp3Path = path.join(__dirname, file);
                if (!fs.existsSync(mp3Path)) {
                    await replyWithTag(sock, remoteJid, msg, `❌ Le fichier ${file} est introuvable.`);
                    continue;
                }

                try {
                    const mp3BufferVoice = fs.readFileSync(mp3Path);
                    await sock.sendMessage(remoteJid, {
                        audio: mp3BufferVoice,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        fileName: file.replace('.mp3', '.ogg')
                    }, { quoted: msg });
                    console.log(`[Voice] ${file} envoyé à ${remoteJid}`);
                } catch (err) {
                    console.error(`[Voice] Erreur lors de l'envoi de ${file}:`, err);
                    await replyWithTag(sock, remoteJid, msg, `❌ Une erreur est survenue lors de l'envoi de ${file}.`);
                }
            }
        }

        // --- Commandes dynamiques ---
        if (!text.startsWith(PREFIX)) return;
        const args = text.slice(PREFIX.length).trim().split(/\s+/);
        const commandName = args.shift()?.toLowerCase();
        if (!commandName || !commands.has(commandName)) return;

        const command = commands.get(commandName);

        try {
            if (command.adminOnly && isGroup) {
                const groupMetadata = await sock.groupMetadata(remoteJid);
                const senderIsAdmin = groupMetadata.participants.some(
                    p => p.id === senderId && (p.admin === 'admin' || p.admin === 'superadmin')
                );
                if (!senderIsAdmin) return replyWithTag(sock, remoteJid, msg, "⛔ Seuls les admins peuvent utiliser cette commande.");
            }

            await command.run({
                sock,
                msg,
                args,
                replyWithTag,
                commands,
                db,
                messageStore: { get: getStoredMessage },
                getCachedViewOnce: awaitAndGetCachedViewOnce,
                unavailableViewOnceIds
            });
            await db.incrementCommandCount(senderId);
        } catch (err) {
            console.error(`[ERREUR] Commande "${commandName}" :`, err);
            try { await replyWithTag(sock, remoteJid, msg, "❌ Une erreur est survenue."); } catch { }
        }
}

// --- Serveur Express pour QR ---
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => res.send({
    status: "online",
    botName: BOT_NAME,
    uptime: (new Date() - startTime) / 1000
}));

// --- Page QR ---
app.get("/qr", async (req, res) => {
    res.send(`
        <html>
        <head>
            <title>Connexion ${BOT_NAME}</title>
            <style>
                body { display:flex; justify-content:center; align-items:center; height:100vh; flex-direction:column; font-family:sans-serif; }
                img { width:300px; height:300px; margin:20px; }
                #status { font-size:18px; margin-top:10px; }
            </style>
        </head>
        <body>
            <h2>Connexion ${BOT_NAME}</h2>
            <img id="qrImg" src="" />
            <p id="status"></p>
            <script>
                async function fetchQR() {
                    try {
                        const res = await fetch('/qr-data');
                        const data = await res.json();
                        const img = document.getElementById('qrImg');
                        const status = document.getElementById('status');
                        if(data.qr) {
                            img.style.display = "block";
                            img.src = data.qr;
                            status.innerText = "📲 Scannez ce QR pour connecter votre compte WhatsApp";
                        } else {
                            img.style.display = "none";
                            status.innerText = "✅ Bot déjà connecté";
                        }
                    } catch(err) { console.error(err); }
                }
                fetchQR();
                setInterval(fetchQR, 10000);
            </script>
        </body>
        </html>
    `);
});

// --- Endpoint JSON du QR ---
app.get("/qr-data", async (req, res) => {
    if (!latestQR) return res.json({ qr: null });
    try {
        const qrImage = await QRCode.toDataURL(latestQR);
        res.json({ qr: qrImage });
    } catch (err) {
        res.json({ qr: null });
    }
});

// ============================================
// Gestionnaires d'arrêt gracieux
// ============================================
process.on('SIGINT', () => {
    console.log('\n🛑 Arrêt gracieux en cours...');
    console.log('👋 Au revoir !');
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log('\n🛑 SIGTERM reçu. Arrêt...');
    process.exit(0);
});

// --- Lancement du serveur ---
app.listen(PORT, () => {
    console.log(`[WebServer] 🌐 Serveur web lancé sur le port ${PORT}`);
    console.log(`[WebServer] 📱 Page QR: http://localhost:${PORT}/qr`);
    startBot();
});