// commands/ban.js
module.exports = {
    name: "ban",
    description: "Bannit un membre du groupe (mention, réponse ou numéro)",
    adminOnly: true,
    run: async ({ sock, msg, args, replyWithTag, db }) => {
        const from = msg.key.remoteJid;

        if (!from.endsWith("@g.us")) {
            return replyWithTag(sock, from, msg, "❌ Cette commande ne fonctionne que dans un groupe.");
        }

        const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
        const mentioned = contextInfo?.mentionedJid || [];
        const quotedParticipant = contextInfo?.quotedMessage ? contextInfo?.participant : null;

        let targets = [];
        if (mentioned.length > 0) {
            targets = [...new Set(mentioned)];
        } else if (quotedParticipant) {
            targets = [quotedParticipant];
        } else if (args.length > 0) {
            const digits = args.join("").replace(/\D/g, "");
            if (digits.length >= 6) {
                targets = [`${digits}@s.whatsapp.net`];
            }
        }

        if (targets.length === 0) {
            return replyWithTag(
                sock,
                from,
                msg,
                "❌ Mentionne un membre (`!ban @membre`), réponds à son message (`!ban`), ou donne son numéro (`!ban 2376xxxxxxxx`)."
            );
        }

        const botNumber = sock.user?.id?.split(":")[0];
        if (botNumber && targets.some(t => t.split("@")[0].split(":")[0] === botNumber)) {
            return replyWithTag(sock, from, msg, "❌ Je ne peux pas me bannir moi-même.");
        }

        try {
            const groupMetadata = await sock.groupMetadata(from);
            const superAdmins = targets.filter(t =>
                groupMetadata.participants.some(p => (p.id === t || p.phoneNumber === t) && p.admin === "superadmin")
            );
            if (superAdmins.length > 0) {
                return replyWithTag(sock, from, msg, "❌ Impossible de bannir le créateur du groupe.");
            }

            await sock.groupParticipantsUpdate(from, targets, "remove");

            if (db?.banUser) {
                for (const target of targets) {
                    await db.banUser(from, target);
                }
            }

            const mentionsText = targets.map(t => `@${t.split("@")[0]}`).join(", ");
            await sock.sendMessage(
                from,
                {
                    text: `🚫 ${mentionsText} a été banni du groupe !`,
                    mentions: targets
                },
                { quoted: msg }
            );
            console.log(`[BAN] ${targets.join(", ")} banni(s) de ${from}`);
        } catch (err) {
            console.error("[BAN] Erreur :", err);
            await replyWithTag(
                sock,
                from,
                msg,
                "❌ Impossible de bannir ce membre. Assure-toi que le bot est admin du groupe."
            );
        }
    }
};
