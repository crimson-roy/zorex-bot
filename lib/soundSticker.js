'use strict';

// WhatsApp sound stickers: an animated sticker with a separately uploaded
// Ogg/Opus track. Baileys 7.0.0-rc14 does not know these two protobuf fields:
//
//   Message.audioStickerMessage   field 134  (FutureProofMessage)
//   StickerMessage.audioMessage   field 26   (AudioMessage)
//
// Instead of editing node_modules, we wrap Baileys' encoders at runtime and
// append the missing field. Protobuf allows fields in any order. The format is
// unofficial (as observed by the community), so a WhatsApp update can break it.

const PATCHED = Symbol.for('zorex.soundSticker.patched');

// Tag = (fieldNumber << 3) | 2 (length-delimited).
const TAG_MESSAGE_AUDIO_STICKER = (134 << 3) | 2;
const TAG_STICKER_AUDIO = (26 << 3) | 2;

function appendField(Type, property, tag, getCodec) {
    const original = Type.encode;

    Type.encode = function encodeWithSoundSticker(message, writer) {
        const out = original.call(this, message, writer);
        const value = message?.[property];

        if (value) {
            getCodec().encode(value, out.uint32(tag).fork()).ldelim();
        }

        return out;
    };
}

// Returns the bytes of the first length-delimited field `wanted` in a raw
// protobuf message, or null.
function findField(buf, wanted) {
    let i = 0;

    const varint = () => {
        let result = 0;
        let shift = 0;
        let byte;

        do {
            if (i >= buf.length) throw new Error('truncated');
            byte = buf[i++];
            result += (byte & 127) * 2 ** shift;
            shift += 7;
        } while (byte & 128);

        return result;
    };

    try {
        while (i < buf.length) {
            const tag = varint();
            const field = Math.floor(tag / 8);
            const wire = tag % 8;

            if (wire === 0) varint();
            else if (wire === 1) i += 8;
            else if (wire === 5) i += 4;
            else if (wire === 2) {
                const length = varint();
                if (field === wanted) return buf.subarray(i, i + length);
                i += length;
            } else return null;
        }
    } catch (_) {}

    return null;
}

// Baileys' decoders skip fields they don't know, so incoming sound stickers
// lose their audio. Re-read the raw bytes and add the missing field back.
function readField(Type, property, fieldNumber, getCodec) {
    const original = Type.decode;

    Type.decode = function decodeWithSoundSticker(reader, length, end) {
        const isBuffer = reader instanceof Uint8Array;
        const buf = isBuffer ? reader : reader?.buf;
        const start = isBuffer ? 0 : reader?.pos;

        const message = original.call(this, reader, length, end);

        if (buf && start !== undefined && end === undefined && !message[property]) {
            const stop = length === undefined
                ? (isBuffer ? buf.length : reader.len)
                : start + length;
            const bytes = findField(buf.subarray(start, stop), fieldNumber);

            if (bytes) {
                try {
                    message[property] = getCodec().decode(bytes);
                } catch (_) {}
            }
        }

        return message;
    };
}

function patchProto(proto) {
    if (proto.Message[PATCHED]) return;

    readField(
        proto.Message,
        'audioStickerMessage',
        134,
        () => proto.Message.FutureProofMessage
    );

    readField(
        proto.Message.StickerMessage,
        'audioMessage',
        26,
        () => proto.Message.AudioMessage
    );

    appendField(
        proto.Message,
        'audioStickerMessage',
        TAG_MESSAGE_AUDIO_STICKER,
        () => proto.Message.FutureProofMessage
    );

    appendField(
        proto.Message.StickerMessage,
        'audioMessage',
        TAG_STICKER_AUDIO,
        () => proto.Message.AudioMessage
    );

    proto.Message[PATCHED] = true;
}

// WhatsApp leaves the audio out of a quoted sound sticker, so remember the
// audio of recent sound stickers (in memory only) by message id.
const AUDIO_CACHE_MAX = 300;
const AUDIO_CACHE_MS = 24 * 60 * 60 * 1000;
const audioCache = new Map();

function unwrapMessage(message) {
    for (let i = 0; i < 6 && message; i++) {
        const inner =
            message.ephemeralMessage ||
            message.viewOnceMessage ||
            message.viewOnceMessageV2 ||
            message.viewOnceMessageV2Extension ||
            message.deviceSentMessage ||
            message.audioStickerMessage;

        if (!inner?.message) break;
        message = inner.message;
    }

    return message;
}

function rememberSoundSticker(msg) {
    const id = msg?.key?.id;
    const audioMessage = unwrapMessage(msg?.message)?.stickerMessage?.audioMessage;

    if (!id || !audioMessage) return;

    audioCache.delete(id);
    audioCache.set(id, {
        at: Date.now(),
        download: { key: msg.key, message: { audioMessage } }
    });

    while (audioCache.size > AUDIO_CACHE_MAX) {
        audioCache.delete(audioCache.keys().next().value);
    }
}

// A message Baileys can download the sticker's audio from, or null.
function soundStickerAudio(id) {
    const entry = audioCache.get(id);

    if (!entry || Date.now() - entry.at > AUDIO_CACHE_MS) return null;

    return entry.download;
}

async function sendSoundSticker(sock, chatId, { webp, opus, seconds, size }) {
    const {
        proto,
        prepareWAMessageMedia,
        generateWAMessageFromContent
    } = await import('@whiskeysockets/baileys');

    patchProto(proto);

    const upload = { upload: sock.waUploadToServer };

    const { stickerMessage } =
        await prepareWAMessageMedia({ sticker: webp }, upload);

    const { audioMessage } =
        await prepareWAMessageMedia(
            {
                audio: opus,
                mimetype: 'audio/ogg; codecs=opus',
                seconds
            },
            upload
        );

    stickerMessage.isAnimated = true;
    stickerMessage.width = size;
    stickerMessage.height = size;
    stickerMessage.audioMessage = audioMessage;

    const waMessage = generateWAMessageFromContent(
        chatId,
        { audioStickerMessage: { message: { stickerMessage } } },
        { userJid: sock.user.id }
    );

    await sock.relayMessage(chatId, waMessage.message, {
        messageId: waMessage.key.id
    });

    rememberSoundSticker(waMessage);

    return waMessage;
}

// Patch as early as possible, so sound stickers that arrive are decoded with
// their audio.
import('@whiskeysockets/baileys')
    .then(({ proto }) => patchProto(proto))
    .catch(err => console.error('[soundSticker] patch failed:', err.message));

module.exports = {
    patchProto,
    sendSoundSticker,
    rememberSoundSticker,
    soundStickerAudio
};
