const axios = require('axios');
const fs = require('fs');
const path = require('path');
const ytSearch = require('yt-search');

// Liste d'instances Cobalt API publiques
const COBALT_APIS = [
    'https://api.cobalt.tools',
    'https://co.wuk.sh',
];

module.exports = {
    name: 'play',
    description: 'Télécharge une piste YouTube et l\'envoie en audio',
    adminOnly: false,
    run: async ({ sock, msg, args, replyWithTag }) => {
        const from = msg.key.remoteJid;
        const query = args.join(' ').trim();
        if (!query) return replyWithTag(sock, from, msg, '❌ Merci de donner artiste + titre !');

        await replyWithTag(sock, from, msg, `🔎 Recherche de *${query}*...`);

        try {
            // Recherche sur YouTube
            const searchResult = await ytSearch(query);
            const video = searchResult.videos && searchResult.videos.length > 0 ? searchResult.videos[0] : null;
            if (!video) return replyWithTag(sock, from, msg, '❌ Aucun résultat trouvé sur YouTube.');

            // Vérifier la durée (max 10 minutes)
            if (video.duration && video.duration.seconds > 600) {
                return replyWithTag(sock, from, msg, '❌ La vidéo est trop longue (max 10 minutes).');
            }

            await replyWithTag(sock, from, msg, `⬇️ Téléchargement de *${video.title}*...\n⏱️ Durée: ${video.timestamp}`);
            console.log(`[PLAY] Téléchargement: ${video.url} (${video.title})`);

            const tempDir = path.join(__dirname, '../temp');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const tempFile = path.join(tempDir, `music_${Date.now()}.mp3`);

            let downloadUrl = null;

            // Essayer chaque API Cobalt
            for (const apiUrl of COBALT_APIS) {
                try {
                    console.log(`[PLAY] Essai API: ${apiUrl}`);
                    
                    const response = await axios.post(`${apiUrl}/api/json`, {
                        url: video.url,
                        vCodec: 'h264',
                        vQuality: '720',
                        aFormat: 'mp3',
                        isAudioOnly: true,
                        isNoTTWatermark: true,
                        isTTFullAudio: true,
                    }, {
                        headers: {
                            'Accept': 'application/json',
                            'Content-Type': 'application/json',
                        },
                        timeout: 30000,
                    });

                    if (response.data && response.data.url) {
                        downloadUrl = response.data.url;
                        console.log(`[PLAY] URL obtenue via ${apiUrl}`);
                        break;
                    }
                } catch (err) {
                    console.error(`[PLAY] Erreur ${apiUrl}:`, err.message);
                }
            }

            // Si Cobalt échoue, essayer une méthode alternative simple
            if (!downloadUrl) {
                console.log('[PLAY] Cobalt échoué, essai API alternative...');
                
                try {
                    // API alternative gratuite
                    const altRes = await axios.get(`https://api.vevioz.com/api/button/mp3/${video.videoId}`, {
                        timeout: 15000,
                    }).catch(() => null);

                    // Extraire le lien de la réponse HTML si présent
                    if (altRes && altRes.data) {
                        const match = altRes.data.match(/href="(https:\/\/[^"]+\.mp3[^"]*)"/);
                        if (match && match[1]) {
                            downloadUrl = match[1];
                            console.log('[PLAY] URL obtenue via API alternative');
                        }
                    }
                } catch (e) {
                    console.error('[PLAY] Erreur API alternative:', e.message);
                }
            }

            if (!downloadUrl) {
                return replyWithTag(sock, from, msg, '❌ Téléchargement impossible. Les APIs sont temporairement indisponibles. Réessaie plus tard !');
            }

            // Télécharger le fichier audio
            console.log('[PLAY] Téléchargement du fichier audio...');
            const audioResponse = await axios({
                method: 'GET',
                url: downloadUrl,
                responseType: 'arraybuffer',
                timeout: 120000,
                maxContentLength: 50 * 1024 * 1024, // 50MB max
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                }
            });

            fs.writeFileSync(tempFile, Buffer.from(audioResponse.data));
            console.log(`[PLAY] Fichier téléchargé (${Math.round(audioResponse.data.length / 1024)} KB), envoi...`);

            // Envoyer l'audio
            await sock.sendMessage(from, {
                audio: { url: tempFile },
                mimetype: 'audio/mpeg',
                fileName: `${video.title.substring(0, 50)}.mp3`
            }, { quoted: msg });

            await replyWithTag(sock, from, msg, `✅ *${video.title}*\n🎵 Envoyé avec succès !`);

            // Nettoyage
            try { fs.unlinkSync(tempFile); } catch (e) { }
            console.log('[PLAY] ✅ Envoi terminé');

        } catch (err) {
            console.error('[PLAY] Erreur:', err.message);
            await replyWithTag(sock, from, msg, `❌ Erreur: ${err.message || 'Impossible de télécharger.'}`);
        }
    }
};
