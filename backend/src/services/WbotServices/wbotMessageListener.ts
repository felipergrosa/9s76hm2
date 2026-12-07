import path, { join } from "path";
import { promisify } from "util";
import { readFile, writeFile } from "fs";
import fs from "fs";
import "multer"; // Importar multer explicitamente para o namespace Express
import * as Sentry from "@sentry/node";
import { isNil, isNull } from "lodash";
import axios from "axios";
import { generatePdfThumbnail } from "../../helpers/PdfThumbnailGenerator";
import logger, { sanitizeMessageForLog } from "../../utils/logger";
import { listBaileysInbound, persistBaileysInbound, removeBaileysInbound } from "./BaileysInboundJournal";

import {
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
  GroupMetadata,
  jidNormalizedUser,
  delay,
  MediaType,
  MessageUpsertType,
  proto,
  WAMessage,
  WAMessageStubType,
  WAMessageUpdate,
  WASocket,
  downloadContentFromMessage,
  AnyMessageContent,
  generateWAMessageContent,
  generateWAMessageFromContent,
  normalizeMessageContent
} from "@whiskeysockets/baileys";
import {
  extractBaileysCtwa,
  persistCtwaAttribution
} from "../AdsServices/CtwaAttributionService";
import Contact from "../../models/Contact";
import Ticket from "../../models/Ticket";
import Message from "../../models/Message";
import { Mutex } from "async-mutex";
import { getIO } from "../../libs/socket";
import CreateMessageService from "../MessageServices/CreateMessageService";
import { safeNormalizePhoneNumber, isRealPhoneNumber, isLidEcho, MAX_PHONE_DIGITS } from "../../utils/phone";
import CreateOrUpdateContactService from "../ContactServices/CreateOrUpdateContactService";
import UpsertParticipantContactService from "../ContactServices/UpsertParticipantContactService";
import FindOrCreateTicketService from "../TicketServices/FindOrCreateTicketService";
import { resolveMessageContact, resolveGroupContact } from "../ContactResolution/ContactResolverService";
import ShowWhatsAppService from "../WhatsappService/ShowWhatsAppService";
import { debounce } from "../../helpers/Debounce";
import UpdateTicketService from "../TicketServices/UpdateTicketService";
import { ticketEventBus } from "../TicketServices/TicketEventBus";
import { messageEventBus } from "../MessageServices/MessageEventBus";
import { emitTicketUpdateSimple } from "../../helpers/emitTicketUpdate";
import removeCampaignMarkerTags from "../../helpers/removeCampaignMarkerTags";
import formatBody from "../../helpers/Mustache";
import TicketTraking from "../../models/TicketTraking";
import UserRating from "../../models/UserRating";
import SendWhatsAppMessage from "./SendWhatsAppMessage";
import sendFaceMessage from "../FacebookServices/sendFacebookMessage";
import moment from "moment";
import Queue from "../../models/Queue";
import { detectUrl, getLinkPreview, LinkPreviewData } from "./LinkPreviewService";

// =============================================================================
// LOCK POR JID - Evita condição de corrida na criação de contatos
// =============================================================================
// Mapa de locks por JID para garantir que apenas uma thread por vez
// possa criar contato para o mesmo JID
type JidLockEntry = { mutex: Mutex; references: number };
const jidLocks = new Map<string, JidLockEntry>();

/**
 * Executa uma função com lock por JID
 */
const withJidLock = async <T>(jid: string, fn: () => Promise<T>): Promise<T> => {
  const normalizedJid = jidNormalizedUser(jid);
  let entry = jidLocks.get(normalizedJid);
  if (!entry) {
    entry = { mutex: new Mutex(), references: 0 };
    jidLocks.set(normalizedJid, entry);
  }

  entry.references += 1;
  try {
    return await entry.mutex.runExclusive(fn);
  } finally {
    entry.references -= 1;
    if (entry.references === 0 && jidLocks.get(normalizedJid) === entry) {
      jidLocks.delete(normalizedJid);
    }
  }
};
import FindOrCreateATicketTrakingService from "../TicketServices/FindOrCreateATicketTrakingService";

// Mutex global compartilhado para evitar race conditions na criação de tickets
// Um mutex por companyId para não bloquear mensagens de empresas diferentes
const ticketMutexes = new Map<number, Mutex>();

function getTicketMutex(companyId: number): Mutex {
  if (!ticketMutexes.has(companyId)) {
    ticketMutexes.set(companyId, new Mutex());
  }
  return ticketMutexes.get(companyId)!;
}
import VerifyCurrentSchedule from "../CompanyService/VerifyCurrentSchedule";
import Campaign from "../../models/Campaign";
import QueueAutoFileService from "../QueueServices/QueueAutoFileService";
import CampaignShipping from "../../models/CampaignShipping";
import { Op } from "sequelize";
import { campaignQueue, parseToMilliseconds, randomValue } from "../../queues";
import User from "../../models/User";
import { sayChatbot } from "./ChatBotListener";
import MarkDeleteWhatsAppMessage from "./MarkDeleteWhatsAppMessage";
import UpdateMessageService from "../MessageServices/UpdateMessageService";
import ListUserQueueServices from "../UserQueueServices/ListUserQueueServices";
import cacheLayer from "../../libs/cache";
import { withCache } from "../../utils/serviceCache";
import { addLogs } from "../../helpers/addLogs";
import SendWhatsAppMedia, { getMessageOptions } from "./SendWhatsAppMedia";
import QueueRAGService from "../QueueServices/QueueRAGService";
import SignalErrorHandler from "./SignalErrorHandler";

import ShowQueueIntegrationService from "../QueueIntegrationServices/ShowQueueIntegrationService";
import { createDialogflowSessionWithModel } from "../QueueIntegrationServices/CreateSessionDialogflow";
import { queryDialogFlow } from "../QueueIntegrationServices/QueryDialogflow";
import CompaniesSettings from "../../models/CompaniesSettings";
import CreateLogTicketService from "../TicketServices/CreateLogTicketService";
import Whatsapp from "../../models/Whatsapp";
import QueueIntegrations from "../../models/QueueIntegrations";
import ShowFileService from "../FileServices/ShowService";

import OpenAI from "openai";
import ffmpeg from "fluent-ffmpeg";
import ffmpegPath from "@ffmpeg-installer/ffmpeg";
import {
  SpeechConfig,
  SpeechSynthesizer,
  AudioConfig
} from "microsoft-cognitiveservices-speech-sdk";
import typebotListener from "../TypebotServices/typebotListener";
import Tag from "../../models/Tag";
import TicketTag from "../../models/TicketTag";
import ContactTag from "../../models/ContactTag";
import pino from "pino";
import BullQueues from "../../libs/queue";
import { Transform } from "stream";
import { msgDB } from "../../libs/wbot";
import { CheckSettings1, CheckCompanySetting } from "../../helpers/CheckSettings";
import { title } from "process";
import { FlowBuilderModel } from "../../models/FlowBuilder";
import { IConnections, INodes } from "../WebhookService/DispatchWebHookService";
import { FlowDefaultModel } from "../../models/FlowDefault";
import { ActionsWebhookService } from "../WebhookService/ActionsWebhookService";
import { WebhookModel } from "../../models/Webhook";
import { add, differenceInMilliseconds } from "date-fns";
import { FlowCampaignModel } from "../../models/FlowCampaign";
import ShowTicketService from "../TicketServices/ShowTicketService";
import { handleOpenAi } from "../IntegrationsServices/OpenAiService";
import { IOpenAi } from "../../@types/openai";

const os = require("os");

ffmpeg.setFfmpegPath(ffmpegPath.path);

const DEBUG_WBOT_LOGS = process.env.WBOT_DEBUG === "true";
const debugLog = (...args: unknown[]): void => {
  if (DEBUG_WBOT_LOGS) {
    logger.debug({ scope: "wbot", payload: args });
  }
};

const request = require("request");

let i = 0;

setInterval(() => {
  i = 0;
}, 5000);

type Session = WASocket & {
  id?: number;
};

interface ImessageUpsert {
  messages: proto.IWebMessageInfo[];
  type: MessageUpsertType;
}

interface IMe {
  name: string;
  id: string;
}

interface SessionOpenAi extends OpenAI {
  id?: number;
}
const sessionsOpenAi: SessionOpenAi[] = [];

// Throttle de presence.update: guarda o último emit por chat/participante/tipo
// para evitar flood de eventos de "digitando..." no namespace
const presenceLastEmit = new Map<string, number>();
const PRESENCE_THROTTLE_MS = 500;
const PRESENCE_MAP_MAX_SIZE = 500;
const PRESENCE_ENTRY_MAX_AGE_MS = 10 * 1000;

const writeFileAsync = promisify(writeFile);

interface GroupMetadataCacheEntry {
  subject: string;
  expiresAt: number;
}

const GROUP_METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const GROUP_METADATA_RATE_LIMIT_BACKOFF_MS = 30 * 1000;
const groupMetadataCache = new Map<string, GroupMetadataCacheEntry>();
const groupMetadataBackoffUntil = new Map<string, number>();

// CLEANUP AUTOMÁTICO: remover entradas de backoff expiradas a cada hora
// Cada grupo/JID gera uma entrada; com muitos grupos acumula indefinidamente
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of groupMetadataBackoffUntil.entries()) {
    if (v < now) { groupMetadataBackoffUntil.delete(k); removed++; }
  }
  // groupMetadataCache: remover entradas expiradas
  for (const [k, entry] of groupMetadataCache.entries()) {
    if ((entry as any).expiresAt < now) { groupMetadataCache.delete(k); removed++; }
  }
  if (removed > 0) {
    logger.debug(`[wbotMessageListener] Cleanup: ${removed} entradas expiradas de groupMetadataCache/backoff removidas`);
  }
}, 60 * 60 * 1000).unref();

const getFallbackGroupName = (remoteJid: string): string => {
  if (!remoteJid) return "Grupo";
  return remoteJid.split("@")[0] || remoteJid;
};

const getGroupMetadataFromCache = (remoteJid: string): GroupMetadataCacheEntry | undefined => {
  const entry = groupMetadataCache.get(remoteJid);
  if (!entry) return undefined;
  if (entry.expiresAt > Date.now()) {
    return entry;
  }
  groupMetadataCache.delete(remoteJid);
  return undefined;
};

const setGroupMetadataCache = (remoteJid: string, subject: string): void => {
  groupMetadataCache.set(remoteJid, {
    subject,
    expiresAt: Date.now() + GROUP_METADATA_CACHE_TTL_MS
  });
};

const shouldBackoffGroupMetadata = (remoteJid: string): boolean => {
  const until = groupMetadataBackoffUntil.get(remoteJid);
  if (!until) return false;
  if (until > Date.now()) {
    return true;
  }
  groupMetadataBackoffUntil.delete(remoteJid);
  return false;
};

const registerGroupMetadataBackoff = (remoteJid: string): void => {
  groupMetadataBackoffUntil.set(remoteJid, Date.now() + GROUP_METADATA_RATE_LIMIT_BACKOFF_MS);
};

const isRateLimitError = (error: any): boolean => {
  if (!error) return false;
  const dataCode = error?.data;
  const outputCode = error?.output?.statusCode;
  const message: string = error?.message || "";
  return dataCode === 429 || outputCode === 429 || message.includes("rate-overlimit") || message.includes("overlimit");
};

/**
 * Garante que o contato individual do participante de grupo existe e tem avatar.
 * Busca ou cria contato pelo participantJid e atualiza profilePicUrl.
 * Retorna o contato individual ou null se não for possível resolver.
 */
const ensureParticipantContact = async (
  participantJid: string,
  pushName: string | undefined,
  wbot: Session,
  companyId: number,
  whatsappId: number
): Promise<Contact | null> => {
  if (!participantJid) return null;

  const isLid = participantJid.includes("@lid");
  const rawNumber = participantJid.split("@")[0].replace(/\D/g, "");
  let resolvedNumber = !isLid && rawNumber.length >= 10 && rawNumber.length <= 13
    ? rawNumber
    : "";
  let resolvedName = pushName;
  let profilePicUrl: string | undefined;

  try {
    if (isLid && !resolvedNumber) {
      try {
        const lidStore = (wbot as any).signalRepository?.lidMapping;
        if (lidStore?.getPNForLID) {
          const lidId = participantJid.replace("@lid", "");
          const resolvedPN = await lidStore.getPNForLID(lidId);
          if (resolvedPN) {
            const pnDigits = resolvedPN.replace(/\D/g, "");
            if (pnDigits.length >= 10 && pnDigits.length <= 13) {
              resolvedNumber = pnDigits;

              try {
                const LidMapping = require("../../models/LidMapping").default;
                await LidMapping.upsert({
                  lid: participantJid,
                  phoneNumber: pnDigits,
                  companyId,
                  whatsappId,
                  source: "ensureParticipantContact",
                  confidence: 0.9
                });
              } catch (e) { }
            }
          }
        }
      } catch (e) { }
    }

    if (!resolvedName) {
      try {
        const storeContact = (wbot as any).store?.contacts?.[participantJid];
        if (storeContact) {
          if (!resolvedNumber && storeContact.phoneNumber) {
            const pnDigits = String(storeContact.phoneNumber).replace(/\D/g, "");
            if (pnDigits.length >= 10 && pnDigits.length <= 13) {
              resolvedNumber = pnDigits;
            }
          }

          resolvedName =
            storeContact.notify ||
            storeContact.name ||
            storeContact.verifiedName ||
            resolvedName;
        }
      } catch (e) { }
    }

    try {
      const storeContact = (wbot as any).store?.contacts?.[participantJid];
      if (storeContact?.imgUrl && storeContact.imgUrl !== "changed" && storeContact.imgUrl.startsWith("http")) {
        profilePicUrl = storeContact.imgUrl;
      }
    } catch (storeErr) { }
    // Remoção do fetch bloqueante do Baileys aqui.
    // O RefreshContactAvatarService no background cuidará disso.

    if (!resolvedNumber && !resolvedName && rawNumber.length >= 10 && rawNumber.length <= 13) {
      resolvedNumber = rawNumber;
    }

    const contact = await UpsertParticipantContactService({
      participantJid,
      participantName: resolvedName,
      participantNumber: resolvedNumber || rawNumber,
      profilePicUrl,
      companyId,
      whatsappId
    });

    if (contact) {
      logger.debug(`[ensureParticipantContact] Contato garantido para participante ${participantJid} - ID: ${contact.id}`);
    }

    return contact;
  } catch (err) {
    logger.warn(`[ensureParticipantContact] Erro ao processar participante ${participantJid}: ${err}`);
    return null;
  }
};

function removeFile(directory) {
  fs.unlink(directory, error => {
    if (error) throw error;
  });
}

const getTimestampMessage = (msgTimestamp: any): number => {
  if (!msgTimestamp) return 0;
  // Baileys v7 rc.10+: messageTimestamp pode ser objeto Long {low, high, unsigned}
  if (typeof msgTimestamp === "object" && msgTimestamp !== null) {
    if (typeof msgTimestamp.low === "number") return msgTimestamp.low;
    if (typeof msgTimestamp.toNumber === "function") return msgTimestamp.toNumber();
  }
  return Number(msgTimestamp) || 0;
};

const multVecardGet = function (param: any) {
  let output = " ";

  let name = param
    .split("\n")[2]
    .replace(";;;", "\n")
    .replace("N:", "")
    .replace(";", "")
    .replace(";", " ")
    .replace(";;", " ")
    .replace("\n", "");
  let inicio = param.split("\n")[4].indexOf("=");
  let fim = param.split("\n")[4].indexOf(":");
  let contact = param
    .split("\n")[4]
    .substring(inicio + 1, fim)
    .replace(";", "");
  let contactSemWhats = param.split("\n")[4].replace("item1.TEL:", "");
  //console.log(contact);
  if (contact != "item1.TEL") {
    output = output + name + ": 📞" + contact + "" + "\n";
  } else output = output + name + ": 📞" + contactSemWhats + "" + "\n";
  return output;
};

const contactsArrayMessageGet = (msg: any) => {
  let contactsArray = msg.message?.contactsArrayMessage?.contacts;
  let vcardMulti = contactsArray.map(function (item, indice) {
    return item.vcard;
  });

  let bodymessage = ``;
  vcardMulti.forEach(function (vcard, indice) {
    bodymessage += vcard + "\n\n" + "";
  });

  let contacts = bodymessage.split("BEGIN:");

  contacts.shift();
  let finalContacts = "";
  for (let contact of contacts) {
    finalContacts = finalContacts + multVecardGet(contact);
  }

  return finalContacts;
};

const getTypeMessage = (msg: proto.IWebMessageInfo): string => {
  const msgType = getContentType(msg.message);
  
  // Link preview: externalAdReply (anúncios) ou matchedText (links normais)
  if (msg.message?.extendedTextMessage?.contextInfo) {
    const ctx: any = msg.message.extendedTextMessage.contextInfo;
    if (ctx.externalAdReply || (ctx.matchedText && (ctx.previewType === 'VIDEO' || ctx.previewType === 'PHOTO'))) {
      return 'adMetaPreview';
    }
  }
  
  if (msg.message?.viewOnceMessageV2) {
    return "viewOnceMessageV2";
  }
  return msgType;
};
const getAd = (msg: any): string => {
  if (
    msg.key.fromMe &&
    msg.message?.listResponseMessage?.contextInfo?.externalAdReply
  ) {
    let bodyMessage = `*${msg.message?.listResponseMessage?.contextInfo?.externalAdReply?.title}*`;

    bodyMessage += `\n\n${msg.message?.listResponseMessage?.contextInfo?.externalAdReply?.body}`;

    return bodyMessage;
  }
};

const getBodyButton = (msg: any): string => {
  try {
    if (
      msg?.messageType === "buttonsMessage" ||
      msg?.message?.buttonsMessage?.contentText
    ) {
      let bodyMessage = `[BUTTON]\n\n*${msg?.message?.buttonsMessage?.contentText}*\n\n`;
      // eslint-disable-next-line no-restricted-syntax
      for (const button of msg.message?.buttonsMessage?.buttons) {
        bodyMessage += `*${button.buttonId}* - ${button.buttonText.displayText}\n`;
      }

      return bodyMessage;
    }
    if (msg?.messageType === "viewOnceMessage" || msg?.message?.viewOnceMessage?.message?.interactiveMessage) {
      let bodyMessage = '';
      const buttons =
        msg?.message?.viewOnceMessage?.message?.interactiveMessage?.nativeFlowMessage?.buttons;

      const bodyTextWithPix = buttons?.[0]?.name === 'review_and_pay';
      const bodyTextWithButtons = msg?.message?.viewOnceMessage?.message?.interactiveMessage?.body?.text;

      if (bodyTextWithPix) {
        bodyMessage += `[PIX]`;
      } else
        if (bodyTextWithButtons) {
          bodyMessage += `[BOTOES]`;
        }

      return bodyMessage;
    }

    if (msg?.messageType === "interactiveMessage" || msg?.message?.interactiveMessage) {
      let bodyMessage = '';


      // Verifica se há botões na mensagem
      const buttons = msg?.message?.interactiveMessage?.nativeFlowMessage?.buttons;


      // Verifica se buttons é um array e se contém o botão 'reviewand_pay'
      const bodyTextWithPix = Array.isArray(buttons) && buttons.some(button => button.name = 'review_and_pay');

      if (bodyTextWithPix) {
        bodyMessage += `[PIX]`;

      } else {

      }

      // Log do bodyMessage final antes do retorno

      // Retornar bodyMessage se não estiver vazio
      return bodyMessage || null; // Verifique se este ponto é alcançado
    }

    if (msg?.messageType === "viewOnceMessage" || msg?.message?.viewOnceMessage?.message?.interactiveMessage) {
      let bodyMessage = '';

      // Verifica se é uma mensagem de PIX (PIX)
      const bodyTextWithPix = msg?.message?.viewOnceMessage?.message?.interactiveMessage?.header?.title;
      // Verifica se é uma mensagem com botões (BOTOES)
      const bodyTextWithButtons = msg?.message?.viewOnceMessage?.message?.interactiveMessage?.body?.text;

      if (bodyTextWithPix) {
        bodyMessage += `[PIX]`;
      } else
        if (bodyTextWithButtons) {
          bodyMessage += `[BOTOES]`;
        }

      return bodyMessage;
    }


    if (msg?.messageType === "listMessage" || msg?.message?.listMessage?.description) {
      let bodyMessage = `[LIST]\n\n`;
      bodyMessage += msg?.message?.listMessage?.title ? `*${msg?.message?.listMessage?.title}**\n` : 'sem titulo\n';
      bodyMessage += msg?.message?.listMessage?.description ? `*${msg?.message?.listMessage?.description}*\n\n` : 'sem descrição\n\n';
      bodyMessage += msg?.message?.listMessage?.footerText ? `${msg?.message?.listMessage?.footerText}\n\n` : '\n\n';
      const sections = msg?.message?.listMessage?.sections;
      if (sections && sections.length > 0) {
        for (const section of sections) {
          bodyMessage += section?.title ? `*${section.title}*\n` : 'Sem titulo';
          const rows = section?.rows;
          if (rows && rows.length > 0) {
            for (const row of rows) {
              const rowTitle = row?.title || '';
              const rowDescription = row?.description || 'Sem descrição';
              const rowId = row?.rowId || '';
              bodyMessage += `${rowTitle} - ${rowDescription} - ${rowId}\n`;
            }
          }
          bodyMessage += `\n`;
        }
      }
      return bodyMessage;
    }

  } catch (error) {
    logger.error(error);
  }
};

const getBodyPIX = (msg: any): string => {
  try {
    // Verifica se é uma mensagem interativa
    if (msg?.messageType === "interactiveMessage" || msg?.message?.interactiveMessage) {
      let bodyMessage = '[PIX]'; // Inicializa bodyMessage com [PIX]


      // Verifica se há botões na mensagem
      const buttons = msg?.message?.interactiveMessage?.nativeFlowMessage?.buttons;


      // Se buttons existe e contém o botão 'review_and_pay'
      const bodyTextWithPix = Array.isArray(buttons) && buttons.some(button => button.name = 'review_and_pay');

      // Se o botão específico foi encontrado
      if (bodyTextWithPix) {

      } else {

        return ''; // Retorna vazio se não encontrar o botão
      }

      // Log do bodyMessage final antes do retorno

      return bodyMessage; // Retorna [PIX]
    }
  } catch (error) {
    console.error("Erro ao processar mensagem:", error);
  }

  return ''; // Retorna uma string vazia se a condição inicial não for satisfeita
};

const msgLocation = (image, latitude, longitude) => {
  if (image) {
    var b64 = Buffer.from(image).toString("base64");

    let data = `data:image/png;base64, ${b64} | https://maps.google.com/maps?q=${latitude}%2C${longitude}&z=17&hl=pt-BR|${latitude}, ${longitude} `;
    return data;
  }
};

const buildMessageDataJson = (
  msg: proto.IWebMessageInfo,
  linkPreview?: (LinkPreviewData & { sourceUrl?: string; messageText?: string }) | null
): string => {
  if (!linkPreview) {
    return JSON.stringify(msg);
  }

  try {
    const payload = JSON.parse(JSON.stringify(msg));
    payload.__linkPreview = {
      title: linkPreview.title || "",
      description: linkPreview.description || "",
      image: linkPreview.image || "",
      url: linkPreview.url || "",
      sourceUrl: linkPreview.sourceUrl || linkPreview.url || "",
      messageText: linkPreview.messageText || ""
    };
    return JSON.stringify(payload);
  } catch (error) {
    logger.warn(`[buildMessageDataJson] Falha ao anexar link preview ao payload: ${(error as Error)?.message}`);
    return JSON.stringify(msg);
  }
};

export const getBodyMessage = (msg: proto.IWebMessageInfo): string | null => {
  try {
    let type = getTypeMessage(msg);

    // Log resumido para debug (evita dump de base64 no terminal)
    if (type === undefined) {
      logger.warn(`[getBodyMessage] Tipo de mensagem indefinido. Key: ${msg?.key?.id}`);
    }

    const types = {
      conversation: msg.message?.conversation,
      imageMessage: msg.message?.imageMessage?.caption,
      videoMessage: msg.message?.videoMessage?.caption,
      ptvMessage: msg.message?.ptvMessage?.caption,
      extendedTextMessage: msg?.message?.extendedTextMessage?.text,
      buttonsResponseMessage:
        msg.message?.buttonsResponseMessage?.selectedDisplayText ||
        msg.message?.buttonsResponseMessage?.selectedButtonId ||
        "🔘 Resposta de botão",
      listResponseMessage:
        msg.message?.listResponseMessage?.title ||
        msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
        msg.message?.listResponseMessage?.description ||
        "📋 Opção selecionada",
      templateButtonReplyMessage:
        msg.message?.templateButtonReplyMessage?.selectedId ||
        msg.message?.templateButtonReplyMessage?.selectedDisplayText ||
        "🎯 Resposta de template",
      messageContextInfo:
        msg.message?.buttonsResponseMessage?.selectedButtonId ||
        msg.message?.listResponseMessage?.title ||
        "Resposta interativa",
      buttonsMessage:
        getBodyButton(msg) || msg.message?.listResponseMessage?.title,
      stickerMessage: "sticker",
      contactMessage: msg.message?.contactMessage?.vcard,
      contactsArrayMessage:
        msg.message?.contactsArrayMessage?.contacts &&
        contactsArrayMessageGet(msg),
      //locationMessage: `Latitude: ${msg.message.locationMessage?.degreesLatitude} - Longitude: ${msg.message.locationMessage?.degreesLongitude}`,
      locationMessage: msgLocation(
        msg.message?.locationMessage?.jpegThumbnail,
        msg.message?.locationMessage?.degreesLatitude,
        msg.message?.locationMessage?.degreesLongitude
      ),
      liveLocationMessage: `Latitude: ${msg.message?.liveLocationMessage?.degreesLatitude} - Longitude: ${msg.message?.liveLocationMessage?.degreesLongitude}`,
      documentMessage: msg.message?.documentMessage?.caption,
      audioMessage: "Áudio",
      interactiveMessage: getBodyPIX(msg),
      listMessage:
        getBodyButton(msg) || msg.message?.listResponseMessage?.title,
      viewOnceMessage: getBodyButton(msg) || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId,
      reactionMessage: msg.message?.reactionMessage?.text || "reaction",
      senderKeyDistributionMessage:
        msg?.message?.senderKeyDistributionMessage
          ?.axolotlSenderKeyDistributionMessage,
      documentWithCaptionMessage:
        msg.message?.documentWithCaptionMessage?.message?.documentMessage
          ?.caption,
      viewOnceMessageV2:
        msg.message?.viewOnceMessageV2?.message?.imageMessage?.caption,
      adMetaPreview: (() => {
        const ctx: any = msg.message?.extendedTextMessage?.contextInfo;
        if (!ctx) {
          return msg.message?.extendedTextMessage?.text || null;
        }
        
        logger.debug(`[adMetaPreview] contextInfo encontrado: ${JSON.stringify({
          hasExternalAdReply: !!ctx.externalAdReply,
          hasMatchedText: !!ctx.matchedText,
          matchedText: ctx.matchedText,
          hasJpegThumbnail: !!msg.message?.extendedTextMessage?.jpegThumbnail,
          thumbnailDirectPath: ctx.thumbnailDirectPath
        })}`);

        return (
          msg.message?.extendedTextMessage?.text ||
          ctx.externalAdReply?.sourceUrl ||
          ctx.matchedText ||
          null
        );
      })(),
      editedMessage:
        msg?.message?.protocolMessage?.editedMessage?.conversation ||
        msg?.message?.editedMessage?.message?.protocolMessage?.editedMessage
          ?.conversation,
      ephemeralMessage:
        msg.message?.ephemeralMessage?.message?.extendedTextMessage?.text,
      imageWhitCaptionMessage:
        msg?.message?.ephemeralMessage?.message?.imageMessage,
      highlyStructuredMessage: msg.message?.highlyStructuredMessage,
      protocolMessage:
        msg?.message?.protocolMessage?.editedMessage?.conversation,
      advertising:
        getAd(msg) ||
        msg.message?.listResponseMessage?.contextInfo?.externalAdReply?.title,
      pollCreationMessageV3: msg?.message?.pollCreationMessageV3 ? `*Enquete*\n${msg.message.pollCreationMessageV3.name}\n\n${msg.message.pollCreationMessageV3.options.map(option => option.optionName).join('\n')}` : null,
      eventMessage: msg?.message?.eventMessage?.name ? `*Nome do Evento: ${msg.message.eventMessage.name}*\n` : 'sem nome do evento\n',
      secretEncryptedMessage: null,
      templateMessage: (()  => {
        const tm = msg?.message?.templateMessage;
        if (!tm) return '[Mensagem Template]';
        
        const template: any = tm.hydratedTemplate || tm.hydratedFourRowTemplate || tm.fourRowTemplate;
        if (!template) return '[Mensagem Template]';
        
        let bodyMessage = '';
        
        // Texto principal
        const contentText = template.hydratedContentText || template.title || '';
        if (contentText) {
          bodyMessage += contentText;
        }
        
        // Footer
        const footerText = template.hydratedFooterText || '';
        if (footerText) {
          bodyMessage += `\n\n${footerText}`;
        }
        
        // Botões
        if (template.hydratedButtons && template.hydratedButtons.length > 0) {
          bodyMessage += '\n\n[BOTÕES]';
          template.hydratedButtons.forEach((btn: any, idx: number) => {
            if (btn.quickReplyButton) {
              bodyMessage += `\n${idx + 1}. ${btn.quickReplyButton.displayText}`;
            } else if (btn.urlButton) {
              bodyMessage += `\n${idx + 1}. 🔗 ${btn.urlButton.displayText}`;
            } else if (btn.callButton) {
              bodyMessage += `\n${idx + 1}. 📞 ${btn.callButton.displayText}`;
            }
          });
        }
        
        return bodyMessage || '[Mensagem Template]';
      })(),
    };

    const objKey = Object.keys(types).find(key => key === type);

    if (!objKey) {
      logger.warn(
        `#### Nao achou o type 152: ${type} ${JSON.stringify(sanitizeMessageForLog(msg.message))}`
      );
      Sentry.setExtra("Mensagem", { BodyMsg: msg.message, msg: sanitizeMessageForLog(msg), type });
      Sentry.captureException(
        new Error("Novo Tipo de Mensagem em getTypeMessage")
      );
    }
    return types[type];
  } catch (error) {
    Sentry.setExtra("Error getTypeMessage", { msg, BodyMsg: msg.message });
    Sentry.captureException(error);
    console.log(error);
  }
};

export const getQuotedMessage = (msg: proto.IWebMessageInfo) => {
  const body = extractMessageContent(msg.message)[
    Object.keys(msg?.message).values().next().value
  ];

  if (!body?.contextInfo?.quotedMessage) return;
  const quoted = extractMessageContent(
    body?.contextInfo?.quotedMessage[
    Object.keys(body?.contextInfo?.quotedMessage).values().next().value
    ]
  );

  return quoted;
};

export const getQuotedMessageId = (msg: proto.IWebMessageInfo) => {
  logger.info(`[getQuotedMessageId] Iniciando extração - msg.message keys: ${Object.keys(msg?.message || {}).join(', ')}`);
  
  const messageContent = extractMessageContent(msg.message);
  logger.info(`[getQuotedMessageId] messageContent keys: ${Object.keys(messageContent || {}).join(', ')}`);
  
  const firstKey = Object.keys(msg?.message || {}).values().next().value;
  logger.info(`[getQuotedMessageId] firstKey: ${firstKey}`);
  
  const body = messageContent[firstKey];
  logger.info(`[getQuotedMessageId] body extraído: ${JSON.stringify(body ? Object.keys(body) : 'NULL')}`);
  logger.info(`[getQuotedMessageId] body.contextInfo: ${body?.contextInfo ? 'EXISTE' : 'NULL'}`);
  
  // Log completo do contextInfo para identificar onde está o stanzaId
  if (body?.contextInfo) {
    logger.info(`[getQuotedMessageId] contextInfo COMPLETO: ${JSON.stringify(body.contextInfo, null, 2)}`);
    
    // Verificar se tem quotedMessage (pode ser Story/Status)
    if (body.contextInfo.quotedMessage) {
      logger.info(`[getQuotedMessageId] quotedMessage encontrado - pode ser Story/Status`);
      logger.info(`[getQuotedMessageId] quotedMessage keys: ${Object.keys(body.contextInfo.quotedMessage).join(', ')}`);
    }
  }
  
  logger.info(`[getQuotedMessageId] body.contextInfo.stanzaId: ${body?.contextInfo?.stanzaId || 'NULL'}`);
  
  let reaction = msg?.message?.reactionMessage
    ? msg?.message?.reactionMessage?.key?.id
    : "";

  const result = reaction ? reaction : body?.contextInfo?.stanzaId;
  logger.info(`[getQuotedMessageId] Resultado final: ${result || 'NULL'}`);
  
  return result;
};

const getMeSocket = (wbot: Session): IMe => {
  return {
    id: jidNormalizedUser((wbot as WASocket).user.id),
    name: (wbot as WASocket).user.name
  };
};

const getSenderMessage = (
  msg: proto.IWebMessageInfo,
  wbot: Session
): string => {
  const me = getMeSocket(wbot);
  if (msg.key.fromMe) return me.id;

  const senderId =
    msg.participant || msg.key.participant || msg.key.remoteJid || undefined;

  return senderId && jidNormalizedUser(senderId);
};

const getContactMessage = async (msg: proto.IWebMessageInfo, wbot: Session) => {
  const isGroup = msg.key.remoteJid.includes("g.us");
  const remoteJid = msg.key.remoteJid;
  const rawNumber = remoteJid.replace(/\D/g, "");
  const participantJid = msg.participant || msg.key.participant;
  const participantDigits = participantJid ? participantJid.replace(/\D/g, "") : "";
  const isLid = remoteJid?.includes("@lid");

  // =================================================================
  // BAILEYS v7: Usar remoteJidAlt e participantAlt quando disponíveis
  // Esses campos fornecem o JID alternativo (PN se LID, ou LID se PN)
  // =================================================================
  const remoteJidAlt = (msg.key as any).remoteJidAlt;
  const participantAlt = (msg.key as any).participantAlt;

  // Se temos remoteJidAlt com PN válido e o remoteJid é LID, usar o Alt
  if (isLid && remoteJidAlt && remoteJidAlt.includes("@s.whatsapp.net")) {
    const altDigits = remoteJidAlt.replace(/\D/g, "");
    // GUARD: Rejeitar se altJid é apenas eco dos dígitos do LID
    if (altDigits.length >= 10 && altDigits.length <= 13 && !isLidEcho(altDigits, remoteJid)) {
      debugLog("[getContactMessage] Usando remoteJidAlt (PN) ao invés de LID", {
        originalLid: remoteJid,
        remoteJidAlt,
        altDigits
      });

      // Salvar mapeamento LID → PN para uso futuro
      try {
        const LidMapping = require("../../models/LidMapping").default;
        const companyId = (wbot as any).companyId || 1;
        await LidMapping.upsert({
          lid: remoteJid,
          phoneNumber: altDigits,
          companyId,
          whatsappId: wbot.id,
          source: "baileys_remoteJidAlt",
          confidence: 0.95
        });
      } catch (e) {
        // Ignorar erros de persistência
      }

      return {
        id: remoteJidAlt,
        name: msg.pushName || altDigits,
        lidJid: remoteJid // Guardar LID original para referência
      };
    }
  }

  // Se temos participantAlt com PN válido e o participant é LID, usar o Alt
  if (participantJid?.includes("@lid") && participantAlt && participantAlt.includes("@s.whatsapp.net")) {
    const altDigits = participantAlt.replace(/\D/g, "");
    if (altDigits.length >= 10 && altDigits.length <= 13) {
      debugLog("[getContactMessage] Usando participantAlt (PN) ao invés de LID", {
        originalLid: participantJid,
        participantAlt,
        altDigits
      });

      // Salvar mapeamento LID → PN para uso futuro
      try {
        const LidMapping = require("../../models/LidMapping").default;
        const companyId = (wbot as any).companyId || 1;
        await LidMapping.upsert({
          lid: participantJid,
          phoneNumber: altDigits,
          companyId,
          whatsappId: wbot.id
        });
      } catch (e) {
        // Ignorar erros de persistência
      }
    }
  }

  const looksPhoneLike = (digits: string) => digits.length >= 10 && digits.length <= 13;

  // CORREÇÃO CRÍTICA: Para mensagens de GRUPOS, sempre usar participant
  // O remoteJid em grupos é o ID do grupo (xxxxx@g.us), não o número do contato
  let contactJid;

  if (isGroup) {
    // Em grupos, SEMPRE usar participant (quem enviou a mensagem)
    if (!participantJid) {
      debugLog("[getContactMessage] ERRO: Mensagem de grupo sem participant", {
        remoteJid,
        msgKey: msg.key
      });
      return { id: remoteJid, name: "Grupo" };
    }

    // Validar se participant é um número válido
    // VALIDAÇÃO CRÍTICA: Rejeitar IDs Meta (> 13 dígitos) explicitamente
    if (participantDigits.length > 13) {
      debugLog("[getContactMessage] REJEITADO: Participant é um ID Meta (muito longo)", {
        participantJid,
        participantDigits,
        length: participantDigits.length
      });
      // Retornar dados do GRUPO como fallback, não do participant inválido
      return {
        id: remoteJid,
        name: msg.pushName || "Participante de Grupo",
        isGroupParticipant: true,
        participantName: msg.pushName // Guardar nome para uso futuro
      };
    }

    if (!looksPhoneLike(participantDigits)) {
      debugLog("[getContactMessage] AVISO: Participant de grupo com formato inválido", {
        participantJid,
        participantDigits,
        length: participantDigits.length
      });
      // Tentar extrair número do JID mesmo assim
      const jidParts = participantJid.split('@')[0];
      const cleanJid = jidParts.replace(/\D/g, "");
      if (looksPhoneLike(cleanJid)) {
        contactJid = `${cleanJid}@s.whatsapp.net`;
        debugLog("[getContactMessage] Número extraído do JID", { contactJid });
      } else {
        // Número inválido, retornar dados do grupo como fallback
        debugLog("[getContactMessage] AVISO: Impossível extrair número válido, usando grupo como fallback", {
          participantJid,
          cleanJid,
          length: cleanJid.length
        });
        return {
          id: remoteJid,
          name: msg.pushName || "Participante de Grupo",
          isGroupParticipant: true,
          participantName: msg.pushName
        };
      }
    } else {
      contactJid = participantJid;

      // =================================================================
      // TENTATIVA DE RESOLUÇÃO DE LID EM GRUPO
      // Se o participant for um LID ou tiver > 13 digitos, tentar resolver
      // =================================================================
      const isLidParticipant = participantJid.includes("@lid");
      if (isLidParticipant) {
        debugLog("[getContactMessage] Tentando resolver LID de participante de grupo", { participantJid });
        let resolvedIdentity = null;

        // 1. Tentar resolver via signalRepository (Baileys v7)
        try {
          const lidStore = (wbot as any).signalRepository?.lidMapping;
          if (lidStore?.getPNForLID) {
            const lidId = participantJid.replace("@lid", "");
            const resolvedPN = await lidStore.getPNForLID(lidId);
            if (resolvedPN) {
              const pnDigits = resolvedPN.replace(/\D/g, "");
              if (looksPhoneLike(pnDigits)) {
                resolvedIdentity = resolvedPN.includes("@") ? resolvedPN : `${pnDigits}@s.whatsapp.net`;
                logger.info("[getContactMessage] Participant LID resolvido via signalRepository", {
                  originalLid: participantJid,
                  resolvedIdentity
                });

                // Salvar mapping
                try {
                  const LidMapping = require("../../models/LidMapping").default;
                  const companyId = (wbot as any).companyId || 1;
                  await LidMapping.upsert({
                    lid: participantJid,
                    phoneNumber: pnDigits,
                    companyId,
                    whatsappId: wbot.id
                  });
                } catch (e) { }
              }
            }
          }
        } catch (e) { }

        // 2. Tentar LidMapping (banco)
        if (!resolvedIdentity) {
          try {
            const LidMapping = require("../../models/LidMapping").default;
            const companyId = (wbot as any).companyId || 1;
            const savedMapping = await LidMapping.findOne({
              where: { lid: participantJid, companyId }
            });
            if (savedMapping?.phoneNumber) {
              const pnDigits = savedMapping.phoneNumber.replace(/\D/g, "");
              if (looksPhoneLike(pnDigits)) {
                resolvedIdentity = `${pnDigits}@s.whatsapp.net`;
                logger.info("[getContactMessage] Participant LID resolvido via LidMapping (banco)", { resolvedIdentity });
              }
            }
          } catch (e) { }
        }

        // 3. Tentar store contacts
        if (!resolvedIdentity) {
          try {
            const sock = wbot as any;
            const lidContact = sock.store?.contacts?.[participantJid];
            if (lidContact && lidContact.id && lidContact.id.includes("@s.whatsapp.net")) {
              resolvedIdentity = lidContact.id;
              logger.info("[getContactMessage] Participant LID resolvido via Store Contacts", { resolvedIdentity });
            } else if (lidContact?.phoneNumber) {
              const pnDigits = lidContact.phoneNumber.replace(/\D/g, "");
              if (looksPhoneLike(pnDigits)) {
                resolvedIdentity = `${pnDigits}@s.whatsapp.net`;
              }
            }
          } catch (e) { }
        }

        if (resolvedIdentity) {
          contactJid = resolvedIdentity;
        }
      }
    }
  } else {
    // Em conversas diretas (não-grupo)
    // Em alguns eventos de sistema (ex.: chamadas), remoteJid pode vir com um identificador interno.
    // Nesses casos, o remetente real costuma estar em participant.
    contactJid =
      !isGroup && participantJid && looksPhoneLike(participantDigits) && !looksPhoneLike(rawNumber)
        ? participantJid
        : remoteJid;
  }

  // =================================================================
  // RESOLUÇÃO DE LID PARA CONVERSAS DIRETAS (fromMe=true OU fromMe=false)
  // Sem isso, mensagens recebidas via LID criam contatos duplicados
  // =================================================================
  if (isLid && !isGroup) {
    logger.info("[getContactMessage] Mensagem com LID detectada - tentando resolver", {
      remoteJid,
      fromMe: msg.key.fromMe,
      remoteJidAlt: (msg.key as any).remoteJidAlt,
      participantAlt: (msg.key as any).participantAlt,
      senderPn: (msg as any).senderPn,
      pushName: msg.pushName,
      verifiedBizName: (msg as any).verifiedBizName
    });

    const sock = wbot as any;
    const companyId = sock.companyId || 1;

    // ESTRATÉGIA 1: signalRepository.lidMapping.getPNForLID() do Baileys
    try {
      const lidStore = sock.signalRepository?.lidMapping;
      if (lidStore?.getPNForLID) {
        const lidId = remoteJid.replace("@lid", "");
        const resolvedPN = await lidStore.getPNForLID(lidId);
        if (resolvedPN) {
          const pnDigits = resolvedPN.replace(/\D/g, "");
          if (looksPhoneLike(pnDigits)) {
            contactJid = resolvedPN.includes("@") ? resolvedPN : `${pnDigits}@s.whatsapp.net`;
            logger.info("[getContactMessage] LID resolvido via signalRepository.getPNForLID", {
              originalLid: remoteJid,
              resolvedJid: contactJid
            });
            // Salvar mapeamento
            try {
              const LidMapping = require("../../models/LidMapping").default;
              await LidMapping.upsert({
                lid: remoteJid, phoneNumber: pnDigits, companyId,
                whatsappId: wbot.id, source: "baileys_signal_repository", confidence: 0.95
              });
            } catch (e) { }
          }
        }
      }
    } catch (e) {
      debugLog("[getContactMessage] Erro ao usar getPNForLID", { err: (e as any)?.message });
    }

    // ESTRATÉGIA 2: Tabela LidMappings (cache persistente)
    if (contactJid === remoteJid) {
      try {
        const LidMapping = require("../../models/LidMapping").default;
        const savedMapping = await LidMapping.findOne({
          where: { lid: remoteJid, companyId }
        });
        if (savedMapping?.phoneNumber) {
          const pnDigits = savedMapping.phoneNumber.replace(/\D/g, "");
          if (looksPhoneLike(pnDigits)) {
            contactJid = `${pnDigits}@s.whatsapp.net`;
            logger.info("[getContactMessage] LID resolvido via tabela LidMappings", {
              originalLid: remoteJid, resolvedJid: contactJid
            });
          }
        }
      } catch (e) {
        debugLog("[getContactMessage] Erro ao consultar LidMappings", { err: (e as any)?.message });
      }
    }

    // ESTRATÉGIA 3: phoneNumber no store.contacts do Baileys
    if (contactJid === remoteJid) {
      try {
        if (sock.store?.contacts?.[remoteJid]) {
          const storedContact = sock.store.contacts[remoteJid];
          if (storedContact.phoneNumber) {
            const pnDigits = storedContact.phoneNumber.replace(/\D/g, "");
            if (looksPhoneLike(pnDigits)) {
              contactJid = `${pnDigits}@s.whatsapp.net`;
              debugLog("[getContactMessage] LID resolvido via phoneNumber do store", {
                originalLid: remoteJid, resolvedJid: contactJid
              });
            }
          } else if (storedContact.id?.includes("@s.whatsapp.net")) {
            contactJid = storedContact.id;
            debugLog("[getContactMessage] LID resolvido via store.contacts.id", {
              originalLid: remoteJid, resolvedJid: contactJid
            });
          }
        }
      } catch (e) {
        debugLog("[getContactMessage] Erro ao consultar store.contacts", { err: (e as any)?.message });
      }
    }

    // ESTRATÉGIA 4 (NOVA): Buscar contato existente no banco do Whaticket pelo remoteJid/lidJid
    // Se o LID já foi associado a um contato antes, evita duplicação
    if (contactJid === remoteJid) {
      try {
        const normalizedLid = jidNormalizedUser(remoteJid);
        const existingContact = await Contact.findOne({
          where: {
            companyId,
            isGroup: false,
            [Op.or]: [
              { remoteJid: normalizedLid },
              { lidJid: normalizedLid }
            ]
          }
        });
        if (existingContact?.number) {
          const existingDigits = existingContact.number.replace(/\D/g, "");
          if (looksPhoneLike(existingDigits)) {
            contactJid = `${existingDigits}@s.whatsapp.net`;
            logger.info("[getContactMessage] LID resolvido via contato existente no banco (remoteJid/lidJid)", {
              originalLid: remoteJid,
              contactId: existingContact.id,
              contactName: existingContact.name,
              resolvedJid: contactJid
            });
            // Salvar mapeamento para futuro
            try {
              const LidMapping = require("../../models/LidMapping").default;
              await LidMapping.upsert({
                lid: remoteJid, phoneNumber: existingDigits, companyId,
                whatsappId: wbot.id, source: "whaticket_contact_match", confidence: 0.90
              });
            } catch (e) { }
          }
        }
      } catch (e) {
        debugLog("[getContactMessage] Erro ao buscar contato existente pelo LID", { err: (e as any)?.message });
      }
    }

    // ESTRATÉGIA 5 (NOVA): Buscar ticket recente com esse LID para encontrar contato existente
    // Se já houve conversa prévia com esse LID, o ticket aponta para o contato correto
    if (contactJid === remoteJid) {
      try {
        const normalizedLid = jidNormalizedUser(remoteJid);
        const recentTicket = await Ticket.findOne({
          where: {
            companyId,
            isGroup: false
          },
          include: [{
            model: Contact,
            as: "contact",
            where: {
              isGroup: false,
              [Op.or]: [
                { remoteJid: normalizedLid },
                { lidJid: normalizedLid }
              ]
            },
            required: true
          }],
          order: [["updatedAt", "DESC"]]
        });
        if (recentTicket?.contact?.number) {
          const ticketDigits = recentTicket.contact.number.replace(/\D/g, "");
          if (looksPhoneLike(ticketDigits)) {
            contactJid = `${ticketDigits}@s.whatsapp.net`;
            logger.info("[getContactMessage] LID resolvido via ticket recente", {
              originalLid: remoteJid,
              ticketId: recentTicket.id,
              contactId: recentTicket.contact.id,
              resolvedJid: contactJid
            });
          }
        }
      } catch (e) {
        debugLog("[getContactMessage] Erro ao buscar ticket recente pelo LID", { err: (e as any)?.message });
      }
    }

  // Log final se LID não foi resolvido
    if (contactJid === remoteJid) {
      logger.warn("[getContactMessage] LID NÃO RESOLVIDO - bloqueando criação de contato", {
        remoteJid,
        fromMe: msg.key.fromMe,
        pushName: msg.pushName,
        estrategiasTentadas: ["signalRepository", "LidMappings", "store.contacts", "banco_whaticket", "ticket_recente"]
      });
      // CRÍTICO: Retornar null para evitar que verifyContact crie contato com LID
      return null;
    }
  }

  const contactRawNumber = contactJid.replace(/\D/g, "");
  const isLidContact = contactJid.includes("@lid") || remoteJid?.includes("@lid");

  // Validação final: se ainda é @lid após todas as tentativas, bloquear
  if (isLidContact) {
    logger.warn("[getContactMessage] LID NÃO RESOLVIDO (isLidContact=true) - bloqueando", {
      contactJid,
      remoteJid
    });
    return null;
  }

  // Validação final: número deve ter tamanho válido
  if (!looksPhoneLike(contactRawNumber)) {
    debugLog("[getContactMessage] ERRO FINAL: Número com tamanho inválido", {
      contactJid,
      contactRawNumber,
      length: contactRawNumber.length,
      isGroup,
      participantJid,
      isLidContact
    });
    return null;
  }


  return isGroup
    ? {
      id: contactJid, // CORREÇÃO: usar contactJid (participant) ao invés de getSenderMessage
      name: msg.pushName || contactRawNumber
    }
    : {
      id: contactJid,
      name: msg.key.fromMe ? contactRawNumber : msg.pushName || contactRawNumber
    };
};

// const downloadMedia = async (msg: proto.IWebMessageInfo, companyId: number, whatsappId: number) => {
//   const mineType =
//     msg.message?.imageMessage ||
//     msg.message?.audioMessage ||
//     msg.message?.videoMessage ||
//     msg.message?.stickerMessage ||
//     msg.message?.documentMessage ||
//     msg.message?.documentWithCaptionMessage?.message?.documentMessage ||
//     // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage ||
//     // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.videoMessage ||
//     // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.audioMessage ||
//     msg.message?.ephemeralMessage?.message?.audioMessage ||
//     msg.message?.ephemeralMessage?.message?.documentMessage ||
//     msg.message?.ephemeralMessage?.message?.videoMessage ||
//     msg.message?.ephemeralMessage?.message?.stickerMessage ||
//     msg.message?.ephemeralMessage?.message?.imageMessage ||
//     msg.message?.viewOnceMessage?.message?.imageMessage ||
//     msg.message?.viewOnceMessage?.message?.videoMessage ||
//     msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.imageMessage ||
//     msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.videoMessage ||
//     msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.audioMessage ||
//     msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.documentMessage ||
//     msg.message?.templateMessage?.hydratedTemplate?.imageMessage ||
//     msg.message?.templateMessage?.hydratedTemplate?.documentMessage ||
//     msg.message?.templateMessage?.hydratedTemplate?.videoMessage ||
//     msg.message?.templateMessage?.hydratedFourRowTemplate?.imageMessage ||
//     msg.message?.templateMessage?.hydratedFourRowTemplate?.documentMessage ||
//     msg.message?.templateMessage?.hydratedFourRowTemplate?.videoMessage ||
//     msg.message?.templateMessage?.fourRowTemplate?.imageMessage ||
//     msg.message?.templateMessage?.fourRowTemplate?.documentMessage ||
//     msg.message?.templateMessage?.fourRowTemplate?.videoMessage ||
//     msg.message?.interactiveMessage?.header?.imageMessage ||
//     msg.message?.interactiveMessage?.header?.documentMessage ||
//     msg.message?.interactiveMessage?.header?.videoMessage;

//   // eslint-disable-next-line no-nested-ternary
//   const messageType = msg.message?.documentMessage
//     ? "document"
//     : mineType.mimetype.split("/")[0].replace("application", "document")
//       ? (mineType.mimetype
//         .split("/")[0]
//         .replace("application", "document") as MediaType)
//       : (mineType.mimetype.split("/")[0] as MediaType);

//   let stream: Transform;
//   let contDownload = 0;

//   while (contDownload < 10 && !stream) {
//     try {
//       const { mediaKey, directPath, url } =
//         msg.message?.imageMessage ||
//         msg.message?.audioMessage ||
//         msg.message?.videoMessage ||
//         msg.message?.stickerMessage ||
//         msg.message?.documentMessage ||
//         msg.message?.documentWithCaptionMessage?.message?.documentMessage ||
//         msg.message?.ephemeralMessage?.message?.audioMessage ||
//         msg.message?.ephemeralMessage?.message?.documentMessage ||
//         msg.message?.ephemeralMessage?.message?.videoMessage ||
//         msg.message?.ephemeralMessage?.message?.stickerMessage ||
//         msg.message?.ephemeralMessage?.message?.imageMessage ||
//         msg.message?.viewOnceMessage?.message?.imageMessage ||
//         msg.message?.viewOnceMessage?.message?.videoMessage ||
//         msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.imageMessage ||
//         msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.videoMessage ||
//         msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.audioMessage ||
//         msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.documentMessage ||
//         msg.message?.templateMessage?.hydratedTemplate?.imageMessage ||
//         msg.message?.templateMessage?.hydratedTemplate?.documentMessage ||
//         msg.message?.templateMessage?.hydratedTemplate?.videoMessage ||
//         msg.message?.templateMessage?.hydratedFourRowTemplate?.imageMessage ||
//         msg.message?.templateMessage?.hydratedFourRowTemplate?.documentMessage ||
//         msg.message?.templateMessage?.hydratedFourRowTemplate?.videoMessage ||
//         msg.message?.templateMessage?.fourRowTemplate?.imageMessage ||
//         msg.message?.templateMessage?.fourRowTemplate?.documentMessage ||
//         msg.message?.templateMessage?.fourRowTemplate?.videoMessage ||
//         msg.message?.interactiveMessage?.header?.imageMessage ||
//         msg.message?.interactiveMessage?.header?.documentMessage ||
//         msg.message?.interactiveMessage?.header?.videoMessage ||
//         { mediakey: undefined, directPath: undefined, url: undefined };
//       // eslint-disable-next-line no-await-in-loop
//       stream = await downloadContentFromMessage(
//         { mediaKey, directPath, url: directPath ? "" : url },
//         messageType
//       );

//     } catch (error) {
//       contDownload += 1;
//       // eslint-disable-next-line no-await-in-loop, no-loop-func
//       await new Promise(resolve => { setTimeout(resolve, 1000 * contDownload * 2) }
//       );

//       logger.warn(
//         `>>>> erro ${contDownload} de baixar o arquivo ${msg?.key.id} companie ${companyId} conexão ${whatsappId}`
//       );

//       if (contDownload === 10) {
//         logger.warn(
//           `>>>> erro ao baixar o arquivo ${JSON.stringify(msg)}`
//         );
//       }
//     }
//   }

//   let buffer = Buffer.from([]);
//   try {
//     // eslint-disable-next-line no-restricted-syntax
//     for await (const chunk of stream) {
//       buffer = Buffer.concat([buffer, chunk]);
//     }
//   } catch (error) {
//     return { data: "error", mimetype: "", filename: "" };
//   }

//   if (!buffer) {
//     Sentry.setExtra("ERR_WAPP_DOWNLOAD_MEDIA", { msg });
//     Sentry.captureException(new Error("ERR_WAPP_DOWNLOAD_MEDIA"));
//     throw new Error("ERR_WAPP_DOWNLOAD_MEDIA");
//   }
//   let filename = msg.message?.documentMessage?.fileName || "";

//   if (!filename) {
//     const ext = mineType.mimetype.split("/")[1].split(";")[0];
//     filename = `${new Date().getTime()}.${ext}`;
//   }
//   const media = {
//     data: buffer,
//     mimetype: mineType.mimetype,
//     filename
//   };
//   return media;
// };

const getUnpackedMessage = (msg: proto.IWebMessageInfo) => {
  return (
    msg.message?.documentWithCaptionMessage?.message ||
    msg.message?.extendedTextMessage?.contextInfo?.quotedMessage ||
    msg.message?.ephemeralMessage?.message ||
    msg.message?.viewOnceMessage?.message ||
    msg.message?.viewOnceMessageV2?.message ||
    msg.message?.ephemeralMessage?.message ||
    msg.message?.templateMessage?.hydratedTemplate ||
    msg.message?.templateMessage?.hydratedFourRowTemplate ||
    msg.message?.templateMessage?.fourRowTemplate ||
    msg.message?.interactiveMessage?.header ||
    msg.message?.highlyStructuredMessage?.hydratedHsm?.hydratedTemplate ||
    msg.message
  )
}
const getMessageMedia = (message: proto.IMessage) => {
  return (
    message?.imageMessage ||
    message?.audioMessage ||
    message?.videoMessage ||
    message?.stickerMessage ||
    message?.documentMessage || null
  );
}
const downloadMedia = async (msg: proto.IWebMessageInfo, isImported: Date = null, wbot: Session, ticket: Ticket) => {
  const unpackedMessage = getUnpackedMessage(msg) as proto.IMessage;
  const message = getMessageMedia(unpackedMessage);
  if (!message) {
    return null;
  }
  const configuredLimit = Number(await CheckSettings1("downloadLimit", "25"));
  const fileLimitMb = Number.isFinite(configuredLimit) && configuredLimit > 0
    ? Math.min(configuredLimit, 100) : 25;
  const fileLimitBytes = fileLimitMb * 1024 * 1024;
  if (message.fileLength && Number(message.fileLength) > fileLimitBytes) {
    throw new Error("ERR_FILESIZE_OVER_LIMIT");
  }

  if (msg.message?.stickerMessage) {
    const urlAnt = "https://web.whatsapp.net";
    const directPath = msg.message?.stickerMessage?.directPath;
    const newUrl = "https://mmg.whatsapp.net";
    const final = newUrl + directPath;
    if (msg.message?.stickerMessage?.url?.includes(urlAnt)) {
      msg.message.stickerMessage.url = msg.message?.stickerMessage.url.replace(
        urlAnt,
        final
      );
    }
  }

  let buffer: Buffer;
  try {
    const stream = await downloadMediaMessage(msg as any, "stream", {}, {
      logger,
      reuploadRequest: wbot.updateMediaMessage
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of stream) {
      totalBytes += chunk.length;
      if (totalBytes > fileLimitBytes) {
        stream.destroy();
        throw new Error("ERR_FILESIZE_OVER_LIMIT");
      }
      chunks.push(chunk);
    }
    buffer = Buffer.concat(chunks, totalBytes);
  } catch (err) {
    if (err?.message === "ERR_FILESIZE_OVER_LIMIT") throw err;
    if (isImported) {
      console.log(
        "Falha ao fazer o download de uma mensagem importada, provavelmente a mensagem já não esta mais disponível"
      );
    } else if (err?.message?.includes("bad decrypt") || err?.code === "ERR_OSSL_BAD_DECRYPT") {
      // Silencioso: mídia expirou no servidor WhatsApp (comum em grupos)
    } else {
      console.error("Erro ao baixar mídia:", err);
    }
  }

  let filename = (message as proto.Message.IDocumentMessage)?.fileName || "";

  const mineType =
    msg.message?.imageMessage ||
    msg.message?.audioMessage ||
    msg.message?.videoMessage ||
    msg.message?.stickerMessage ||
    msg.message?.ephemeralMessage?.message?.stickerMessage ||
    msg.message?.documentMessage ||
    msg.message?.documentWithCaptionMessage?.message?.documentMessage ||
    msg.message?.ephemeralMessage?.message?.audioMessage ||
    msg.message?.ephemeralMessage?.message?.documentMessage ||
    msg.message?.ephemeralMessage?.message?.videoMessage ||
    msg.message?.ephemeralMessage?.message?.imageMessage ||
    msg.message?.viewOnceMessage?.message?.imageMessage ||
    msg.message?.viewOnceMessage?.message?.videoMessage ||
    msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
      ?.imageMessage ||
    msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
      ?.videoMessage ||
    msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
      ?.audioMessage ||
    msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
      ?.documentMessage ||
    msg.message?.templateMessage?.hydratedTemplate?.imageMessage ||
    msg.message?.templateMessage?.hydratedTemplate?.documentMessage ||
    msg.message?.templateMessage?.hydratedTemplate?.videoMessage ||
    msg.message?.templateMessage?.hydratedFourRowTemplate?.imageMessage ||
    msg.message?.templateMessage?.hydratedFourRowTemplate?.documentMessage ||
    msg.message?.templateMessage?.hydratedFourRowTemplate?.videoMessage ||
    msg.message?.templateMessage?.fourRowTemplate?.imageMessage ||
    msg.message?.templateMessage?.fourRowTemplate?.documentMessage ||
    msg.message?.templateMessage?.fourRowTemplate?.videoMessage ||
    msg.message?.interactiveMessage?.header?.imageMessage ||
    msg.message?.interactiveMessage?.header?.documentMessage ||
    msg.message?.interactiveMessage?.header?.videoMessage;

  if (!filename) {
    const ext = mineType.mimetype.split("/")[1].split(";")[0];
    filename = `${new Date().getTime()}.${ext}`;
  } else {
    const safeName = path.basename(String(filename).replace(/\\/g, "/"))
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 180);
    filename = `${new Date().getTime()}_${safeName || "documento"}`;
  }

  if (!buffer) {
    return null;
  }

  const media = {
    data: buffer,
    mimetype: mineType.mimetype,
    filename
  };

  return media;
};

const verifyContact = async (
  msgContact: IMe,
  wbot: Session,
  companyId: number,
  userId: number = null,
  msg?: proto.IWebMessageInfo
): Promise<Contact> => {
  // VALIDAÇÃO CRÍTICA: msgContact pode ser null se getContactMessage falhou
  if (!msgContact || !msgContact.id) {
    logger.error("[verifyContact] msgContact inválido ou null", { msgContact });
    return null as any;
  }

  let profilePicUrl = ""; // Busca de avatar é feita por serviço dedicado, não aqui.
  const normalizedJid = jidNormalizedUser(msgContact.id);
  const cleaned = normalizedJid.replace(/\D/g, "");
  const isGroup = normalizedJid.includes("g.us");
  const isLinkedDevice = msgContact.id.includes("@lid") || normalizedJid.includes("@lid");

  // VALIDAÇÃO RIGOROSA: Rejeitar números com tamanho inválido
  // Números BR válidos devem ter entre 10 e 13 dígitos (55 + DDD + 8/9)
  if (!isGroup && !isLinkedDevice) {
    const isPhoneLike = cleaned.length >= 10 && cleaned.length <= 13;
    if (!isPhoneLike) {
      logger.warn("[verifyContact] Ignorando identificador não-phone-like (evita contato duplicado)", {
        originalJid: msgContact.id,
        normalizedJid,
        cleanedLength: cleaned.length,
        pushName: msgContact.name,
        companyId
      });
      return null as any;
    }
  }

  // VALIDAÇÃO EXTRA: Para números normais (não-LID, não-grupo), validar tamanho
  if (!isGroup && !isLinkedDevice) {
    if (cleaned.length > 13) {
      logger.error("[verifyContact] REJEITADO: Número muito longo (provavelmente ID interno)", {
        originalJid: msgContact.id,
        normalizedJid,
        cleaned,
        length: cleaned.length,
        pushName: msgContact.name,
        companyId
      });
      return null as any;
    }
  }

  if (isLinkedDevice) {
    debugLog("[verifyContact] JID @lid detectado", {
      originalJid: msgContact.id,
      normalizedJid,
      pushName: msgContact.name,
      cleaned
    });

    // =================================================================
    // ESTRATÉGIA -1 (PRIORIDADE ABSOLUTA): Tabela LidMappings (cache persistente)
    // =================================================================
    // Quando o evento lid-mapping.update é recebido, salvamos no banco.
    // Isso é mais confiável que consultar o signalRepository em tempo real.
    try {
      const LidMapping = require("../../models/LidMapping").default;
      const savedMapping = await LidMapping.findOne({
        where: {
          lid: normalizedJid,
          companyId,
          // Preferir mapeamentos do evento Baileys (mais confiáveis)
          [Op.or]: [
            { source: "baileys_lid_mapping_event" },
            { source: "recent_ticket_match" },
            { confidence: { [Op.gte]: 0.8 } }
          ]
        },
        order: [
          // Ordenar por confiança (maior primeiro)
          ["confidence", "DESC"],
          // Depois por data (mais recente primeiro)
          ["updatedAt", "DESC"]
        ]
      });

      if (savedMapping?.phoneNumber) {
        const existingByMapping = await Contact.findOne({
          where: {
            [Op.or]: [
              { canonicalNumber: savedMapping.phoneNumber },
              { number: savedMapping.phoneNumber }
            ],
            companyId,
            isGroup: false
          }
        });

        if (existingByMapping) {
          logger.info("[verifyContact] LID resolvido via tabela LidMappings (PRIORIDADE MÁXIMA)", {
            lid: normalizedJid,
            phoneNumber: savedMapping.phoneNumber,
            source: savedMapping.source,
            confidence: savedMapping.confidence,
            contactId: existingByMapping.id,
            contactName: existingByMapping.name
          });
          // Atualizar remoteJid do contato para acelerar futuras buscas
          if (!existingByMapping.remoteJid || existingByMapping.remoteJid !== normalizedJid) {
            await existingByMapping.update({ remoteJid: normalizedJid });
          }
          return existingByMapping;
        }
      }
    } catch (err: any) {
      debugLog("[verifyContact] Erro ao consultar LidMappings", { err: err?.message });
    }

    // =================================================================
    // ESTRATÉGIA 0: Usar signalRepository.lidMapping.getPNForLID() do Baileys v7
    // =================================================================
    // Esta é a função OFICIAL do Baileys para resolver LID → Número de Telefone
    try {
      const lidStore = (wbot as any).signalRepository?.lidMapping;
      if (lidStore?.getPNForLID) {
        const lidId = normalizedJid.replace("@lid", "");
        const resolvedPN = await lidStore.getPNForLID(lidId);

        if (resolvedPN) {
          const phoneNumber = resolvedPN.replace(/\D/g, "");
          logger.info("[verifyContact] LID resolvido via Baileys signalRepository.lidMapping.getPNForLID", {
            lid: normalizedJid,
            resolvedPN,
            phoneNumber
          });

          // Buscar contato existente pelo número resolvido
          const existingByPN = await Contact.findOne({
            where: {
              [Op.or]: [
                { canonicalNumber: phoneNumber },
                { number: phoneNumber }
              ],
              companyId,
              isGroup: false
            }
          });

          if (existingByPN) {
            // Atualizar remoteJid para futuras buscas diretas
            if (!existingByPN.remoteJid || existingByPN.remoteJid !== normalizedJid) {
              await existingByPN.update({ remoteJid: normalizedJid });
            }

            // Persistir mapeamento para uso futuro
            try {
              const LidMapping = require("../../models/LidMapping").default;
              await LidMapping.upsert({
                lid: normalizedJid,
                phoneNumber,
                companyId,
                whatsappId: wbot.id,
                source: "baileys_signal_repository",
                confidence: 0.95,
                verified: true
              });
            } catch (e) { }

            return existingByPN;
          }

          // Mesmo se não encontrar contato, persistir o mapeamento
          try {
            const LidMapping = require("../../models/LidMapping").default;
            await LidMapping.upsert({
              lid: normalizedJid,
              phoneNumber,
              companyId,
              whatsappId: wbot.id,
              source: "baileys_signal_repository",
              confidence: 0.95,
              verified: true
            });
          } catch (e) { }
        }
      }
    } catch (err: any) {
      debugLog("[verifyContact] Erro ao usar signalRepository.lidMapping", { err: err?.message });
    }

    // 1. Busca primária por remoteJid (contatos LID usam remoteJid como identificador)
    const existingByRemoteJid = await Contact.findOne({
      where: { companyId, remoteJid: normalizedJid }
    });
    if (existingByRemoteJid) {
      debugLog("[verifyContact] Contato encontrado pelo remoteJid (LID)", { contactId: existingByRemoteJid.id });
      return existingByRemoteJid;
    }

    // 1b. Fallback: buscar por lidJid (contatos já reconciliados mantêm LID como índice)
    const existingByLidJid = await Contact.findOne({
      where: { companyId, lidJid: normalizedJid }
    });
    if (existingByLidJid) {
      debugLog("[verifyContact] Contato encontrado pelo lidJid (reconciliado)", { contactId: existingByLidJid.id });
      return existingByLidJid;
    }

    // 2. Tentar extrair telefone do pushName (muitas vezes é o próprio número)
    const { canonical: canonicalFromPushName } = safeNormalizePhoneNumber(msgContact.name);
    if (canonicalFromPushName) {
      const existingByNumber = await Contact.findOne({
        where: { canonicalNumber: canonicalFromPushName, companyId, isGroup: false }
      });
      if (existingByNumber) {
        debugLog("[verifyContact] Contato encontrado pelo telefone no pushName", {
          contactId: existingByNumber.id,
          canonicalFromPushName
        });
        return existingByNumber;
      }
    }

    // 3. Tentar extrair telefone do próprio LID (caso seja numero@lid)
    // Ignorar se for um LID puro (15+ dígitos) para evitar falso positivo com DDD 18
    if (cleaned.length <= 13) {
      const { canonical: canonicalFromLid } = safeNormalizePhoneNumber(cleaned);
      if (canonicalFromLid) {
        const existingByLidNumber = await Contact.findOne({
          where: { canonicalNumber: canonicalFromLid, companyId, isGroup: false }
        });
        if (existingByLidNumber) {
          debugLog("[verifyContact] Contato encontrado pelo número no LID", {
            contactId: existingByLidNumber.id,
            canonicalFromLid
          });
          return existingByLidNumber;
        }
      }
    }

    // 4. SOLUÇÃO ROBUSTA: Tentar resolver LID via store.contacts do Baileys
    // O Baileys mantém um cache de contatos que pode ter o mapeamento LID → número
    try {
      const sock = wbot as any;
      if (sock.store?.contacts) {
        const storedContact = sock.store.contacts[normalizedJid] || sock.store.contacts[msgContact.id];
        if (storedContact) {
          // Verificar se o contato armazenado tem um número real
          const storedNumber = storedContact.id?.replace(/\D/g, "") || storedContact.notify?.replace(/\D/g, "");
          if (storedNumber && storedNumber.length >= 10 && storedNumber.length <= 13) {
            const existingByStoreNumber = await Contact.findOne({
              where: { canonicalNumber: storedNumber, companyId, isGroup: false }
            });
            if (existingByStoreNumber) {
              logger.info("[verifyContact] LID resolvido via store.contacts do Baileys", {
                lid: normalizedJid,
                resolvedNumber: storedNumber,
                contactId: existingByStoreNumber.id
              });
              return existingByStoreNumber;
            }
          }
        }
      }
    } catch (err) {
      debugLog("[verifyContact] Erro ao consultar store.contacts", { err });
    }

    // 5. REMOVIDO: wbot.onWhatsApp() — chamava API do WhatsApp a cada LID novo,
    //    acumulando chamadas e contribuindo para rate limiting / risco de ban.
    //    A resolução depende dos mapeamentos do Baileys (evento lid-mapping.update).

    // 6. REMOVIDO: Busca parcial por últimos 9 dígitos — alto risco de falso positivo,
    //    poderia associar mensagens ao contato errado se dois contatos compartilham sufixo.

    // 7. ÚLTIMA VERIFICAÇÃO: Buscar contato existente pelo número LID (pode já ter sido criado antes)
    // Se já existe um contato com esse número LID, reutilizá-lo ao invés de criar duplicado
    try {
      const existingByLidNumber = await Contact.findOne({
        where: {
          number: cleaned,
          companyId,
          isGroup: false
        }
      });

      if (existingByLidNumber) {
        // Atualizar remoteJid se não estiver preenchido
        if (!existingByLidNumber.remoteJid) {
          await existingByLidNumber.update({ remoteJid: normalizedJid });
        }
        logger.info("[verifyContact] LID - usando contato existente pelo número", {
          lid: normalizedJid,
          contactId: existingByLidNumber.id,
          contactNumber: existingByLidNumber.number,
          contactName: existingByLidNumber.name
        });
        return existingByLidNumber;
      }
    } catch (err: any) {
      debugLog("[verifyContact] Erro ao buscar contato por número LID", { err: err?.message });
    }

    // 8. ESTRATÉGIA DE TICKET RECENTE - DESATIVADA
    // Esta estratégia foi desativada porque estava causando associações erradas.
    // Quando não conseguia resolver o LID, o sistema pegava QUALQUER ticket recente
    // e associava a mensagem ao contato errado.
    // 
    // Em vez disso, vamos criar um contato temporário com o LID e deixar
    // o evento lid-mapping.update atualizar quando o mapeamento for descoberto.
    debugLog("[verifyContact] Estratégia de ticket recente DESATIVADA - evita associações erradas", {
      lid: normalizedJid,
      pushName: msgContact.name
    });

    // =================================================================
    // LID NÃO RESOLVIDO: NÃO criar contato com número de LID
    // O número de telefone só pode vir de JID @s.whatsapp.net
    // Quando o evento lid-mapping.update resolver o LID, o contato será criado corretamente
    // =================================================================
    logger.warn("[verifyContact] LID não resolvido — ignorando (aguardando lid-mapping.update)", {
      normalizedJid,
      pushName: msgContact.name,
      cleaned,
      cleanedLength: cleaned.length,
      companyId,
      metodosTentados: ["LidMappings (cache)", "signalRepository", "remoteJid direto", "pushName", "store.contacts"]
    });

    return null as any;
  }

  // VALIDAÇÃO RIGOROSA: só cria contato se não for grupo e o número tiver entre 10 e 13 dígitos
  // GUARD CRÍTICO: Se o JID original é @lid, os dígitos NÃO são telefone real mesmo com 10-13 chars
  const isPhoneLike = !isGroup && cleaned.length >= 10 && cleaned.length <= 13 && !isLinkedDevice;
  if (!isPhoneLike && !isGroup) {
    // Para não-grupos com número inválido, tentar buscar existente
    const existing = await Contact.findOne({ where: { remoteJid: normalizedJid, companyId } });
    if (existing) {
      logger.warn("[verifyContact] Retornando contato existente com número inválido", {
        contactId: existing.id,
        number: existing.number,
        normalizedJid
      });
      return existing;
    }

    // CRÍTICO: NÃO criar contato com número inválido
    logger.error("[verifyContact] BLOQUEADO: Tentativa de criar contato com número inválido", {
      normalizedJid,
      cleaned,
      length: cleaned.length,
      pushName: msgContact.name,
      companyId
    });
    return null as any;
  }

  // Log detalhado para debug
  debugLog('[verifyContact] processamento de contato', {
    isGroup,
    originalJid: msgContact.id,
    normalizedJid,
    cleaned,
    cleanedLength: cleaned.length,
    name: msgContact.name,
    isLinkedDevice,
    isPhoneLike
  });

  // VALIDAÇÃO FINAL antes de criar/atualizar
  if (!isGroup && cleaned.length > 13) {
    logger.error("[verifyContact] BLOQUEIO FINAL: Número excede 13 dígitos (BR)", {
      cleaned,
      length: cleaned.length,
      normalizedJid,
      companyId
    });
    return null as any;
  }

  // =================================================================
  // LÓGICA DE NOME DO CONTATO - PRIORIDADE ESTRITA
  // =================================================================
  // 1. Verificar se contato já existe no banco com nome válido
  // 2. Se não existe: buscar nome da agenda (verifiedName > notify)
  // 3. Se não tem nome na agenda: usar pushName
  // 4. Se não tem nada: usar número
  // =================================================================

  let nomeContato: string | null = null;
  let pushName: string | undefined;
  let verifiedName: string | undefined;

  // Buscar contato existente PRIMEIRO
  const existingContact = await Contact.findOne({
    where: {
      companyId,
      [Op.or]: [
        { canonicalNumber: cleaned },
        { number: cleaned },
        { remoteJid: normalizedJid }
      ]
    }
  });

  // PRIORIDADE 1: Contato existe no banco e tem nome válido
  if (existingContact?.name) {
    const currentNameClean = existingContact.name.replace(/\D/g, "");
    const isNameEqualNumber = currentNameClean === cleaned;
    
    // Se nome no banco NÃO é apenas o número, manter ele
    if (!isNameEqualNumber && existingContact.name.trim() !== "") {
      nomeContato = existingContact.name;
      logger.info(`[verifyContact] Usando nome do banco: "${nomeContato}" para ${cleaned}`);
    }
  }

  // Se não achou nome válido no banco, buscar fontes externas
  if (!nomeContato) {
    // Buscar dados do Baileys store
    let baileysContact: any = null;
    try {
      const store = (wbot as any).store;
      if (store?.contacts) {
        baileysContact = store.contacts[msgContact.id] || store.contacts[normalizedJid];
      }
    } catch (e) {
      // Ignora erro
    }

    // PRIORIDADE 2: Nome da agenda do WhatsApp (verifiedName ou notify)
    // verifiedName = nome salvo na agenda do celular
    // notify = nome exibido pelo WhatsApp
    verifiedName = baileysContact?.verifiedName || baileysContact?.notify;
    if (verifiedName && verifiedName.trim() !== "" && verifiedName.replace(/\D/g, "") !== cleaned) {
      nomeContato = verifiedName.trim();
      logger.info(`[verifyContact] Usando nome da agenda (cache): "${nomeContato}" para ${cleaned}`);
    }

    // PRIORIDADE 2.5: Buscar nome da agenda PROATIVAMENTE via onWhatsApp()
    // Se não achou no cache, fazer chamada ao servidor WhatsApp
    if (!nomeContato && !isGroup && normalizedJid.includes("@s.whatsapp.net")) {
      try {
        const results = await Promise.race([
          wbot.onWhatsApp(normalizedJid),
          new Promise<any[]>((_, reject) => 
            setTimeout(() => reject(new Error('Timeout onWhatsApp')), 5000)
          )
        ]);
        
        if (Array.isArray(results) && results.length > 0) {
          const result = results[0] as { jid: string; exists: boolean; notify?: string; verifiedName?: string };
          
          // notify = nome que o contato aparece na agenda do usuário
          // verifiedName = nome verificado pelo WhatsApp (business)
          if (result.notify && result.notify.trim() !== "" && result.notify.replace(/\D/g, "") !== cleaned) {
            nomeContato = result.notify.trim();
            verifiedName = result.notify;
            logger.info(`[verifyContact] Nome da agenda via onWhatsApp.notify: "${nomeContato}" para ${cleaned}`);
          } else if (result.verifiedName && result.verifiedName.trim() !== "" && result.verifiedName.replace(/\D/g, "") !== cleaned) {
            nomeContato = result.verifiedName.trim();
            verifiedName = result.verifiedName;
            logger.info(`[verifyContact] Nome da agenda via onWhatsApp.verifiedName: "${nomeContato}" para ${cleaned}`);
          }
        }
      } catch (err: any) {
        logger.debug({ err: err?.message }, `[verifyContact] Falha ao buscar nome via onWhatsApp para ${cleaned}`);
      }
    }

    // PRIORIDADE 3: pushName (nome definido pelo usuário no WhatsApp)
    if (!nomeContato) {
      pushName = msg?.pushName || msgContact?.name;
      if (pushName && pushName.trim() !== "" && pushName.replace(/\D/g, "") !== cleaned) {
        nomeContato = pushName.trim();
        logger.info(`[verifyContact] Usando pushName: "${nomeContato}" para ${cleaned}`);
      }
    }

    // PRIORIDADE 4: Fallback para número
    if (!nomeContato) {
      nomeContato = cleaned;
      logger.info(`[verifyContact] Usando número como nome: ${cleaned}`);
    }
  }

  // Buscar profilePicture: verificar store do Baileys PRIMEIRO (evita chamada HTTP com timeout)
  if (!isGroup && normalizedJid.includes("@s.whatsapp.net")) {
    // Removido o fetch bloqueante de profilePictureUrl aqui.
    // A responsabilidade foi passada para a Fila Background (contactAvatarQueue)
    
    const baileysStore = (wbot as any).store?.contacts;
    const baileysContactData = baileysStore?.[normalizedJid] || baileysStore?.[msgContact.id];
    if (baileysContactData?.imgUrl && typeof baileysContactData.imgUrl === "string") {
      profilePicUrl = baileysContactData.imgUrl;
    }
  }

  // Determinar o canal baseado no tipo da conexão WhatsApp
  const channelType = (wbot as any)?.channelType || "baileys";
  const channels = channelType === "official" ? ["WhatsApp Oficial"] : 
                   channelType === "baileys" ? ["WhatsApp"] : 
                   [channelType];

  const contactData = {
    name: nomeContato,
    number: cleaned,
    profilePicUrl,
    isGroup,
    companyId,
    remoteJid: normalizedJid,
    whatsappId: wbot.id,
    wbot,
    pushName: pushName || msg?.pushName || undefined,
    verifiedName: verifiedName || (msg as any)?.verifiedBizName || undefined,
    channels
  };

  const contact = await CreateOrUpdateContactService(contactData);
  return contact;
};

const verifyQuotedMessage = async (
  msg: proto.IWebMessageInfo,
  companyId: number
): Promise<Message | null> => {
  if (!msg) {
    logger.info(`[verifyQuotedMessage] msg é null/undefined`);
    return null;
  }
  
  const quoted = getQuotedMessageId(msg);
  logger.info(`[verifyQuotedMessage] quotedWid extraído: ${quoted || 'NENHUM'}`);

  if (!quoted) {
    logger.info(`[verifyQuotedMessage] Nenhum quotedWid encontrado na mensagem`);
    return null;
  }

  const quotedMsg = await Message.findOne({
    where: { wid: quoted, companyId }
  });

  if (!quotedMsg) {
    logger.warn(`[verifyQuotedMessage] Mensagem citada NÃO encontrada no banco - wid: ${quoted}`);
    return null;
  }

  logger.info(`[verifyQuotedMessage] ✅ Mensagem citada encontrada - wid: ${quoted}, id: ${quotedMsg.id}, body: "${quotedMsg.body?.substring(0, 50)}..."`);
  return quotedMsg;
};

export const verifyMediaMessage = async (
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact,
  ticketTraking: TicketTraking,
  isForwarded: boolean = false,
  isPrivate: boolean = false,
  wbot: Session,
  isCampaign: boolean = false  // Se true, não emite para a sala da conversa (background)
): Promise<Message> => {
  const io = getIO();
  const quotedMsg = await verifyQuotedMessage(msg, ticket.companyId);
  const companyId = ticket.companyId;

  logger.info(`[verifyMediaMessage] quotedMsg retornado: ${quotedMsg ? `id=${quotedMsg.id}, wid=${quotedMsg.wid}` : 'NULL'}`);

  try {
    const media = await downloadMedia(msg, ticket?.imported, wbot, ticket);

    if (!media && ticket.imported) {
      const body =
        "*System:* \nFalha no download da mídia verifique no dispositivo";
      
      // Se for reação, buscar mensagem alvo pelo WID para obter ID interno
      // CRÍTICO: Se handleMessage já encontrou a mensagem alvo, usar o ID injetado
      let reactionQuotedMsgId = quotedMsg?.id;
      if (!reactionQuotedMsgId && msg.message?.reactionMessage?.key?.id) {
        const injectedTargetId = (msg as any).__targetMessageId;
        
        if (injectedTargetId) {
          reactionQuotedMsgId = injectedTargetId;
          logger.info(`[verifyMediaMessage] Reação: usando ID injetado do handleMessage - ID interno: ${injectedTargetId}`);
        } else {
          // Fallback: buscar no banco se não foi injetado
          const targetWid = msg.message.reactionMessage.key.id;
          const targetMsg = await Message.findOne({
            where: { wid: targetWid, companyId: companyId }
          });
          if (targetMsg) {
            reactionQuotedMsgId = targetMsg.id;
          }
        }
      }
      
      const messageData = {
        //mensagem de texto
        wid: msg.key.id,
        ticketId: ticket.id,
        contactId: ticket.contactId, // SEMPRE usar ticket.contactId (nunca undefined)
        body,
        reactionMessage: msg.message?.reactionMessage,
        fromMe: msg.key.fromMe,
        mediaType: getTypeMessage(msg),
        read: msg.key.fromMe,
        quotedMsgId: reactionQuotedMsgId,
        ack: msg.status,
        companyId: companyId,
        remoteJid: msg.key.remoteJid,
        participant: msg.key.participant,
        timestamp: getTimestampMessage(msg.messageTimestamp),
        createdAt: new Date(
          Math.floor(getTimestampMessage(msg.messageTimestamp) * 1000)
        ).toISOString(),
        dataJson: JSON.stringify(msg),
        ticketImported: ticket.imported,
        isForwarded,
        isPrivate
      };

      await ticket.update({
        lastMessage: body
      });
      logger.error(Error("ERR_WAPP_DOWNLOAD_MEDIA"));
      return CreateMessageService({ messageData, companyId: companyId });
    }

    if (!media) {
      throw new Error("ERR_WAPP_DOWNLOAD_MEDIA");
    }

    // if (!media.filename || media.mimetype === "audio/mp4") {
    //   const ext = media.mimetype === "audio/mp4" ? "m4a" : media.mimetype.split("/")[1].split(";")[0];
    //   media.filename = `${new Date().getTime()}.${ext}`;
    // } else {
    //   // ext = tudo depois do ultimo .
    //   const ext = media.filename.split(".").pop();
    //   // name = tudo antes do ultimo .
    //   const name = media.filename.split(".").slice(0, -1).join(".").replace(/\s/g, '_').normalize("NFD").replace(/[\u0300-\u036f]/g, "");

    //   media.filename = `${name.trim()}_${new Date().getTime()}.${ext}`;
    // }
    if (!media.filename) {
      const ext = media.mimetype.split("/")[1].split(";")[0];
      media.filename = `${new Date().getTime()}.${ext}`;
    } else {
      // ext = tudo depois do ultimo .
      const ext = media.filename.split(".").pop();
      // name = tudo antes do ultimo .
      const name = media.filename
        .split(".")
        .slice(0, -1)
        .join(".")
        .replace(/\s/g, "_")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
      media.filename = `${name.trim()}_${new Date().getTime()}.${ext}`;
    }

    // Validação de segurança: se contact.id for undefined, usa fallback
    const contactFolder = contact?.id ? `contact${contact.id}` : `contact_imported_${Date.now()}`;

    try {
      // Criar pasta por contato para melhor organização

      const folder = path.resolve(
        __dirname,
        "..",
        "..",
        "..",
        "public",
        `company${companyId}`,
        contactFolder
      );

      // Criar pasta recursivamente se não existir
      if (!fs.existsSync(folder)) {
        fs.mkdirSync(folder, { recursive: true, mode: 0o750 });
      }

      const targetPath = path.resolve(folder, media.filename);
      if (!targetPath.startsWith(folder + path.sep)) {
        throw new Error("ERR_INVALID_MEDIA_FILENAME");
      }
      await fs.promises.writeFile(targetPath, media.data)
        .then(() => {
          // console.log("Arquivo salvo com sucesso!");
          if (media.mimetype.includes("audio")) {
            const inputFile = path.join(folder, media.filename);
            let outputFile: string | null = null;

            // Convertemos formatos comuns não suportados em iOS para MP3
            if (/(\.mpeg)$/i.test(inputFile)) {
              outputFile = inputFile.replace(/\.mpeg$/i, ".mp3");
            } else if (/(\.ogg)$/i.test(inputFile)) {
              outputFile = inputFile.replace(/\.ogg$/i, ".mp3");
            } else if (/(\.oga)$/i.test(inputFile)) {
              outputFile = inputFile.replace(/\.oga$/i, ".mp3");
            } else if (/(\.webm)$/i.test(inputFile)) {
              outputFile = inputFile.replace(/\.webm$/i, ".mp3");
            }

            if (!outputFile) return; // formatos já compatíveis (ex.: mp3, m4a)

            return new Promise<void>((resolve, reject) => {
              ffmpeg(inputFile)
                .toFormat("mp3")
                .save(outputFile)
                .on("end", () => {
                  try {
                    // Atualiza media.filename para apontar ao convertido
                    const newName = path.basename(outputFile);
                    media.filename = newName;
                  } catch { }
                  resolve();
                })
                .on("error", (err: any) => {
                  reject(err);
                });
            });
          }
        })
        .then(async () => {
          // Gerar miniatura para PDFs usando helper puro JavaScript (sem GraphicsMagick)
          if (media.mimetype === "application/pdf") {
            try {
              const pdfPath = join(folder, media.filename);
              await generatePdfThumbnail(pdfPath);
            } catch (thumbErr) {
              logger.warn(`Failed to generate PDF thumbnail: ${thumbErr}`);
            }
          }
        });
    } catch (err) {
      Sentry.setExtra("Erro media", {
        companyId: companyId,
        ticket,
        contact,
        media,
        quotedMsg
      });
      Sentry.captureException(err);
      logger.error(err);
    }

    const body = getBodyMessage(msg);

    // Determinar mediaType corretamente (sticker, gif, etc)
    const msgType = getTypeMessage(msg);
    let finalMediaType = media.mimetype.split("/")[0];

    // Stickers são webp - marcar como "sticker" para renderização especial
    if (msgType === "stickerMessage" || media.mimetype === "image/webp") {
      finalMediaType = "sticker";
    }
    // GIFs animados
    if (media.mimetype === "image/gif") {
      finalMediaType = "gif";
    }

    // BUSCAR NOME DO REMETENTE: prioridade 1) pushName da mensagem, 2) store do Baileys, 3) contato do banco
    const participantJid = msg.key.participant || msg.participant;

    // GARANTIR CONTATO INDIVIDUAL DO PARTICIPANTE (para avatares em grupos)
    // Executar em background para não bloquear o fluxo principal
    if (ticket.isGroup && participantJid && !msg.key.fromMe && wbot) {
      ensureParticipantContact(participantJid, msg.pushName, wbot, ticket.companyId, ticket.whatsappId)
        .catch(err => logger.debug(`[verifyMediaMessage] Erro ao garantir contato do participante: ${err}`));
    }

    let senderName = msg.pushName;
  
    logger.info(`[verifyMediaMessage] Capturando senderName - pushName: "${msg.pushName || 'vazio'}" | participantJid: ${participantJid || 'vazio'}`);
  
    if (!senderName && participantJid && wbot) {
      try {
        const store = (wbot as any).store;
        if (store?.contacts?.[participantJid]) {
          const contactData = store.contacts[participantJid];
          senderName = contactData?.notify || contactData?.name || contactData?.verifiedName;
          if (senderName) {
            logger.info(`[verifyMediaMessage] Nome do participante ${participantJid} obtido do store: "${senderName}"`);
          }
        }
      } catch (err) {
        logger.debug(`[verifyMediaMessage] Erro ao buscar no store: ${err}`);
      }
    }
  
    // FALLBACK: Buscar nome do contato no banco se ainda não temos senderName
    if (!senderName && participantJid) {
      try {
        const participantNumber = participantJid.replace(/@.*/, "");
        const participantContact = await Contact.findOne({
          where: {
            companyId: ticket.companyId,
            isGroup: false,
            [Op.or]: [
              { remoteJid: participantJid },
              { lidJid: participantJid },
              { number: participantNumber },
              { canonicalNumber: participantNumber }
            ]
          }
        });
        
        if (participantContact && participantContact.name && participantContact.name !== participantNumber) {
          senderName = participantContact.name;
          logger.info(`[verifyMediaMessage] Nome do participante ${participantJid} obtido do banco: "${senderName}"`);
        }
      } catch (err) {
        logger.debug(`[verifyMediaMessage] Erro ao buscar contato no banco: ${err}`);
      }
    }
  
    logger.info(`[verifyMediaMessage] senderName final: "${senderName || 'vazio'}"`);

    const messageData = {
      wid: msg.key.id,
      ticketId: ticket.id,
      contactId: contact.id, // SEMPRE usar contact.id (nunca undefined)
      body: body || media.filename,
      fromMe: msg.key.fromMe,
      read: msg.key.fromMe,
      mediaUrl: `${contactFolder}/${media.filename}`, // Incluir contactId no caminho
      mediaType: finalMediaType,
      quotedMsgId: quotedMsg?.id,
      ack:
        Number(
          String(msg.status).replace("PENDING", "2").replace("NaN", "1")
        ) || 2,
      remoteJid: msg.key.remoteJid,
      participant: participantJid,
      senderName: senderName || undefined,
      dataJson: JSON.stringify(msg),
      ticketTrakingId: ticketTraking?.id,
      createdAt: new Date(
        Math.floor(getTimestampMessage(msg.messageTimestamp) * 1000)
      ).toISOString(),
      ticketImported: ticket.imported,
      isForwarded,
      isPrivate,
      isCampaign  // Passa para CreateMessageService para evitar emit na conversa
    };

    // unreadMessages já foi atualizado pelo FindOrCreateTicketService com o
    // total cumulativo (cache contacts:{id}:unreads). Somar +1 aqui inflava o badge.
    await ticket.update({ lastMessage: body || media.filename });

    const newMessage = await CreateMessageService({
      messageData,
      companyId: companyId
    });

    // Se ticket estava fechado, reabrir como pending
    if (!msg.key.fromMe && ticket.status === "closed") {
      await ticket.update({ status: "pending" });
      await ticket.reload({
        attributes: [
          "id",
          "uuid",
          "queueId",
          "isGroup",
          "channel",
          "status",
          "contactId",
          "useIntegration",
          "lastMessage",
          "updatedAt",
          "unreadMessages",
          "companyId",
          "whatsappId",
          "imported",
          "lgpdAcceptedAt",
          "amountUsedBotQueues",
          "useIntegration",
          "integrationId",
          "userId",
          "amountUsedBotQueuesNPS",
          "lgpdSendMessageAt",
          "isBot"
        ],
        include: [
          { model: Queue, as: "queue" },
          { model: User, as: "user", attributes: ["id", "name", "profileImage", "color"] },
          { model: Contact, as: "contact" },
          { model: Whatsapp, as: "whatsapp" }
        ]
      });

      // CQRS: Emitir eventos via TicketEventBus (oldStatus=closed pois ticket reabriu)
      ticketEventBus.publishTicketDeleted(companyId, ticket.id, ticket.uuid, "closed");
      ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
    } else if (!msg.key.fromMe && ticket.status !== "closed") {
      // Ticket estava aberto: emitir evento de atualização para real-time
      // Isso faz o ticket subir na lista e mostrar notificação
      await ticket.reload({
        include: [
          { model: Queue, as: "queue" },
          { model: User, as: "user", attributes: ["id", "name", "profileImage", "color"] },
          { model: Contact, as: "contact" },
          { model: Whatsapp, as: "whatsapp" }
        ]
      });
      if (!ticket.imported) {
        ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
      }
    }

    return newMessage;
  } catch (error) {
    console.log(error);
    logger.warn("Erro ao baixar media: ", JSON.stringify(msg));
  }
};

export const verifyMessage = async (
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact,
  ticketTraking?: TicketTraking,
  isPrivate?: boolean,
  isForwarded: boolean = false,
  isCampaign: boolean = false,  // Se true, não emite para a sala da conversa (background)
  wbot?: Session  // Opcional para buscar nome do participante no store
) => {
  // console.log("Mensagem recebida:", JSON.stringify(msg, null, 2));
  const io = getIO();
  const quotedMsg = await verifyQuotedMessage(msg, ticket.companyId);
  let body = getBodyMessage(msg);
  const companyId = ticket.companyId;
  let generatedLinkPreview: (LinkPreviewData & { sourceUrl?: string; messageText?: string }) | null = null;
  
  // Sempre tentamos enriquecer com a OG image original.
  // O preview nativo do WhatsApp costuma vir em jpegThumbnail de baixa qualidade.
  const msgType = getTypeMessage(msg);
  if (msgType === 'extendedTextMessage' && body) {
    const ctx: any = msg.message?.extendedTextMessage?.contextInfo;
    const detectedUrl =
      ctx?.externalAdReply?.sourceUrl ||
      ctx?.matchedText ||
      detectUrl(body);

    logger.info(`[verifyMessage] Tentando enriquecer preview para: ${body.substring(0, 100)}`);
    try {
      if (detectedUrl) {
        const linkPreview = await getLinkPreview(detectedUrl);
        if (linkPreview) {
          generatedLinkPreview = {
            ...linkPreview,
            sourceUrl: linkPreview.url,
            messageText: body
          };
          logger.info(`[verifyMessage] Link preview enriquecido com sucesso`);
        } else {
          logger.info(`[verifyMessage] Não foi possível enriquecer preview do link`);
        }
      } else {
        logger.info(`[verifyMessage] Nenhuma URL detectada para enriquecer preview`);
      }
    } catch (previewError) {
      logger.error(`[verifyMessage] Erro ao enriquecer preview do link: ${previewError.message}`);
    }
  }

  const participantJid = msg.key.participant || msg.participant;

  // GARANTIR CONTATO INDIVIDUAL DO PARTICIPANTE (para avatares em grupos)
  // Executar em background para não bloquear o fluxo principal
  if (ticket.isGroup && participantJid && !msg.key.fromMe && wbot) {
    ensureParticipantContact(participantJid, msg.pushName, wbot, ticket.companyId, ticket.whatsappId)
      .catch(err => logger.debug(`[verifyMessage] Erro ao garantir contato do participante: ${err}`));
  }

  // BUSCAR NOME DO REMETENTE: prioridade 1) pushName da mensagem, 2) store do Baileys, 3) contato do banco
  let senderName = msg.pushName;
  
  logger.info(`[verifyMessage] Capturando senderName - pushName: "${msg.pushName || 'vazio'}" | participantJid: ${participantJid || 'vazio'}`);
  
  if (!senderName && participantJid && wbot) {
    try {
      const store = (wbot as any).store;
      if (store?.contacts?.[participantJid]) {
        const contactData = store.contacts[participantJid];
        senderName = contactData?.notify || contactData?.name || contactData?.verifiedName;
        if (senderName) {
          logger.info(`[verifyMessage] Nome do participante ${participantJid} obtido do store: "${senderName}"`);
        }
      }
    } catch (err) {
      logger.debug(`[verifyMessage] Erro ao buscar no store: ${err}`);
    }
  }
  
  // FALLBACK: Buscar nome do contato no banco se ainda não temos senderName
  if (!senderName && participantJid) {
    try {
      const participantNumber = participantJid.replace(/@.*/, "");
      const participantContact = await Contact.findOne({
        where: {
          companyId: ticket.companyId,
          isGroup: false,
          [Op.or]: [
            { remoteJid: participantJid },
            { lidJid: participantJid },
            { number: participantNumber },
            { canonicalNumber: participantNumber }
          ]
        }
      });
      
      if (participantContact && participantContact.name && participantContact.name !== participantNumber) {
        senderName = participantContact.name;
        logger.info(`[verifyMessage] Nome do participante ${participantJid} obtido do banco: "${senderName}"`);
      }
    } catch (err) {
      logger.debug(`[verifyMessage] Erro ao buscar contato no banco: ${err}`);
    }
  }
  
  logger.info(`[verifyMessage] senderName final: "${senderName || 'vazio'}"`);

  // Se for reação, buscar mensagem alvo pelo WID para obter ID interno
  let reactionQuotedMsgId = quotedMsg?.id;
  
  logger.info(`[verifyMessage] quotedMsg inicial: ${quotedMsg ? `id=${quotedMsg.id}, wid=${quotedMsg.wid}` : 'NULL'}`);
  
  if (!reactionQuotedMsgId && msg.message?.reactionMessage?.key?.id) {
    // CRÍTICO: Se handleMessage já encontrou a mensagem alvo, usar o ID injetado
    const injectedTargetId = (msg as any).__targetMessageId;
    const injectedTargetWid = (msg as any).__targetMessageWid;
    
    if (injectedTargetId) {
      reactionQuotedMsgId = injectedTargetId;
      logger.info(`[verifyMessage] Reação: usando ID injetado do handleMessage - ID interno: ${injectedTargetId}`);
    } else {
      // Fallback: buscar no banco se não foi injetado
      const targetWid = msg.message.reactionMessage.key.id;
      const targetMsg = await Message.findOne({
        where: { wid: targetWid, companyId: companyId }
      });
      if (targetMsg) {
        reactionQuotedMsgId = targetMsg.id;
        logger.info(`[verifyMessage] Reação: mensagem alvo encontrada via busca - WID: ${targetWid} → ID interno: ${targetMsg.id}`);
      } else {
        logger.warn(`[verifyMessage] Reação: mensagem alvo NÃO encontrada para WID: ${targetWid}`);
      }
    }
  }
  
  logger.info(`[verifyMessage] quotedMsgId que será salvo: ${quotedMsg?.id || reactionQuotedMsgId || 'NULL'}`);
  logger.info(`[verifyMessage] Tipo de mensagem: ${getTypeMessage(msg)}, fromMe: ${msg.key.fromMe}`);
  
  // Log do contextInfo para debug
  const messageContent = extractMessageContent(msg.message);
  const firstKey = Object.keys(messageContent || {})[0];
  const contextInfo = messageContent?.[firstKey]?.contextInfo;
  if (contextInfo?.stanzaId) {
    logger.info(`[verifyMessage] contextInfo.stanzaId detectado: ${contextInfo.stanzaId}`);
  }

  const messageData = {
    wid: msg.key.id,
    ticketId: ticket.id,
    contactId: contact.id, // SEMPRE usar o contact.id passado (nunca undefined)
    body,
    fromMe: msg.key.fromMe,
    mediaType: getTypeMessage(msg),
    read: msg.key.fromMe,
    quotedMsgId: reactionQuotedMsgId,
    ack:
      Number(String(msg.status).replace("PENDING", "2").replace("NaN", "1")) ||
      2,
    remoteJid: msg.key.remoteJid,
    participant: participantJid,
    senderName: senderName || undefined,
    dataJson: buildMessageDataJson(msg, generatedLinkPreview),
    ticketTrakingId: ticketTraking?.id,
    isPrivate,
    createdAt: new Date(
      Math.floor(getTimestampMessage(msg.messageTimestamp) * 1000)
    ).toISOString(),
    ticketImported: ticket.imported,
    isForwarded,
    isCampaign  // Passa para CreateMessageService para evitar emit na conversa
  };

  // unreadMessages já foi atualizado pelo FindOrCreateTicketService com o
  // total cumulativo (cache contacts:{id}:unreads). Somar +1 aqui inflava o badge.
  await ticket.update({ lastMessage: body });

  await CreateMessageService({ messageData, companyId: companyId });

  // Se ticket estava fechado, reabrir como pending
  if (!msg.key.fromMe && ticket.status === "closed") {
    await ticket.update({ status: "pending" });
    await ticket.reload({
      include: [
        { model: Queue, as: "queue" },
        { model: User, as: "user", attributes: ["id", "name", "profileImage", "color"] },
        { model: Contact, as: "contact" },
        { model: Whatsapp, as: "whatsapp" }
      ]
    });

    if (!ticket.imported) {
      // CQRS: Emitir via TicketEventBus para broadcast (oldStatus=closed pois ticket reabriu)
      ticketEventBus.publishTicketDeleted(companyId, ticket.id, ticket.uuid, "closed");
      ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
    }
  } else if (!msg.key.fromMe && ticket.status !== "closed") {
    // Ticket estava aberto: emitir evento de atualização para real-time
    // Isso faz o ticket subir na lista e mostrar notificação
    await ticket.reload({
      include: [
        { model: Queue, as: "queue" },
        { model: User, as: "user", attributes: ["id", "name", "profileImage", "color"] },
        { model: Contact, as: "contact" },
        { model: Whatsapp, as: "whatsapp" }
      ]
    });
    if (!ticket.imported) {
      ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
    }
  }
};

const isValidMsg = (msg: proto.IWebMessageInfo): boolean => {
  // CRÍTICO: Verificar se msg existe antes de acessar propriedades
  if (!msg || typeof msg !== 'object') {
    logger.debug('[isValidMsg] Mensagem inválida: msg é null/undefined');
    return false;
  }
  if (!msg.key || typeof msg.key !== 'object') {
    logger.debug('[isValidMsg] Mensagem inválida: msg.key é null/undefined');
    return false;
  }
  
  if (msg.key.remoteJid === "status@broadcast") return false;
  try {
    const msgType = getTypeMessage(msg);
    if (!msgType) {
      return false;
    }

    const ifType =
      msgType === "conversation" ||
      msgType === "extendedTextMessage" ||
      msgType === "audioMessage" ||
      msgType === "videoMessage" ||
      msgType === "ptvMessage" ||
      msgType === "imageMessage" ||
      msgType === "documentMessage" ||
      msgType === "stickerMessage" ||
      msgType === "buttonsResponseMessage" ||
      msgType === "templateButtonReplyMessage" ||
      msgType === "buttonsMessage" ||
      msgType === "messageContextInfo" ||
      msgType === "locationMessage" ||
      msgType === "liveLocationMessage" ||
      msgType === "contactMessage" ||
      msgType === "voiceMessage" ||
      msgType === "mediaMessage" ||
      msgType === "contactsArrayMessage" ||
      msgType === "reactionMessage" ||
      msgType === "ephemeralMessage" ||
      msgType === "protocolMessage" ||
      msgType === "listResponseMessage" ||
      msgType === "listMessage" ||
      msgType === "interactiveMessage" ||
      msgType === "pollCreationMessageV3" ||
      msgType === "viewOnceMessage" ||
      msgType === "documentWithCaptionMessage" ||
      msgType === "viewOnceMessageV2" ||
      msgType === "editedMessage" ||
      msgType === "advertisingMessage" ||
      msgType === "highlyStructuredMessage" ||
      msgType === "eventMessage" ||
      msgType === "adMetaPreview" || // Adicionado para tratar mensagens de anúncios
      msgType === "templateMessage" || // Mensagens de template comercial com botões
      msgType === "secretEncryptedMessage"; // Edição criptografada de mensagem própria (rc10+)

    if (!ifType) {
      logger.warn(`#### Nao achou o type em isValidMsg: ${msgType}
${JSON.stringify(msg?.message)}`);
      Sentry.setExtra("Mensagem", { BodyMsg: msg.message, msg, msgType });
      Sentry.captureException(new Error("Novo Tipo de Mensagem em isValidMsg"));
    }

    return !!ifType;
  } catch (error) {
    Sentry.setExtra("Error isValidMsg", { msg });
    Sentry.captureException(error);
  }
};

const sendDialogflowAwswer = async (
  wbot: Session,
  ticket: Ticket,
  msg: WAMessage,
  contact: Contact,
  inputAudio: string | undefined,
  companyId: number,
  queueIntegration: QueueIntegrations
) => {
  const session = await createDialogflowSessionWithModel(queueIntegration);

  if (session === undefined) {
    return;
  }

  wbot.presenceSubscribe(contact.remoteJid);
  await delay(500);

  let dialogFlowReply = await queryDialogFlow(
    session,
    queueIntegration.projectName,
    contact.remoteJid,
    getBodyMessage(msg),
    queueIntegration.language,
    inputAudio
  );

  if (!dialogFlowReply) {
    wbot.sendPresenceUpdate("composing", contact.remoteJid);

    const bodyDuvida = formatBody(
      `\u200e *${queueIntegration?.name}:* Não consegui entender sua dúvida.`
    );

    await delay(1000);

    await wbot.sendPresenceUpdate("paused", contact.remoteJid);

    const sentMessage = await wbot.sendMessage(`${contact.number}@c.us`, {
      text: bodyDuvida
    });

    await verifyMessage(sentMessage, ticket, contact, undefined, undefined, false, false, wbot);
    return;
  }

  if (dialogFlowReply.endConversation) {
    await ticket.update({
      contactId: ticket.contact.id,
      useIntegration: false
    });
    // Emitir update do ticket (useIntegration mudou)
    await emitTicketUpdateSimple(ticket, companyId);
  }

  const image = dialogFlowReply.parameters.image?.stringValue ?? undefined;

  const react = dialogFlowReply.parameters.react?.stringValue ?? undefined;

  const audio = dialogFlowReply.encodedAudio.toString("base64") ?? undefined;

  wbot.sendPresenceUpdate("composing", contact.remoteJid);
  await delay(500);

  let lastMessage;

  for (let message of dialogFlowReply.responses) {
    lastMessage = message.text.text[0] ? message.text.text[0] : lastMessage;
  }
  for (let message of dialogFlowReply.responses) {
    if (message.text) {
      await sendDelayedMessages(
        wbot,
        ticket,
        contact,
        message.text.text[0],
        lastMessage,
        audio,
        queueIntegration
      );
    }
  }
};

async function sendDelayedMessages(
  wbot: Session,
  ticket: Ticket,
  contact: Contact,
  message: string,
  lastMessage: string,
  audio: string | undefined,
  queueIntegration: QueueIntegrations
) {
  const companyId = ticket.companyId;
  // console.log("GETTING WHATSAPP SEND DELAYED MESSAGES", ticket.whatsappId, wbot.id)
  const whatsapp = await ShowWhatsAppService(wbot.id!, companyId);
  const farewellMessage = whatsapp.farewellMessage.replace(/[_*]/g, "");

  // if (react) {
  //   const test =
  //     /(\u00a9|\u00ae|[\u2000-\u3300]|\ud83c[\ud000-\udfff]|\ud83d[\ud000-\udfff]|\ud83e[\ud000-\udfff])/g.test(
  //       react
  //     );
  //   if (test) {
  //     msg.react(react);
  //     await delay(1000);
  //   }
  // }
  const sentMessage = await wbot.sendMessage(`${contact.number}@c.us`, {
    text: `\u200e *${queueIntegration?.name}:* ` + message
  });

  await verifyMessage(sentMessage, ticket, contact, undefined, undefined, false, false, wbot);
  if (message != lastMessage) {
    await delay(500);
    wbot.sendPresenceUpdate("composing", contact.remoteJid);
  } else if (audio) {
    wbot.sendPresenceUpdate("recording", contact.remoteJid);
    await delay(500);

    // if (audio && message === lastMessage) {
    //   const newMedia = new MessageMedia("audio/ogg", audio);

    //   const sentMessage = await wbot.sendMessage(
    //     `${contact.number}@c.us`,
    //     newMedia,
    //     {
    //       sendAudioAsVoice: true
    //     }
    //   );

    //   await verifyMessage(sentMessage, ticket, contact, undefined, undefined, false, false, wbot);
    // }

    // if (sendImage && message === lastMessage) {
    //   const newMedia = await MessageMedia.fromUrl(sendImage, {
    //     unsafeMime: true
    //   });
    //   const sentMessage = await wbot.sendMessage(
    //     `${contact.number}@c.us`,
    //     newMedia,
    //     {
    //       sendAudioAsVoice: true
    //     }
    //   );

    //   await verifyMessage(sentMessage, ticket, contact, undefined, undefined, false, false, wbot);
    //   await ticket.update({ lastMessage: "📷 Foto" });
    // }

    if (farewellMessage && message.includes(farewellMessage)) {
      await delay(1000);
      setTimeout(async () => {
        await ticket.update({
          contactId: ticket.contact.id,
          useIntegration: true
        });
        await UpdateTicketService({
          ticketId: ticket.id,
          ticketData: { status: "closed" },
          companyId: companyId
        });
      }, 3000);
    }
  }
}

const verifyQueue = async (
  wbot: Session,
  msg: proto.IWebMessageInfo,
  ticket: Ticket,
  contact: Contact,
  settings?: any,
  ticketTraking?: TicketTraking
) => {
  const companyId = ticket.companyId;


  // console.log("GETTING WHATSAPP VERIFY QUEUE", ticket.whatsappId, wbot.id)
  const { queues, greetingMessage, maxUseBotQueues, timeUseBotQueues } =
    await ShowWhatsAppService(wbot.id!, companyId);

  let chatbot = false;

  if (queues.length === 1) {
    chatbot = queues[0]?.chatbots.length > 1;
  }

  const enableQueuePosition = settings.sendQueuePosition === "enabled";

  if (queues.length === 1 && !chatbot) {
    const sendGreetingMessageOneQueues =
      settings.sendGreetingMessageOneQueues === "enabled" || false;


    //inicia integração dialogflow/n8n
    if (!msg.key.fromMe && !ticket.isGroup && queues[0].integrationId) {
      const integrations = await ShowQueueIntegrationService(
        queues[0].integrationId,
        companyId
      );


      await handleMessageIntegration(
        msg,
        wbot,
        companyId,
        integrations,
        ticket,
        null,
        null,
        null,
        null
      );

      if (msg.key.fromMe) {

        await ticket.update({
          typebotSessionTime: moment().toDate(),
          useIntegration: true,
          integrationId: integrations.id
        });
      } else {
        await ticket.update({
          useIntegration: true,
          integrationId: integrations.id
        });
      }
      // Emitir update do ticket (integration mudou)
      await emitTicketUpdateSimple(ticket, companyId);

      // return;
    }

    if (greetingMessage.length > 1 && sendGreetingMessageOneQueues) {
      const body = formatBody(`${greetingMessage}`, ticket);

      if (ticket.whatsapp.greetingMediaAttachment !== null) {
        const filePath = path.resolve(
          "public",
          `company${companyId}`,
          ticket.whatsapp.greetingMediaAttachment
        );

        const fileExists = fs.existsSync(filePath);

        if (fileExists) {
          const messagePath = ticket.whatsapp.greetingMediaAttachment;
          const optionsMsg = await getMessageOptions(
            messagePath,
            filePath,
            String(companyId),
            body
          );
          const debouncedSentgreetingMediaAttachment = debounce(
            async () => {
              const sentMessage = await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                { ...optionsMsg }
              );

              await verifyMediaMessage(
                sentMessage,
                ticket,
                contact,
                ticketTraking,
                false,
                false,
                wbot
              );
            },
            1000,
            ticket.id
          );
          debouncedSentgreetingMediaAttachment();
        } else {
          await wbot.sendMessage(
            `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
            {
              text: body
            }
          );
        }
      } else {
        await wbot.sendMessage(
          `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
          {
            text: body
          }
        );
      }
    }

    // Nova lógica inteligente de arquivos
    if (!isNil(queues[0].fileListId)) {
      try {
        // Avaliar se deve enviar arquivos automaticamente
        const decision = await QueueAutoFileService.evaluateAutoSend({
          ticket,
          contact,
          queue: queues[0],
          trigger: "on_enter"
        });

        if (decision.shouldSend) {
          await QueueAutoFileService.sendFiles({
            ticket,
            contact,
            queue: queues[0],
            files: decision.files,
            skipConfirmation: !decision.confirmationNeeded
          });
        } else {
          logger.info({
            ticketId: ticket.id,
            queueId: queues[0].id,
            reason: decision.reason
          }, "Files not sent automatically");
        }
      } catch (error) {
        logger.error({
          error,
          ticketId: ticket.id,
          queueId: queues[0].id
        }, "Error in smart file handling");
      }
    }

    if (queues[0].closeTicket) {
      await UpdateTicketService({
        ticketData: {
          status: "closed",
          queueId: queues[0].id
          // sendFarewellMessage: false
        },
        ticketId: ticket.id,
        companyId
      });

      return;
    } else {
      await UpdateTicketService({
        ticketData: {
          queueId: queues[0].id,
          status: ticket.status === "lgpd" ? "pending" : ticket.status
        },
        ticketId: ticket.id,
        companyId
      });
    }

    if (enableQueuePosition) {
      // Conta a posição na fila somente quando o recurso está habilitado
      const count = await Ticket.findAndCountAll({
        where: {
          userId: null,
          status: "pending",
          companyId,
          queueId: queues[0].id,
          isGroup: false
        }
      });

      // Lógica para enviar posição da fila de atendimento
      const qtd = count.count === 0 ? 1 : count.count;
      const msgFila = `${settings.sendQueuePositionMessage} *${qtd}*`;
      // const msgFila = `*Assistente Virtual:*\n{{ms}} *{{name}}*, sua posição na fila de atendimento é: *${qtd}*`;
      const bodyFila = formatBody(`${msgFila}`, ticket);
      const debouncedSentMessagePosicao = debounce(
        async () => {
          await wbot.sendMessage(
            `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
            {
              text: bodyFila
            }
          );
        },
        3000,
        ticket.id
      );
      debouncedSentMessagePosicao();
    }

    return;
  }

  // REGRA PARA DESABILITAR O BOT PARA ALGUM CONTATO
  if (contact.disableBot) {
    return;
  }

  let selectedOption = "";

  if (ticket.status !== "lgpd") {
    selectedOption =
      msg?.message?.buttonsResponseMessage?.selectedButtonId ||
      msg?.message?.listResponseMessage?.singleSelectReply.selectedRowId ||
      getBodyMessage(msg);
  } else {
    if (!isNil(ticket.lgpdAcceptedAt))
      await ticket.update({
        status: "pending"
      });

    await ticket.reload();
  }

  if (String(selectedOption).toLocaleLowerCase() == "sair") {
    // Encerra atendimento


    const ticketData = {
      isBot: false,
      status: "closed",
      sendFarewellMessage: true,
      maxUseBotQueues: 0
    };

    await UpdateTicketService({ ticketData, ticketId: ticket.id, companyId });
    // await ticket.update({ queueOptionId: null, chatbot: false, queueId: null, userId: null, status: "closed"});
    //await verifyQueue(wbot, msg, ticket, ticket.contact);

    // const complationMessage = ticket.whatsapp?.complationMessage;

    // console.log(complationMessage)
    // const textMessage = {
    //   text: formatBody(`\u200e${complationMessage}`, ticket),
    // };

    // if (!isNil(complationMessage)) {
    //   const sendMsg = await wbot.sendMessage(
    //     `${ticket?.contact?.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
    //     textMessage
    //   );

    //   await verifyMessage(sendMsg, ticket, ticket.contact);
    // }

    return;
  }

  let choosenQueue =
    chatbot && queues.length === 1
      ? queues[+selectedOption]
      : queues[+selectedOption - 1];


  const typeBot = settings?.chatBotType || "text";

  // Serviço p/ escolher consultor aleatório para o ticket, ao selecionar fila.
  let randomUserId;

  if (choosenQueue) {
    try {
      const userQueue = await ListUserQueueServices(choosenQueue.id);

      if (userQueue.userId > -1) {
        randomUserId = userQueue.userId;
      }
    } catch (error) {
      console.error(error);
    }
  }

  // Ativar ou desativar opção de escolher consultor aleatório.
  /*   let settings = await CompaniesSettings.findOne({
      where: {
        companyId: companyId
      }
    }); */

  const botText = async () => {

    if (choosenQueue || (queues.length === 1 && chatbot)) {
      // console.log("entrou no choose", ticket.isOutOfHour, ticketTraking.chatbotAt)
      if (queues.length === 1) choosenQueue = queues[0];
      const queue = await Queue.findByPk(choosenQueue.id);


      if (ticket.isOutOfHour === false && ticketTraking.chatbotAt !== null) {
        await ticketTraking.update({
          chatbotAt: null
        });
        await ticket.update({
          amountUsedBotQueues: 0
        });
      }

      let currentSchedule;

      if (settings?.scheduleType === "queue") {
        currentSchedule = await VerifyCurrentSchedule(companyId, queue.id, 0);
      }

      if (
        settings?.scheduleType === "queue" &&
        ticket.status !== "open" &&
        !isNil(currentSchedule) &&
        (ticket.amountUsedBotQueues < maxUseBotQueues ||
          maxUseBotQueues === 0) &&
        (!currentSchedule || currentSchedule.inActivity === false) &&
        (!ticket.isGroup || ticket.whatsapp?.groupAsTicket === "enabled")
      ) {
        if (timeUseBotQueues !== "0") {
          //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
          //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
          let dataLimite = new Date();
          let Agora = new Date();

          if (ticketTraking.chatbotAt !== null) {
            dataLimite.setMinutes(
              ticketTraking.chatbotAt.getMinutes() + Number(timeUseBotQueues)
            );

            if (
              ticketTraking.chatbotAt !== null &&
              Agora < dataLimite &&
              timeUseBotQueues !== "0" &&
              ticket.amountUsedBotQueues !== 0
            ) {
              return;
            }
          }
          await ticketTraking.update({
            chatbotAt: null
          });
        }

        const outOfHoursMessage = queue.outOfHoursMessage;

        if (outOfHoursMessage !== "") {
          // console.log("entrei3");
          const body = formatBody(`${outOfHoursMessage}`, ticket);


          const debouncedSentMessage = debounce(
            async () => {
              await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                {
                  text: body
                }
              );
            },
            1000,
            ticket.id
          );
          debouncedSentMessage();

          //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
          // await ticket.update({
          //   queueId: queue.id,
          //   isOutOfHour: true,
          //   amountUsedBotQueues: ticket.amountUsedBotQueues + 1
          // });

          // return;
        }
        //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
        await ticket.update({
          queueId: queue.id,
          isOutOfHour: true,
          amountUsedBotQueues: ticket.amountUsedBotQueues + 1
        });
        // Emitir update do ticket (queueId/isOutOfHour mudou)
        await emitTicketUpdateSimple(ticket, companyId);
        return;
      }

      await UpdateTicketService({
        ticketData: {
          // amountUsedBotQueues: 0,
          queueId: choosenQueue.id
        },
        // ticketData: { queueId: queues.length ===1 ? null : choosenQueue.id },
        ticketId: ticket.id,
        companyId
      });
      // }

      if (choosenQueue.chatbots.length > 0 && !ticket.isGroup) {
        let options = "";
        choosenQueue.chatbots.forEach((chatbot, index) => {
          options += `*[ ${index + 1} ]* - ${chatbot.name}\n`;
        });

        const body = formatBody(
          `\u200e ${choosenQueue.greetingMessage}\n\n${options}\n*[ # ]* Voltar para o menu principal\n*[ Sair ]* Encerrar atendimento`,
          ticket
        );

        const sentMessage = await wbot.sendMessage(
          `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,

          {
            text: body
          }
        );

        await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);

        if (settings?.settingsUserRandom === "enabled") {
          await UpdateTicketService({
            ticketData: { userId: randomUserId },
            ticketId: ticket.id,
            companyId
          });
        }
      }

      if (
        !choosenQueue.chatbots.length &&
        choosenQueue.greetingMessage.length !== 0
      ) {
        const body = formatBody(
          `\u200e${choosenQueue.greetingMessage}`,
          ticket
        );
        const sentMessage = await wbot.sendMessage(
          `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
          {
            text: body
          }
        );

        await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
      }

      if (!isNil(choosenQueue.fileListId)) {
        try {
          const publicFolder = path.resolve(
            __dirname,
            "..",
            "..",
            "..",
            "public"
          );

          const files = await ShowFileService(
            choosenQueue.fileListId,
            ticket.companyId
          );

          const folder = path.resolve(
            publicFolder,
            `company${ticket.companyId}`,
            "fileList",
            String(files.id)
          );

          for (const [index, file] of files.options.entries()) {
            const mediaSrc = {
              fieldname: "medias",
              originalname: file.path,
              encoding: "7bit",
              mimetype: file.mediaType,
              filename: file.path,
              path: path.resolve(folder, file.path)
            } as Express.Multer.File;

            // const debouncedSentMessagePosicao = debounce(
            //   async () => {
            const sentMessage = await SendWhatsAppMedia({
              media: mediaSrc,
              ticket,
              body: `\u200e ${file.name}`,
              isPrivate: false,
              isForwarded: false
            });

            await verifyMediaMessage(
              sentMessage,
              ticket,
              ticket.contact,
              ticketTraking,
              false,
              false,
              wbot
            );
            //   },
            //   2000,
            //   ticket.id
            // );
            // debouncedSentMessagePosicao();
          }
        } catch (error) {
          logger.info(error);
        }
      }

      await delay(4000);

      //se fila está parametrizada para encerrar ticket automaticamente
      if (choosenQueue.closeTicket) {
        try {
          await UpdateTicketService({
            ticketData: {
              status: "closed",
              queueId: choosenQueue.id
              // sendFarewellMessage: false,
            },
            ticketId: ticket.id,
            companyId
          });
        } catch (error) {
          logger.info(error);
        }

        return;
      }

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "queue",
        queueId: choosenQueue.id
      });

      if (enableQueuePosition && !choosenQueue.chatbots.length) {
        // Conta a posição na fila somente quando o recurso está habilitado
        const count = await Ticket.findAndCountAll({
          where: {
            userId: null,
            status: "pending",
            companyId,
            queueId: choosenQueue.id,
            whatsappId: wbot.id,
            isGroup: false
          }
        });

        // Lógica para enviar posição da fila de atendimento
        const qtd = count.count === 0 ? 1 : count.count;
        const msgFila = `${settings.sendQueuePositionMessage} *${qtd}*`;
        // const msgFila = `*Assistente Virtual:*\n{{ms}} *{{name}}*, sua posição na fila de atendimento é: *${qtd}*`;
        const bodyFila = formatBody(`${msgFila}`, ticket);
        const debouncedSentMessagePosicao = debounce(
          async () => {
            await wbot.sendMessage(
              `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
              {
                text: bodyFila
              }
            );
          },
          3000,
          ticket.id
        );
        debouncedSentMessagePosicao();
      }
    } else {
      if (ticket.isGroup) return;

      if (
        maxUseBotQueues &&
        maxUseBotQueues !== 0 &&
        ticket.amountUsedBotQueues >= maxUseBotQueues
      ) {
        // await UpdateTicketService({
        //   ticketData: { queueId: queues[0].id },
        //   ticketId: ticket.id
        // });

        return;
      }

      if (timeUseBotQueues !== "0") {
        //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
        //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
        let dataLimite = new Date();
        let Agora = new Date();


        if (ticketTraking.chatbotAt !== null) {
          dataLimite.setMinutes(
            ticketTraking.chatbotAt.getMinutes() + Number(timeUseBotQueues)
          );


          if (
            ticketTraking.chatbotAt !== null &&
            Agora < dataLimite &&
            timeUseBotQueues !== "0" &&
            ticket.amountUsedBotQueues !== 0
          ) {
            return;
          }
        }
        await ticketTraking.update({
          chatbotAt: null
        });
      }

      // if (wbot.waitForSocketOpen()) {
      //   console.log("AGUARDANDO")
      //   console.log(wbot.waitForSocketOpen())
      // }

      wbot.presenceSubscribe(contact.remoteJid);

      let options = "";

      wbot.sendPresenceUpdate("composing", contact.remoteJid);


      queues.forEach((queue, index) => {
        options += `*[ ${index + 1} ]* - ${queue.name}\n`;
      });
      options += `\n*[ Sair ]* - Encerrar atendimento`;

      const body = formatBody(`\u200e${greetingMessage}\n\n${options}`, ticket);

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "chatBot"
      });

      await delay(1000);

      await wbot.sendPresenceUpdate("paused", contact.remoteJid);

      if (ticket.whatsapp.greetingMediaAttachment !== null) {

        const filePath = path.resolve(
          "public",
          `company${companyId}`,
          ticket.whatsapp.greetingMediaAttachment
        );

        const fileExists = fs.existsSync(filePath);
        // console.log(fileExists);
        if (fileExists) {
          const messagePath = ticket.whatsapp.greetingMediaAttachment;
          const optionsMsg = await getMessageOptions(
            messagePath,
            filePath,
            String(companyId),
            body
          );


          const debouncedSentgreetingMediaAttachment = debounce(
            async () => {
              let sentMessage = await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                { ...optionsMsg }
              );

              await verifyMediaMessage(
                sentMessage,
                ticket,
                contact,
                ticketTraking,
                false,
                false,
                wbot
              );
            },
            1000,
            ticket.id
          );
          debouncedSentgreetingMediaAttachment();
        } else {
          const debouncedSentMessage = debounce(
            async () => {
              const sentMessage = await wbot.sendMessage(
                `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                {
                  text: body
                }
              );

              await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
            },
            1000,
            ticket.id
          );
          debouncedSentMessage();
        }


        await UpdateTicketService({
          ticketData: {
            // amountUsedBotQueues: ticket.amountUsedBotQueues + 1
          },
          ticketId: ticket.id,
          companyId
        });

        return;
      } else {

        const debouncedSentMessage = debounce(
          async () => {
            const sentMessage = await wbot.sendMessage(
              `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
              {
                text: body
              }
            );

            await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
          },
          1000,
          ticket.id
        );

        await UpdateTicketService({
          ticketData: {},
          ticketId: ticket.id,
          companyId
        });

        debouncedSentMessage();
      }
    }
  };

  const botList = async () => {


    if (choosenQueue || (queues.length === 1 && chatbot)) {
      // console.log("entrou no choose", ticket.isOutOfHour, ticketTraking.chatbotAt)
      if (queues.length === 1) choosenQueue = queues[0]
      const queue = await Queue.findByPk(choosenQueue.id);


      if (ticket.isOutOfHour === false && ticketTraking.chatbotAt !== null) {
        await ticketTraking.update({
          chatbotAt: null
        });
        await ticket.update({
          amountUsedBotQueues: 0
        });
      }

      let currentSchedule;

      if (settings?.scheduleType === "queue") {
        currentSchedule = await VerifyCurrentSchedule(companyId, queue.id, 0);
      }

      if (
        settings?.scheduleType === "queue" &&
        ticket.status !== "open" &&
        !isNil(currentSchedule) &&
        (ticket.amountUsedBotQueues < maxUseBotQueues ||
          maxUseBotQueues === 0) &&
        (!currentSchedule || currentSchedule.inActivity === false) &&
        (!ticket.isGroup || ticket.whatsapp?.groupAsTicket === "enabled")
      ) {
        if (timeUseBotQueues !== "0") {
          //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
          //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
          let dataLimite = new Date();
          let Agora = new Date();


          if (ticketTraking.chatbotAt !== null) {
            dataLimite.setMinutes(
              ticketTraking.chatbotAt.getMinutes() + Number(timeUseBotQueues)
            );

            if (
              ticketTraking.chatbotAt !== null &&
              Agora < dataLimite &&
              timeUseBotQueues !== "0" &&
              ticket.amountUsedBotQueues !== 0
            ) {
              return;
            }
          }
          await ticketTraking.update({
            chatbotAt: null
          });
        }

        const outOfHoursMessage = queue.outOfHoursMessage;

        if (outOfHoursMessage !== "") {
          // console.log("entrei3");
          const body = formatBody(`${outOfHoursMessage}`, ticket);


          const debouncedSentMessage = debounce(
            async () => {
              await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                {
                  text: body
                }
              );
            },
            1000,
            ticket.id
          );
          debouncedSentMessage();

          //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
          // await ticket.update({
          //   queueId: queue.id,
          //   isOutOfHour: true,
          //   amountUsedBotQueues: ticket.amountUsedBotQueues + 1
          // });

          // return;

        }
        //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
        await ticket.update({
          queueId: queue.id,
          isOutOfHour: true,
          amountUsedBotQueues: ticket.amountUsedBotQueues + 1
        });
        // Emitir update do ticket (queueId/isOutOfHour mudou)
        await emitTicketUpdateSimple(ticket, companyId);
        return;
      }

      await UpdateTicketService({
        ticketData: {
          // amountUsedBotQueues: 0,
          queueId: choosenQueue.id
        },
        // ticketData: { queueId: queues.length ===1 ? null : choosenQueue.id },
        ticketId: ticket.id,
        companyId
      });
      // }

      if (choosenQueue.chatbots.length > 0 && !ticket.isGroup) {
        const sectionsRows = [];

        choosenQueue.chatbots.forEach((chatbot, index) => {
          sectionsRows.push({
            title: chatbot.name,
            rowId: `${index + 1}`
          });
        });
        sectionsRows.push({
          title: "Voltar Menu Inicial",
          rowId: "#"
        });
        const sections = [
          {
            title: 'Lista de Botões',
            rows: sectionsRows
          }
        ];

        const listMessage = {
          text: formatBody(`\u200e${queue.greetingMessage}\n`),
          title: "Lista\n",
          buttonText: "Clique aqui",
          //footer: ".",
          //listType: 2,
          sections
        };
        const sendMsg = await wbot.sendMessage(
          `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
          listMessage
        );

        await verifyMessage(sendMsg, ticket, contact, ticketTraking, undefined, false, false, wbot);

        if (settings?.settingsUserRandom === "enabled") {
          await UpdateTicketService({
            ticketData: { userId: randomUserId },
            ticketId: ticket.id,
            companyId
          });
        }
      }

      if (!choosenQueue.chatbots.length && choosenQueue.greetingMessage.length !== 0) {
        const body = formatBody(
          `\u200e${choosenQueue.greetingMessage}`,
          ticket
        );
        const sentMessage = await wbot.sendMessage(
          `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
          {
            text: body
          }
        );

        await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
      }

      if (!isNil(choosenQueue.fileListId)) {
        try {

          const publicFolder = path.resolve(
            __dirname,
            "..",
            "..",
            "..",
            "public"
          );

          const files = await ShowFileService(
            choosenQueue.fileListId,
            ticket.companyId
          );

          const folder = path.resolve(
            publicFolder,
            `company${ticket.companyId}`,
            "fileList",
            String(files.id)
          );

          for (const [index, file] of files.options.entries()) {
            const mediaSrc = {
              fieldname: "medias",
              originalname: file.path,
              encoding: "7bit",
              mimetype: file.mediaType,
              filename: file.path,
              path: path.resolve(folder, file.path)
            } as Express.Multer.File;

            // const debouncedSentMessagePosicao = debounce(
            //   async () => {
            const sentMessage = await SendWhatsAppMedia({
              media: mediaSrc,
              ticket,
              body: `\u200e ${file.name}`,
              isPrivate: false,
              isForwarded: false
            });

            await verifyMediaMessage(
              sentMessage,
              ticket,
              ticket.contact,
              ticketTraking,
              false,
              false,
              wbot
            );
            //   },
            //   2000,
            //   ticket.id
            // );
            // debouncedSentMessagePosicao();
          }
        } catch (error) {
          logger.info(error);
        }
      }

      await delay(4000);

      //se fila está parametrizada para encerrar ticket automaticamente
      if (choosenQueue.closeTicket) {
        try {
          await UpdateTicketService({
            ticketData: {
              status: "closed",
              queueId: choosenQueue.id
              // sendFarewellMessage: false,
            },
            ticketId: ticket.id,
            companyId
          });
        } catch (error) {
          logger.info(error);
        }

        return;
      }

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "queue",
        queueId: choosenQueue.id
      });

      if (enableQueuePosition && !choosenQueue.chatbots.length) {
        // Conta a posição na fila somente quando o recurso está habilitado
        const count = await Ticket.findAndCountAll({
          where: {
            userId: null,
            status: "pending",
            companyId,
            queueId: choosenQueue.id,
            whatsappId: wbot.id,
            isGroup: false
          }
        });

        // Lógica para enviar posição da fila de atendimento
        const qtd = count.count === 0 ? 1 : count.count;
        const msgFila = `${settings.sendQueuePositionMessage} *${qtd}*`;
        // const msgFila = `*Assistente Virtual:*\n{{ms}} *{{name}}*, sua posição na fila de atendimento é: *${qtd}*`;
        const bodyFila = formatBody(`${msgFila}`, ticket);
        const debouncedSentMessagePosicao = debounce(
          async () => {
            await wbot.sendMessage(
              `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
              }`,
              {
                text: bodyFila
              }
            );
          },
          3000,
          ticket.id
        );
        debouncedSentMessagePosicao();
      }
    } else {
      if (ticket.isGroup) return;

      if (
        maxUseBotQueues &&
        maxUseBotQueues !== 0 &&
        ticket.amountUsedBotQueues >= maxUseBotQueues
      ) {
        // await UpdateTicketService({
        //   ticketData: { queueId: queues[0].id },
        //   ticketId: ticket.id
        // });

        return;
      }

      if (timeUseBotQueues !== "0") {
        //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
        //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
        let dataLimite = new Date();
        let Agora = new Date();


        if (ticketTraking.chatbotAt !== null) {
          dataLimite.setMinutes(ticketTraking.chatbotAt.getMinutes() + (Number(timeUseBotQueues)));

          if (ticketTraking.chatbotAt !== null && Agora < dataLimite && timeUseBotQueues !== "0" && ticket.amountUsedBotQueues !== 0) {
            return
          }
        }
        await ticketTraking.update({
          chatbotAt: null
        })
      }

      wbot.presenceSubscribe(contact.remoteJid);


      let options = "";

      wbot.sendPresenceUpdate("composing", contact.remoteJid);

      console.log("============= queue menu =============")

      const body = formatBody(
        `\u200e${greetingMessage}\n\n${options}`,
        ticket
      );

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "chatBot"
      });

      await delay(1000);

      await wbot.sendPresenceUpdate('paused', contact.remoteJid)

      if (ticket.whatsapp.greetingMediaAttachment !== null) {


        const filePath = path.resolve("public", `company${companyId}`, ticket.whatsapp.greetingMediaAttachment);

        const fileExists = fs.existsSync(filePath);
        // console.log(fileExists);
        if (fileExists) {
          const debouncedSentgreetingMediaAttachment = debounce(
            async () => {
              try {
                const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
                if (!whatsapp || !whatsapp.number) {
                  console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                  throw new Error('Número de WhatsApp não encontrado');
                }
                const botNumber = whatsapp.number;

                const buttons = [];

                queues.forEach((queue, index) => {
                  buttons.push({
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                      display_text: queue.name,
                      id: `${index + 1}`
                    }),
                  });
                });

                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: "Encerrar atendimento",
                    id: "Sair"
                  }),
                });

                // Verifica se há uma mídia para enviar
                if (ticket.whatsapp.greetingMediaAttachment) {
                  const filePath = path.resolve("public", `company${companyId}`, ticket.whatsapp.greetingMediaAttachment);
                  const fileExists = fs.existsSync(filePath);

                  if (fileExists) {
                    // Carrega a imagem local
                    const imageMessageContent = await generateWAMessageContent(
                      { image: { url: filePath } }, // Caminho da imagem local
                      { upload: wbot.waUploadToServer! }
                    );
                    const imageMessage = imageMessageContent.imageMessage;

                    // Mensagem interativa com mídia
                    const interactiveMsg = {
                      viewOnceMessage: {
                        message: {
                          interactiveMessage: {
                            body: {
                              text: `\u200e${greetingMessage}`,
                            },
                            header: {
                              imageMessage,  // Anexa a imagem
                              hasMediaAttachment: true
                            },
                            nativeFlowMessage: {
                              buttons: buttons,
                              messageParamsJson: JSON.stringify({
                                from: 'apiv2',
                                templateId: '4194019344155670',
                              }),
                            },
                          },
                        },
                      },
                    };

                    const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
                    const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
                    await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

                    if (newMsg) {
                      await wbot.upsertMessage(newMsg, 'notify');
                    }
                  }
                }
              } catch (error) {
                console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
              }
            },
            1000,
            ticket.id
          );
          debouncedSentgreetingMediaAttachment();
        } else {
          const debouncedSentButton = debounce(
            async () => {
              try {
                const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
                if (!whatsapp || !whatsapp.number) {
                  console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                  throw new Error('Número de WhatsApp não encontrado');
                }
                const botNumber = whatsapp.number;

                const buttons = [];

                queues.forEach((queue, index) => {
                  buttons.push({
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                      display_text: queue.name,
                      id: `${index + 1}`
                    }),
                  });
                });

                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: "Encerrar atendimento",
                    id: "Sair"
                  }),
                });

                const interactiveMsg = {
                  viewOnceMessage: {
                    message: {
                      interactiveMessage: {
                        body: {
                          text: `\u200e${greetingMessage}`,
                        },
                        nativeFlowMessage: {
                          buttons: buttons,
                          messageParamsJson: JSON.stringify({
                            from: 'apiv2',
                            templateId: '4194019344155670',
                          }),
                        },
                      },
                    },
                  },
                };

                const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
                const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
                await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

                if (newMsg) {
                  await wbot.upsertMessage(newMsg, 'notify');
                }
              } catch (error) {
                console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
              }
            },
            1000,
            ticket.id
          );

          debouncedSentButton();
        }


        await UpdateTicketService({
          ticketData: {
          },
          ticketId: ticket.id,
          companyId
        });

        return
      } else {


        const debouncedSentButton = debounce(
          async () => {
            try {
              const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
              if (!whatsapp || !whatsapp.number) {
                console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                throw new Error('Número de WhatsApp não encontrado');
              }
              const botNumber = whatsapp.number;

              const buttons = [];

              queues.forEach((queue, index) => {
                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: queue.name,
                    id: `${index + 1}`
                  }),
                });
              });

              buttons.push({
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({
                  display_text: "Encerrar atendimento",
                  id: "Sair"
                }),
              });

              const interactiveMsg = {
                viewOnceMessage: {
                  message: {
                    interactiveMessage: {
                      body: {
                        text: `\u200e${greetingMessage}`,
                      },
                      nativeFlowMessage: {
                        buttons: buttons,
                        messageParamsJson: JSON.stringify({
                          from: 'apiv2',
                          templateId: '4194019344155670',
                        }),
                      },
                    },
                  },
                },
              };

              const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
              const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
              await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

              if (newMsg) {
                await wbot.upsertMessage(newMsg, 'notify');
              }
            } catch (error) {
              console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
            }
          },
          1000,
          ticket.id
        );



        await UpdateTicketService({
          ticketData: {

          },
          ticketId: ticket.id,
          companyId
        });
        debouncedSentButton();
      }
    }
  };

  const botButton = async () => {

    if (choosenQueue || (queues.length === 1 && chatbot)) {
      // console.log("entrou no choose", ticket.isOutOfHour, ticketTraking.chatbotAt)
      if (queues.length === 1) choosenQueue = queues[0]
      const queue = await Queue.findByPk(choosenQueue.id);

      if (ticket.isOutOfHour === false && ticketTraking.chatbotAt !== null) {
        await ticketTraking.update({
          chatbotAt: null
        });
        await ticket.update({
          amountUsedBotQueues: 0
        });
      }

      let currentSchedule;

      if (settings?.scheduleType === "queue") {
        currentSchedule = await VerifyCurrentSchedule(companyId, queue.id, 0);
      }

      if (
        settings?.scheduleType === "queue" &&
        ticket.status !== "open" &&
        !isNil(currentSchedule) &&
        (ticket.amountUsedBotQueues < maxUseBotQueues ||
          maxUseBotQueues === 0) &&
        (!currentSchedule || currentSchedule.inActivity === false) &&
        (!ticket.isGroup || ticket.whatsapp?.groupAsTicket === "enabled")
      ) {
        if (timeUseBotQueues !== "0") {
          //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
          //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
          let dataLimite = new Date();
          let Agora = new Date();

          if (ticketTraking.chatbotAt !== null) {
            dataLimite.setMinutes(
              ticketTraking.chatbotAt.getMinutes() + Number(timeUseBotQueues)
            );

            if (
              ticketTraking.chatbotAt !== null &&
              Agora < dataLimite &&
              timeUseBotQueues !== "0" &&
              ticket.amountUsedBotQueues !== 0
            ) {
              return;
            }
          }
          await ticketTraking.update({
            chatbotAt: null
          });
        }

        const outOfHoursMessage = queue.outOfHoursMessage;

        if (outOfHoursMessage !== "") {
          // console.log("entrei3");
          const body = formatBody(`${outOfHoursMessage}`, ticket);

          const debouncedSentMessage = debounce(
            async () => {
              await wbot.sendMessage(
                `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                }`,
                {
                  text: body
                }
              );
            },
            1000,
            ticket.id
          );
          debouncedSentMessage();

        }

        await ticket.update({
          queueId: queue.id,
          isOutOfHour: true,
          amountUsedBotQueues: ticket.amountUsedBotQueues + 1
        });
        // Emitir update do ticket (queueId/isOutOfHour mudou)
        await emitTicketUpdateSimple(ticket, companyId);
        return;
      }

      await UpdateTicketService({
        ticketData: {
          queueId: choosenQueue.id
        },
        ticketId: ticket.id,
        companyId
      });
      // }

      if (choosenQueue.chatbots.length > 0 && !ticket.isGroup) {
        const debouncedSentMessage = debounce(
          async () => {
            try {
              // Busca o número do WhatsApp associado ao ticket
              const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
              if (!whatsapp || !whatsapp.number) {
                console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                throw new Error('Número de WhatsApp não encontrado');
              }
              const botNumber = whatsapp.number;

              const buttons = [];

              // Adiciona os chatbots como botões
              choosenQueue.chatbots.forEach((chatbot, index) => {
                buttons.push({
                  name: 'quick_reply',  // Substitua por 'quick_reply' se necessário, dependendo do contexto
                  buttonParamsJson: JSON.stringify({
                    display_text: chatbot.name,
                    id: `${index + 1}`
                  })
                });
              });

              buttons.push({
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({
                  display_text: "Voltar Menu Inicial",
                  id: "#"
                })
              });
              const interactiveMsg = {
                viewOnceMessage: {
                  message: {
                    interactiveMessage: {
                      body: {
                        text: `\u200e${choosenQueue.greetingMessage}`,
                      },
                      nativeFlowMessage: {
                        buttons: buttons,
                        messageParamsJson: JSON.stringify({
                          from: 'apiv2',
                          templateId: '4194019344155670',
                        }),
                      },
                    },
                  },
                },
              };
              const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
              const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber, });
              await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id }
              );
              if (newMsg) {
                await wbot.upsertMessage(newMsg, 'notify');
              }
            } catch (error) {
              console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
            }
          },
          1000,
          ticket.id
        );
        debouncedSentMessage();

        if (settings?.settingsUserRandom === "enabled") {
          await UpdateTicketService({
            ticketData: { userId: randomUserId },
            ticketId: ticket.id,
            companyId
          });
        }
      }

      if (!choosenQueue.chatbots.length && choosenQueue.greetingMessage.length !== 0) {
        const body = formatBody(
          `\u200e${choosenQueue.greetingMessage}`,
          ticket
        );
        const sentMessage = await wbot.sendMessage(
          `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`,
          {
            text: body
          }
        );

        await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
      }

      if (!isNil(choosenQueue.fileListId)) {
        try {

          const publicFolder = path.resolve(__dirname, "..", "..", "..", "public");

          const files = await ShowFileService(choosenQueue.fileListId, ticket.companyId)

          const folder = path.resolve(publicFolder, `company${ticket.companyId}`, "fileList", String(files.id))

          for (const [index, file] of files.options.entries()) {
            const mediaSrc = {
              fieldname: 'medias',
              originalname: file.path,
              encoding: '7bit',
              mimetype: file.mediaType,
              filename: file.path,
              path: path.resolve(folder, file.path),
            } as Express.Multer.File

            // const debouncedSentMessagePosicao = debounce(
            //   async () => {
            const sentMessage = await SendWhatsAppMedia({ media: mediaSrc, ticket, body: `\u200e ${file.name}`, isPrivate: false, isForwarded: false });

            await verifyMediaMessage(sentMessage, ticket, ticket.contact, ticketTraking, false, false, wbot);
            //   },
            //   2000,
            //   ticket.id
            // );
            // debouncedSentMessagePosicao();
          };


        } catch (error) {
          logger.info(error);
        }
      }

      await delay(4000)


      //se fila está parametrizada para encerrar ticket automaticamente
      if (choosenQueue.closeTicket) {
        try {

          await UpdateTicketService({
            ticketData: {
              status: "closed",
              queueId: choosenQueue.id,
              // sendFarewellMessage: false,
            },
            ticketId: ticket.id,
            companyId,
          });
        } catch (error) {
          logger.info(error);
        }

        return;
      }

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "queue",
        queueId: choosenQueue.id
      });

      if (enableQueuePosition && !choosenQueue.chatbots.length) {
        // Conta a posição na fila somente quando o recurso está habilitado
        const count = await Ticket.findAndCountAll({
          where: {
            userId: null,
            status: "pending",
            companyId,
            queueId: choosenQueue.id,
            whatsappId: wbot.id,
            isGroup: false
          }
        });

        // Lógica para enviar posição da fila de atendimento
        const qtd = count.count === 0 ? 1 : count.count
        const msgFila = `${settings.sendQueuePositionMessage} *${qtd}*`;
        // const msgFila = `*Assistente Virtual:*\n{{ms}} *{{name}}*, sua posição na fila de atendimento é: *${qtd}*`;
        const bodyFila = formatBody(`${msgFila}`, ticket);
        const debouncedSentMessagePosicao = debounce(
          async () => {
            await wbot.sendMessage(
              `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
              }`,
              {
                text: bodyFila
              }
            );
          },
          3000,
          ticket.id
        );
        debouncedSentMessagePosicao();
      }


    } else {

      if (ticket.isGroup) return;

      if (maxUseBotQueues && maxUseBotQueues !== 0 && ticket.amountUsedBotQueues >= maxUseBotQueues) {
        // await UpdateTicketService({
        //   ticketData: { queueId: queues[0].id },
        //   ticketId: ticket.id
        // });

        return;
      }

      if (timeUseBotQueues !== "0") {
        //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
        //const ticketTraking = await FindOrCreateATicketTrakingService({ ticketId: ticket.id, companyId });
        let dataLimite = new Date();
        let Agora = new Date();


        if (ticketTraking.chatbotAt !== null) {
          dataLimite.setMinutes(ticketTraking.chatbotAt.getMinutes() + (Number(timeUseBotQueues)));


          if (ticketTraking.chatbotAt !== null && Agora < dataLimite && timeUseBotQueues !== "0" && ticket.amountUsedBotQueues !== 0) {
            return
          }
        }
        await ticketTraking.update({
          chatbotAt: null
        })
      }

      wbot.presenceSubscribe(contact.remoteJid);


      let options = "";

      wbot.sendPresenceUpdate("composing", contact.remoteJid);

      console.log("============= queue menu =============")

      const body = formatBody(
        `\u200e${greetingMessage}\n\n${options}`,
        ticket
      );

      await CreateLogTicketService({
        ticketId: ticket.id,
        type: "chatBot"
      });

      await delay(1000);

      await wbot.sendPresenceUpdate('paused', contact.remoteJid)

      if (ticket.whatsapp.greetingMediaAttachment !== null) {


        const filePath = path.resolve("public", `company${companyId}`, ticket.whatsapp.greetingMediaAttachment);

        const fileExists = fs.existsSync(filePath);
        // console.log(fileExists);
        if (fileExists) {
          const debouncedSentgreetingMediaAttachment = debounce(
            async () => {
              try {
                const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
                if (!whatsapp || !whatsapp.number) {
                  console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                  throw new Error('Número de WhatsApp não encontrado');
                }
                const botNumber = whatsapp.number;

                const buttons = [];

                queues.forEach((queue, index) => {
                  buttons.push({
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                      display_text: queue.name,
                      id: `${index + 1}`
                    }),
                  });
                });

                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: "Encerrar atendimento",
                    id: "Sair"
                  }),
                });

                // Verifica se há uma mídia para enviar
                if (ticket.whatsapp.greetingMediaAttachment) {
                  const filePath = path.resolve("public", `company${companyId}`, ticket.whatsapp.greetingMediaAttachment);
                  const fileExists = fs.existsSync(filePath);

                  if (fileExists) {
                    // Carrega a imagem local
                    const imageMessageContent = await generateWAMessageContent(
                      { image: { url: filePath } }, // Caminho da imagem local
                      { upload: wbot.waUploadToServer! }
                    );
                    const imageMessage = imageMessageContent.imageMessage;

                    // Mensagem interativa com mídia
                    const interactiveMsg = {
                      viewOnceMessage: {
                        message: {
                          interactiveMessage: {
                            body: {
                              text: `\u200e${greetingMessage}`,
                            },
                            header: {
                              imageMessage,  // Anexa a imagem
                              hasMediaAttachment: true
                            },
                            nativeFlowMessage: {
                              buttons: buttons,
                              messageParamsJson: JSON.stringify({
                                from: 'apiv2',
                                templateId: '4194019344155670',
                              }),
                            },
                          },
                        },
                      },
                    };

                    const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
                    const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
                    await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

                    if (newMsg) {
                      await wbot.upsertMessage(newMsg, 'notify');
                    }
                  }
                }
              } catch (error) {
                console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
              }
            },
            1000,
            ticket.id
          );
          debouncedSentgreetingMediaAttachment();
        } else {
          const debouncedSentButton = debounce(
            async () => {
              try {
                const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
                if (!whatsapp || !whatsapp.number) {
                  console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                  throw new Error('Número de WhatsApp não encontrado');
                }
                const botNumber = whatsapp.number;

                const buttons = [];

                queues.forEach((queue, index) => {
                  buttons.push({
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                      display_text: queue.name,
                      id: `${index + 1}`
                    }),
                  });
                });

                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: "Encerrar atendimento",
                    id: "Sair"
                  }),
                });

                const interactiveMsg = {
                  viewOnceMessage: {
                    message: {
                      interactiveMessage: {
                        body: {
                          text: `\u200e${greetingMessage}`,
                        },
                        nativeFlowMessage: {
                          buttons: buttons,
                          messageParamsJson: JSON.stringify({
                            from: 'apiv2',
                            templateId: '4194019344155670',
                          }),
                        },
                      },
                    },
                  },
                };

                const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
                const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
                await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

                if (newMsg) {
                  await wbot.upsertMessage(newMsg, 'notify');
                }
              } catch (error) {
                console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
              }
            },
            1000,
            ticket.id
          );

          debouncedSentButton();
        }


        await UpdateTicketService({
          ticketData: {
          },
          ticketId: ticket.id,
          companyId
        });

        return
      } else {


        const debouncedSentButton = debounce(
          async () => {
            try {
              const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
              if (!whatsapp || !whatsapp.number) {
                console.error('Número de WhatsApp não encontrado para o ticket:', ticket.whatsappId);
                throw new Error('Número de WhatsApp não encontrado');
              }
              const botNumber = whatsapp.number;

              const buttons = [];

              queues.forEach((queue, index) => {
                buttons.push({
                  name: 'quick_reply',
                  buttonParamsJson: JSON.stringify({
                    display_text: queue.name,
                    id: `${index + 1}`
                  }),
                });
              });

              buttons.push({
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({
                  display_text: "Encerrar atendimento",
                  id: "Sair"
                }),
              });

              const interactiveMsg = {
                viewOnceMessage: {
                  message: {
                    interactiveMessage: {
                      body: {
                        text: `\u200e${greetingMessage}`,
                      },
                      nativeFlowMessage: {
                        buttons: buttons,
                        messageParamsJson: JSON.stringify({
                          from: 'apiv2',
                          templateId: '4194019344155670',
                        }),
                      },
                    },
                  },
                },
              };

              const jid = `${contact.number}@${ticket.isGroup ? 'g.us' : 's.whatsapp.net'}`;
              const newMsg = generateWAMessageFromContent(jid, interactiveMsg, { userJid: botNumber });
              await wbot.relayMessage(jid, newMsg.message!, { messageId: newMsg.key.id });

              if (newMsg) {
                await wbot.upsertMessage(newMsg, 'notify');
              }
            } catch (error) {
              console.error('Erro ao enviar ou fazer upsert da mensagem:', error);
            }
          },
          1000,
          ticket.id
        );



        await UpdateTicketService({
          ticketData: {

          },
          ticketId: ticket.id,
          companyId
        });
        debouncedSentButton();
      }
    }
  };

  if (typeBot === "text") {
    return botText();
  }

  if (typeBot === "list") {
    return botList();
  }

  if (typeBot === "button") {
    return botButton();
  }

  if (typeBot === "button" && queues.length > 3) {
    return botText();
  }
};

export const verifyRating = (ticketTraking: TicketTraking) => {
  if (
    ticketTraking &&
    ticketTraking.finishedAt === null &&
    ticketTraking.closedAt !== null &&
    ticketTraking.userId !== null &&
    ticketTraking.ratingAt === null
  ) {
    return true;
  }
  return false;
};

export const handleRating = async (
  rate: number,
  ticket: Ticket,
  ticketTraking: TicketTraking
) => {
  const io = getIO();
  const companyId = ticket.companyId;


  // console.log("GETTING WHATSAPP HANDLE RATING", ticket.whatsappId, ticket.id)
  const { complationMessage } = await ShowWhatsAppService(
    ticket.whatsappId,

    companyId
  );

  let finalRate = rate;

  if (rate < 0) {
    finalRate = 0;
  }
  if (rate > 10) {
    finalRate = 10;
  }

  await UserRating.create({
    ticketId: ticketTraking.ticketId,
    companyId: ticketTraking.companyId,
    userId: ticketTraking.userId,
    rate: finalRate
  });

  if (
    !isNil(complationMessage) &&
    complationMessage !== "" &&
    !ticket.isGroup
  ) {
    const body = formatBody(`\u200e${complationMessage}`, ticket);
    if (ticket.channel === "whatsapp") {
      const msg = await SendWhatsAppMessage({ body, ticket });

      await verifyMessage(msg, ticket, ticket.contact, ticketTraking, undefined, false, false, undefined);
    }

    if (["facebook", "instagram"].includes(ticket.channel)) {
      await sendFaceMessage({ body, ticket });
    }
  }

  await ticket.update({
    isBot: false,
    status: "closed",
    amountUsedBotQueuesNPS: 0
  });

  //loga fim de atendimento
  await CreateLogTicketService({
    userId: ticket.userId,
    queueId: ticket.queueId,
    ticketId: ticket.id,
    type: "closed"
  });

  // Recarrega ticket com associações para emitir evento Socket.IO completo
  ticket = await ShowTicketService(ticket.id, companyId);

  // CQRS: Emitir eventos via TicketEventBus (oldStatus=nps pois ticket saiu de avaliação)
  ticketEventBus.publishTicketDeleted(companyId, ticket.id, ticket.uuid, "nps");
  ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
};

const sanitizeName = (name: string): string => {
  let sanitized = name.split(" ")[0];
  sanitized = sanitized.replace(/[^a-zA-Z0-9]/g, "");
  return sanitized.substring(0, 60);
};

const deleteFileSync = (path: string): void => {
  try {
    fs.unlinkSync(path);
  } catch (error) {
    console.error("Erro ao deletar o arquivo:", error);
  }
};

export const convertTextToSpeechAndSaveToFile = (
  text: string,
  filename: string,
  subscriptionKey: string,
  serviceRegion: string,
  voice: string = "pt-BR-FabioNeural",
  audioToFormat: string = "mp3"
): Promise<void> => {
  return new Promise((resolve, reject) => {
    const speechConfig = SpeechConfig.fromSubscription(
      subscriptionKey,
      serviceRegion
    );
    speechConfig.speechSynthesisVoiceName = voice;
    const audioConfig = AudioConfig.fromAudioFileOutput(`${filename}.wav`);
    const synthesizer = new SpeechSynthesizer(speechConfig, audioConfig);
    synthesizer.speakTextAsync(
      text,
      result => {
        if (result) {
          convertWavToAnotherFormat(
            `${filename}.wav`,
            `${filename}.${audioToFormat}`,
            audioToFormat
          )
            .then(output => {
              resolve();
            })
            .catch(error => {
              console.error(error);
              reject(error);
            });
        } else {
          reject(new Error("No result from synthesizer"));
        }
        synthesizer.close();
      },
      error => {
        console.error(`Error: ${error}`);
        synthesizer.close();
        reject(error);
      }
    );
  });
};

const convertWavToAnotherFormat = (
  inputPath: string,
  outputPath: string,
  toFormat: string
) => {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(inputPath)
      .toFormat(toFormat)
      .on("end", () => resolve(outputPath))
      .on("error", (err: { message: any }) =>
        reject(new Error(`Error converting file: ${err.message}`))
      )
      .save(outputPath);
  });
};

export const keepOnlySpecifiedChars = (str: string) => {
  return str.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚâêîôûÂÊÎÔÛãõÃÕçÇ!?.,;:\s]/g, "");
};

export const transferQueue = async (
  queueId: number,
  ticket: Ticket,
  contact: Contact
): Promise<void> => {
  // Quando a IA decide transferir (via "Ação: Transferir para o setor de atendimento"),
  // tiramos o ticket do modo bot e colocamos em "pending" na fila indicada,
  // para que um atendente humano possa assumi-lo normalmente.
  await UpdateTicketService({
    ticketData: {
      queueId: queueId,
      status: "pending",
      isBot: false
    },
    ticketId: ticket.id,
    companyId: ticket.companyId
  });
};

// Validação da resposta capturada pelos nós "question"/"waitReply" do
// FlowBuilder (data.validation): text sempre válido; os demais formatos
// usam regras simples — resposta inválida mantém o ticket aguardando.
const isFlowAnswerValid = (validation: string, answer: string): boolean => {
  const v = String(validation || "");
  const a = String(answer || "").trim();
  if (v === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a);
  if (v === "phone") return /^\+?\d{8,15}$/.test(a.replace(/[^\d+]/g, ""));
  if (v === "number") return a !== "" && !isNaN(Number(a));
  if (v === "cpf") return a.replace(/\D/g, "").length === 11;
  return true; // "text" e tipos desconhecidos sempre válidos
};

const flowbuilderIntegration = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  companyId: number,
  queueIntegration: QueueIntegrations,
  ticket: Ticket,
  contact: Contact,
  isFirstMsg?: Ticket,
  isTranfered?: boolean
) => {
  const io = getIO();
  const quotedMsg = await verifyQuotedMessage(msg, companyId);
  const body = getBodyMessage(msg);

  /*
  const messageData = {
    wid: msg.key.id,
    ticketId: ticket.id,
    contactId: msg.key.fromMe ? undefined : contact.id,
    body: body,
    fromMe: msg.key.fromMe,
    read: msg.key.fromMe,
    quotedMsgId: quotedMsg?.id,
    ack: Number(String(msg.status).replace('PENDING', '2').replace('NaN', '1')) || 2,
    remoteJid: msg.key.remoteJid,
    participant: msg.key.participant,
    dataJson: JSON.stringify(msg),
    createdAt: new Date(
      Math.floor(getTimestampMessage(msg.messageTimestamp) * 1000)
    ).toISOString(),
    ticketImported: ticket.imported,
  };


  await CreateMessageService({ messageData, companyId: ticket.companyId });

  */

  if (!msg.key.fromMe && ticket.status === "closed") {

    await ticket.update({ status: "pending" });
    await ticket.reload({
      include: [
        { model: Queue, as: "queue" },
        { model: User, as: "user" },
        { model: Contact, as: "contact" }
      ]
    });
    await UpdateTicketService({
      ticketData: { status: "pending", integrationId: ticket.integrationId },
      ticketId: ticket.id,
      companyId
    });

    // Eventos Socket.IO já emitidos pelo UpdateTicketService via TicketEventBus
  }

  const whatsapp = await ShowWhatsAppService(wbot.id!, companyId);

  const listPhrase = await FlowCampaignModel.findAll({
    where: {
      whatsappId: whatsapp.id
    }
  });

  if (
    !isFirstMsg &&
    listPhrase.filter(item => item.phrase === body).length === 0
  ) {
    const flow = await FlowBuilderModel.findOne({
      where: {
        id: whatsapp.flowIdWelcome
      }
    });
    if (flow) {
      const nodes: INodes[] = flow.flow["nodes"];
      const connections: IConnections[] = flow.flow["connections"];

      const mountDataContact = {
        number: contact.number,
        name: contact.name,
        email: contact.email
      };

      // const worker = new Worker("./src/services/WebhookService/WorkerAction.ts");

      // // Enviar as variáveis como parte da mensagem para o Worker
      // console.log('DISPARO1')
      // const data = {
      //   idFlowDb: flowUse.flowIdWelcome,
      //   companyId: ticketUpdate.companyId,
      //   nodes: nodes,
      //   connects: connections,
      //   nextStage: flow.flow["nodes"][0].id,
      //   dataWebhook: null,
      //   details: "",
      //   hashWebhookId: "",
      //   pressKey: null,
      //   idTicket: ticketUpdate.id,
      //   numberPhrase: mountDataContact
      // };
      // worker.postMessage(data);
      // worker.on("message", message => {
      //   console.log(`Mensagem do worker: ${message}`);
      // });

      await ActionsWebhookService(
        whatsapp.id,
        whatsapp.flowIdWelcome,
        ticket.companyId,
        nodes,
        connections,
        flow.flow["nodes"][0].id,
        null,
        "",
        "",
        null,
        ticket.id,
        mountDataContact,
        msg
      );
    }
  }

  const dateTicket = new Date(
    isFirstMsg?.updatedAt ? isFirstMsg.updatedAt : ""
  );
  const dateNow = new Date();
  const diferencaEmMilissegundos = Math.abs(
    differenceInMilliseconds(dateTicket, dateNow)
  );
  const seisHorasEmMilissegundos = 1000;

  if (
    listPhrase.filter(item => item.phrase === body).length === 0 &&
    diferencaEmMilissegundos >= seisHorasEmMilissegundos &&
    isFirstMsg
  ) {

    const flow = await FlowBuilderModel.findOne({
      where: {
        id: whatsapp.flowIdNotPhrase
      }
    });

    if (flow) {
      const nodes: INodes[] = flow.flow["nodes"];
      const connections: IConnections[] = flow.flow["connections"];

      const mountDataContact = {
        number: contact.number,
        name: contact.name,
        email: contact.email
      };

      await ActionsWebhookService(
        whatsapp.id,
        whatsapp.flowIdNotPhrase,
        ticket.companyId,
        nodes,
        connections,
        flow.flow["nodes"][0].id,
        null,
        "",
        "",
        null,
        ticket.id,
        mountDataContact,
        msg
      );
    }
  }

  // Campaign fluxo
  if (listPhrase.filter(item => item.phrase === body).length !== 0) {
    const flowDispar = listPhrase.filter(item => item.phrase === body)[0];
    const flow = await FlowBuilderModel.findOne({
      where: {
        id: flowDispar.flowId
      }
    });
    const nodes: INodes[] = flow.flow["nodes"];
    const connections: IConnections[] = flow.flow["connections"];

    const mountDataContact = {
      number: contact.number,
      name: contact.name,
      email: contact.email
    };

    //const worker = new Worker("./src/services/WebhookService/WorkerAction.ts");

    //console.log('DISPARO3')
    // Enviar as variáveis como parte da mensagem para o Worker
    // const data = {
    //   idFlowDb: flowDispar.flowId,
    //   companyId: ticketUpdate.companyId,
    //   nodes: nodes,
    //   connects: connections,
    //   nextStage: flow.flow["nodes"][0].id,
    //   dataWebhook: null,
    //   details: "",
    //   hashWebhookId: "",
    //   pressKey: null,
    //   idTicket: ticketUpdate.id,
    //   numberPhrase: mountDataContact
    // };
    // worker.postMessage(data);

    // worker.on("message", message => {
    //   console.log(`Mensagem do worker: ${message}`);
    // });

    await ActionsWebhookService(
      whatsapp.id,
      flowDispar.flowId,
      ticket.companyId,
      nodes,
      connections,
      flow.flow["nodes"][0].id,
      null,
      "",
      "",
      null,
      ticket.id,
      mountDataContact
    );
    return;
  }

  if (ticket.flowWebhook) {
    const webhook = await WebhookModel.findOne({
      where: {
        company_id: ticket.companyId,
        hash_id: ticket.hashFlowId
      }
    });

    if (webhook && webhook.config["details"]) {
      const flow = await FlowBuilderModel.findOne({
        where: {
          id: webhook.config["details"].idFlow
        }
      });
      const nodes: INodes[] = flow.flow["nodes"];
      const connections: IConnections[] = flow.flow["connections"];

      // const worker = new Worker("./src/services/WebhookService/WorkerAction.ts");

      // console.log('DISPARO4')
      // // Enviar as variáveis como parte da mensagem para o Worker
      // const data = {
      //   idFlowDb: webhook.config["details"].idFlow,
      //   companyId: ticketUpdate.companyId,
      //   nodes: nodes,
      //   connects: connections,
      //   nextStage: ticketUpdate.lastFlowId,
      //   dataWebhook: ticketUpdate.dataWebhook,
      //   details: webhook.config["details"],
      //   hashWebhookId: ticketUpdate.hashFlowId,
      //   pressKey: body,
      //   idTicket: ticketUpdate.id,
      //   numberPhrase: ""
      // };
      // worker.postMessage(data);

      // worker.on("message", message => {
      //   console.log(`Mensagem do worker: ${message}`);
      // });

      await ActionsWebhookService(
        whatsapp.id,
        webhook.config["details"].idFlow,
        ticket.companyId,
        nodes,
        connections,
        ticket.lastFlowId,
        ticket.dataWebhook,
        webhook.config["details"],
        ticket.hashFlowId,
        body,
        ticket.id
      );
    } else {
      const flow = await FlowBuilderModel.findOne({
        where: {
          id: ticket.flowStopped
        }
      });

      const nodes: INodes[] = flow.flow["nodes"];
      const connections: IConnections[] = flow.flow["connections"];

      if (!ticket.lastFlowId) {
        return;
      }

      const mountDataContact = {
        number: contact.number,
        name: contact.name,
        email: contact.email
      };

      // const worker = new Worker("./src/services/WebhookService/WorkerAction.ts");

      // console.log('DISPARO5')
      // // Enviar as variáveis como parte da mensagem para o Worker
      // const data = {
      //   idFlowDb: parseInt(ticketUpdate.flowStopped),
      //   companyId: ticketUpdate.companyId,
      //   nodes: nodes,
      //   connects: connections,
      //   nextStage: ticketUpdate.lastFlowId,
      //   dataWebhook: null,
      //   details: "",
      //   hashWebhookId: "",
      //   pressKey: body,
      //   idTicket: ticketUpdate.id,
      //   numberPhrase: mountDataContact
      // };
      // worker.postMessage(data);
      // worker.on("message", message => {
      //   console.log(`Mensagem do worker: ${message}`);
      // });

      await ActionsWebhookService(
        whatsapp.id,
        parseInt(ticket.flowStopped),
        ticket.companyId,
        nodes,
        connections,
        ticket.lastFlowId,
        null,
        "",
        "",
        body,
        ticket.id,
        mountDataContact,
        msg
      );
    }
  }
};
export const handleMessageIntegration = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  companyId: number,
  queueIntegration: QueueIntegrations,
  ticket: Ticket,
  isMenu: boolean,
  whatsapp: Whatsapp,
  contact: Contact,
  isFirstMsg: Ticket | null
): Promise<void> => {
  const msgType = getTypeMessage(msg);

  if (queueIntegration.type === "n8n" || queueIntegration.type === "webhook") {
    if (queueIntegration?.urlN8N) {
      const options = {
        method: "POST",
        url: queueIntegration?.urlN8N,
        headers: {
          "Content-Type": "application/json"
        },
        json: msg
      };
      try {
        request(options, function (error, response) {
          if (error) {
            throw new Error(error);
          } else {
            console.log(response.body);
          }
        });
      } catch (error) {
        throw new Error(error);
      }
    }
  } else if (queueIntegration.type === "dialogflow") {
    let inputAudio: string | undefined;

    if (msgType === "audioMessage") {
      let filename = `${msg.messageTimestamp}.ogg`;
      readFile(
        join(
          __dirname,
          "..",
          "..",
          "..",
          "public",
          `company${companyId}`,
          filename
        ),
        "base64",
        (err, data) => {
          inputAudio = data;
          if (err) {
            logger.error(err);
          }
        }
      );
    } else {
      inputAudio = undefined;
    }

    const debouncedSentMessage = debounce(
      async () => {
        await sendDialogflowAwswer(
          wbot,
          ticket,
          msg as any,
          ticket.contact,
          inputAudio,
          companyId,
          queueIntegration
        );
      },
      500,
      ticket.id
    );
    debouncedSentMessage();
  } else if (queueIntegration.type === "typebot") {
    // await typebots(ticket, msg, wbot, queueIntegration);
    await typebotListener({ ticket, msg, wbot, typebot: queueIntegration });
  } else if (queueIntegration.type === "flowbuilder") {
    if (!isMenu) {
      const integrations = await ShowQueueIntegrationService(
        whatsapp.integrationId,
        companyId
      );
      await flowbuilderIntegration(
        msg,
        wbot,
        companyId,
        integrations,
        ticket,
        contact,
        isFirstMsg
      );
    } else {
      if (
        !isNaN(parseInt(ticket.lastMessage)) &&
        ticket.status !== "open" &&
        ticket.status !== "closed"
      ) {
        await flowBuilderQueue(
          ticket,
          msg,
          wbot,
          whatsapp,
          companyId,
          contact,
          isFirstMsg
        );
      }
    }
  }
};

const flowBuilderQueue = async (
  ticket: Ticket,
  msg: proto.IWebMessageInfo,
  wbot: Session,
  whatsapp: Whatsapp,
  companyId: number,
  contact: Contact,
  isFirstMsg: Ticket
) => {
  const body = getBodyMessage(msg);

  const flow = await FlowBuilderModel.findOne({
    where: {
      id: ticket.flowStopped
    }
  });

  const mountDataContact = {
    number: contact.number,
    name: contact.name,
    email: contact.email
  };

  const nodes: INodes[] = flow.flow["nodes"];
  const connections: IConnections[] = flow.flow["connections"];

  if (!ticket.lastFlowId) {
    return;
  }

  if (
    ticket.status === "closed" ||
    ticket.status === "interrupted" ||
    ticket.status === "open"
  ) {
    return;
  }

  await ActionsWebhookService(
    whatsapp.id,
    parseInt(ticket.flowStopped),
    ticket.companyId,
    nodes,
    connections,
    ticket.lastFlowId,
    null,
    "",
    "",
    body,
    ticket.id,
    mountDataContact,
    msg
  );

  //const integrations = await ShowQueueIntegrationService(whatsapp.integrationId, companyId);
  //await handleMessageIntegration(msg, wbot, companyId, integrations, ticket, contact, isFirstMsg)
};

const handleMessage = async (
  msg: proto.IWebMessageInfo,
  wbot: Session,
  companyId: number,
  isImported: boolean = false
): Promise<void> => {

  if (!isValidMsg(msg)) {
    return;
  }

  // =================================================================
  // SELFCHAT DETECTION: Processar mensagens selfchat com ticket fixo
  // =================================================================
  // Selfchat é quando você envia mensagens para o próprio número (usado para anotações)
  // Para exibir em todos os dispositivos, sempre usamos o mesmo ticket
  const me = getMeSocket(wbot);
  const remoteJidNormalized = jidNormalizedUser(msg.key.remoteJid);
  let isSelfChat = false;

  // Verifica se remoteJid é o próprio número do usuário (com ou sem @s.whatsapp.net)
  if (msg.key.fromMe && remoteJidNormalized === me.id) {
    isSelfChat = true;
    logger.debug({
      msgId: msg.key.id,
      remoteJid: msg.key.remoteJid,
    }, "[handleMessage] Selfchat detectado - Usando ticket fixo.");
  }

  // Sincronização de LIDs: Se a mensagem for "fromMe" e o remoteJid for o próprio LID do bot,
  // isso geralmente é uma mensagem de sincronização interna (Note to Self / Sync).
  if (msg.key.fromMe && msg.key.remoteJid && msg.key.remoteJid.includes("@lid")) {
    const wbotUser = wbot.user?.id || "";
    if (wbotUser.includes(msg.key.remoteJid)) {
      isSelfChat = true;
      logger.debug({
        msgId: msg.key.id,
        remoteJid: msg.key.remoteJid,
      }, "[handleMessage] Self-LID (Sync/NoteToSelf) detectado - Usando ticket fixo.");
    }
  }
  // =================================================================

  try {
    let queueId: number = null;
    let tagsId: number = null;
    let userId: number = null;

    let bodyMessage = getBodyMessage(msg);
    const msgType = getTypeMessage(msg);

    // TRATAMENTO DE REAÇÕES (ReactionMessage) - Versão compatível com Frontend
    if (msgType === "reactionMessage") {
      const reactionContent = msg.message?.reactionMessage?.text;
      const targetQuotedId = msg.message?.reactionMessage?.key?.id;

      if (!targetQuotedId) return;

      // 1. Verificar se a mensagem alvo existe
      const targetMessage = await Message.findOne({
        where: { wid: targetQuotedId, companyId }
      });

      if (!targetMessage) {
        logger.warn(`[handleMessage] Reação ignorada: Mensagem alvo ${targetQuotedId} não encontrada no banco.`);
        return;
      }

      // 2. Unicidade: Se este usuário já reagiu a esta mensagem, remover a reação antiga
      const senderJid = msg.key.participant || msg.key.remoteJid;
      const oldReaction = await Message.findOne({
        where: {
          quotedMsgId: targetMessage.id, // ID interno
          participant: senderJid,
          mediaType: "reactionMessage",
          companyId
        }
      });

      if (oldReaction) {
        await oldReaction.destroy();
        // Emitir delete via MessageEventBus (usa UUID do ticket, não ID numérico)
        const reactionTicket = await Ticket.findByPk(targetMessage.ticketId, { attributes: ["id", "uuid"] });
        if (reactionTicket) {
          messageEventBus.publishMessageDeleted(
            companyId,
            reactionTicket.id,
            reactionTicket.uuid,
            oldReaction.id
          );
        }
      }

      // 3. Se reactionContent for vazio, significa que a reação foi removida no WhatsApp
      if (!reactionContent) {
        return; // Já destruímos e emitimos o delete acima
      }

      // 4. Continuar para o fluxo normal de criação (que usará verifyMessage)
      // Mas vamos injetar os dados necessários para o verifyMessage funcionar perfeitamente
      // CRÍTICO: Passar o ID da mensagem alvo para garantir que a reação seja vinculada corretamente
      (msg as any).__targetMessageId = targetMessage.id;
      (msg as any).__targetMessageWid = targetQuotedId;
    }

    const hasMedia =
      msg.message?.imageMessage ||
      msg.message?.audioMessage ||
      msg.message?.videoMessage ||
      msg.message?.stickerMessage ||
      msg.message?.documentMessage ||
      msg.message?.documentWithCaptionMessage?.message?.documentMessage ||
      // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage ||
      // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.videoMessage ||
      // msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.audioMessage ||
      msg.message?.ephemeralMessage?.message?.audioMessage ||
      msg.message?.ephemeralMessage?.message?.documentMessage ||
      msg.message?.ephemeralMessage?.message?.videoMessage ||
      msg.message?.ephemeralMessage?.message?.stickerMessage ||
      msg.message?.ephemeralMessage?.message?.imageMessage ||
      msg.message?.viewOnceMessage?.message?.imageMessage ||
      msg.message?.viewOnceMessage?.message?.videoMessage ||
      msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
        ?.imageMessage ||
      msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
        ?.videoMessage ||
      msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
        ?.audioMessage ||
      msg.message?.ephemeralMessage?.message?.viewOnceMessage?.message
        ?.documentMessage ||
      msg.message?.documentWithCaptionMessage?.message?.documentMessage ||
      msg.message?.templateMessage?.hydratedTemplate?.imageMessage ||
      msg.message?.templateMessage?.hydratedTemplate?.documentMessage ||
      msg.message?.templateMessage?.hydratedTemplate?.videoMessage ||
      msg.message?.templateMessage?.hydratedFourRowTemplate?.imageMessage ||
      msg.message?.templateMessage?.hydratedFourRowTemplate?.documentMessage ||
      msg.message?.templateMessage?.hydratedFourRowTemplate?.videoMessage ||
      msg.message?.templateMessage?.fourRowTemplate?.imageMessage ||
      msg.message?.templateMessage?.fourRowTemplate?.documentMessage ||
      msg.message?.templateMessage?.fourRowTemplate?.videoMessage ||
      msg.message?.interactiveMessage?.header?.imageMessage ||
      msg.message?.interactiveMessage?.header?.documentMessage ||
      msg.message?.interactiveMessage?.header?.videoMessage ||
      msg.message?.highlyStructuredMessage?.hydratedHsm?.hydratedTemplate
        ?.documentMessage ||
      msg.message?.highlyStructuredMessage?.hydratedHsm?.hydratedTemplate
        ?.videoMessage ||
      msg.message?.highlyStructuredMessage?.hydratedHsm?.hydratedTemplate
        ?.imageMessage ||
      msg.message?.highlyStructuredMessage?.hydratedHsm?.hydratedTemplate
        ?.locationMessage;

    if (msg.key.fromMe) {
      if (/\u200e/.test(bodyMessage)) return;

      if (
        !hasMedia &&
        msgType !== "conversation" &&
        msgType !== "extendedTextMessage" &&
        msgType !== "contactMessage" &&
        msgType !== "reactionMessage" &&
        msgType !== "ephemeralMessage" &&
        msgType !== "protocolMessage" &&
        msgType !== "viewOnceMessage" &&
        msgType !== "editedMessage" &&
        msgType !== "hydratedContentText"
      )
        return;
    }

    const isGroup = msg.key.remoteJid?.endsWith("@g.us");

    const whatsapp = await ShowWhatsAppService(wbot.id!, companyId);

    if (!whatsapp.allowGroup && isGroup) return;

    // Buscar configurações da empresa
    const settings = await CompaniesSettings.findOne({
      where: { companyId }
    });

    // NOVA FUNCIONALIDADE: Verificar se captura automática de contatos de grupos está habilitada
    const autoCaptureGroupContacts = settings?.autoCaptureGroupContacts === "enabled";

    // ═══════════════════════════════════════════════════════════════
    // NOVO FLUXO: ContactResolverService (substitui getContactMessage + verifyContact)
    // ═══════════════════════════════════════════════════════════════

    let contact: Contact | null = null;
    let groupContact: Contact | undefined;

    // ═══════════════════════════════════════════════════════════════════
    // PARA GRUPOS: Criar contato do grupo PRIMEIRO (antes de tentar resolver participante)
    // Isso garante fallback caso o participante não seja resolvido
    // ═══════════════════════════════════════════════════════════════════
    if (isGroup) {
      const groupJid = msg.key.remoteJid;
      let groupSubject = getFallbackGroupName(groupJid);

      // Tentar obter nome do grupo do cache ou metadados
      const cachedMetadata = getGroupMetadataFromCache(groupJid);
      if (cachedMetadata) {
        groupSubject = cachedMetadata.subject || groupSubject;
      } else if (!shouldBackoffGroupMetadata(groupJid)) {
        try {
          // PROTEÇÃO: Timeout de 5s para prevenir travamento do websocket
          const grupoMeta = await Promise.race([
            wbot.groupMetadata(groupJid),
            new Promise((_, reject) => 
              setTimeout(() => reject(new Error('groupMetadata timeout')), 5000)
            )
          ]) as any;
          
          groupSubject = grupoMeta?.subject || groupSubject;
          setGroupMetadataCache(groupJid, groupSubject);
        } catch (error: any) {
          // Rate limit: registrar backoff se for erro persistente
          if (isRateLimitError(error) || error.message?.includes('timeout')) {
            registerGroupMetadataBackoff(groupJid);
          }
          // Ignorar erros de metadados, usar JID como nome
          logger.debug(`[handleMessage] Erro ao buscar metadados do grupo ${groupJid}: ${error.message}`);
        }
      }

      // Criar/atualizar contato do grupo
      try {
        groupContact = await CreateOrUpdateContactService({
          name: groupSubject,
          number: groupJid,
          isGroup: true,
          companyId,
          whatsappId: wbot.id,
          wbot
        });
      } catch (e) {
        logger.error({ err: e, groupJid }, "[handleMessage] Falha ao criar contato do grupo");
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    // Tentar resolver contato do participante (pode retornar null para LID não resolvido)
    // ═══════════════════════════════════════════════════════════════════
    const contactResolution = await resolveMessageContact(msg, wbot, companyId);
    
    // Se contact é null E NÃO é grupo, é mensagem do próprio bot para si mesmo - ignorar
    // Para grupos, null é aceitável (usaremos groupContact como fallback)
    if (!contactResolution.contact && !isGroup) {
      logger.info("[handleMessage] Mensagem do próprio bot ignorada (self-message 1:1)");
      return;
    }
    
    contact = contactResolution.contact;

    // FALLBACK CRÍTICO: Se não encontrou contato do participante em grupo, usar o do grupo
    // Isso garante que a mensagem SEMPRE seja salva no ticket do grupo
    if (!contact && isGroup && groupContact) {
      contact = groupContact;
      logger.info({
        groupJid: msg.key.remoteJid,
        participant: msg.key.participant,
        groupContactId: groupContact.id
      }, "[handleMessage] Usando contato do grupo como fallback (participante não resolvido)");
    }

    // Se ainda assim não tiver contato, falhar com erro (não descartar silenciosamente)
    if (!contact) {
      logger.error('[handleMessage] ERRO CRÍTICO: Contato não encontrado nem criado', {
        remoteJid: msg.key.remoteJid,
        isGroup,
        groupContactId: groupContact?.id
      });
      return;
    }

    let unreadMessages = 0;

    if (msg.key.fromMe) {
      await cacheLayer.set(`contacts:${contact.id}:unreads`, "0");
    } else {
      const unreads = await cacheLayer.get(`contacts:${contact.id}:unreads`);
      unreadMessages = +unreads + 1;
      await cacheLayer.set(
        `contacts:${contact.id}:unreads`,
        `${unreadMessages}`
      );
    }

    const enableLGPD = settings?.enableLGPD === "enabled";

    const isFirstMsg = await Ticket.findOne({
      where: {
        contactId: groupContact ? groupContact.id : contact.id,
        companyId,
        whatsappId: whatsapp.id
      },
      order: [["id", "DESC"]]
    });

    // Usa lock por JID para evitar race conditions na criação de contatos
    let ticket = await withJidLock(`ticket-${contact.id}-${companyId}`, async () => {
      logger.debug(`[wbotMessageListener] Lock JID - criando/buscando ticket para contactId=${contact.id}`);
      
      try {
        const result = await FindOrCreateTicketService(
          contact,
          whatsapp,
          unreadMessages,
          companyId,
          queueId,
          userId,
          groupContact,
          "whatsapp",
          false,
          false,
          settings
        );
        logger.debug(`[wbotMessageListener] FindOrCreateTicketService retornou ticketId=${result.id}, status=${result.status}`);
        return result;
      } catch (err) {
        logger.error(`[wbotMessageListener] Erro em FindOrCreateTicketService: ${err}`);
        throw err;
      }
    });

    // Atribuição CTWA: lead que chegou por anúncio Click-to-WhatsApp
    // (contextInfo.externalAdReply). Só no ticket individual, mensagem do contato.
    if (!msg.key.fromMe && !groupContact) {
      await persistCtwaAttribution(
        ticket,
        extractBaileysCtwa(normalizeMessageContent(msg.message))
      );
    }

    // Se o ticket está em status "campaign" e o contato respondeu, mover para fluxo normal
    if (ticket.status === "campaign" && !msg.key.fromMe) {
      logger.info(`[wbotMessageListener] Contato respondeu em ticket de campanha #${ticket.id}, movendo para fluxo normal. Fila: ${ticket.queueId}`);

      // Regra de saída de campanha:
      // - Se a fila/conexão tem bot/IA configurado (ticket.isBot === true) => vai para BOT
      // - Caso contrário => vai para AGUARDANDO (pending)
      const oldStatus = ticket.status;
      let newStatus = "pending";
      if (ticket.isBot) {
        newStatus = "bot";
      }

      // BUG-31 fix: Não incrementar unreadMessages aqui — FindOrCreateTicketService já atualizou
      (ticket as any)._skipHookEmit = true; // Evitar evento duplicado
      await ticket.update({
        status: newStatus
      });

      // Recarregar ticket com include completo (inclui queue.chatbots e queue.prompt)
      ticket = await ShowTicketService(ticket.id, companyId);

      // Emitir evento de mudança de status para real-time
      ticketEventBus.publishStatusChanged(companyId, ticket.id, ticket.uuid, ticket, oldStatus, newStatus);
      
      logger.info(`[wbotMessageListener] Ticket #${ticket.id} movido para status "${newStatus}", fila: ${ticket.queueId}`);
    }

    // Contato respondeu: remove "tag de controle de campanha" — cobre também
    // campanhas com statusTicket=closed, cujo ticket não passa por "campaign"
    if (!msg.key.fromMe && ticket?.contactId) {
      await removeCampaignMarkerTags(ticket.contactId, companyId);
    }

    let bodyRollbackTag = "";
    let bodyNextTag = "";
    let rollbackTag;
    let nextTag;
    let ticketTag = undefined;
    // console.log(ticket.id)
    if (ticket?.company?.plan?.useKanban) {
      ticketTag = await TicketTag.findOne({
        where: {
          ticketId: ticket.id
        }
      });

      if (ticketTag) {
        const tag = await Tag.findByPk(ticketTag.tagId);
        if (tag.nextLaneId) {
          nextTag = await Tag.findByPk(tag.nextLaneId);
          bodyNextTag = nextTag.greetingMessageLane;
        }
        if (tag.rollbackLaneId) {
          rollbackTag = await Tag.findByPk(tag.rollbackLaneId);
          bodyRollbackTag = rollbackTag.greetingMessageLane;
        }
      }
    }

    if (
      (ticket.status === "closed" && !isGroup) ||
      (unreadMessages === 0 &&
        !isGroup &&
        whatsapp.complationMessage &&
        formatBody(whatsapp.complationMessage, ticket) === bodyMessage)
    ) {
      return;
    }

    if (
      rollbackTag &&
      formatBody(bodyNextTag, ticket) !== bodyMessage &&
      formatBody(bodyRollbackTag, ticket) !== bodyMessage
    ) {
      await TicketTag.destroy({
        where: { ticketId: ticket.id, tagId: ticketTag.tagId }
      });
      await TicketTag.create({ ticketId: ticket.id, tagId: rollbackTag.id });
    }

    if (isImported) {
      await ticket.update({
        queueId: whatsapp.queueIdImportMessages
      });
    }

    // console.log(msg.message?.editedMessage)
    // console.log(ticket)
    if (msgType === "editedMessage" || msgType === "protocolMessage") {
      const msgKeyIdEdited =
        msgType === "editedMessage"
          ? msg.message.editedMessage.message.protocolMessage.key.id
          : msg.message?.protocolMessage.key.id;
      let bodyEdited = getBodyMessage(msg);


      // console.log("bodyEdited", bodyEdited)
      const io = getIO();
      try {
        const messageToUpdate = await Message.findOne({
          where: {
            wid: msgKeyIdEdited,
            companyId,
            ticketId: ticket.id
          }
        });

        if (!messageToUpdate) return;

        await messageToUpdate.update({ isEdited: true, body: bodyEdited });

        await ticket.update({ lastMessage: bodyEdited });


        // Emitir update da mensagem editada via MessageEventBus (com broadcast)
        messageEventBus.publishMessageUpdated(companyId, ticket.id, ticket.uuid, messageToUpdate.id, messageToUpdate);

        // CQRS: Emitir evento de ticket via TicketEventBus (atualiza lastMessage na lista)
        ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
      } catch (err) {
        Sentry.captureException(err);
        logger.error(`Error handling message ack. Err: ${err}`);
      }
      return;
    }

    const ticketTraking = await FindOrCreateATicketTrakingService({
      ticketId: ticket.id,
      companyId,
      userId,
      whatsappId: whatsapp?.id,
      queueId: ticket.queueId
    });

    let useLGPD = false;

    try {
      if (!msg.key.fromMe) {
        //MENSAGEM DE FÉRIAS COLETIVAS


        if (!isNil(whatsapp.collectiveVacationMessage && !isGroup)) {
          const currentDate = moment();


          if (
            currentDate.isBetween(
              moment(whatsapp.collectiveVacationStart),
              moment(whatsapp.collectiveVacationEnd)
            )
          ) {

            if (hasMedia) {

              await verifyMediaMessage(
                msg,
                ticket,
                contact,
                ticketTraking,
                false,
                false,
                wbot
              );
            } else {
              await verifyMessage(msg, ticket, contact, ticketTraking, undefined, false, false, wbot);
            }

            wbot.sendMessage(contact.remoteJid, {
              text: whatsapp.collectiveVacationMessage
            });

            return;
          }
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    const isMsgForwarded =
      msg.message?.extendedTextMessage?.contextInfo?.isForwarded ||
      msg.message?.imageMessage?.contextInfo?.isForwarded ||
      msg.message?.audioMessage?.contextInfo?.isForwarded ||
      msg.message?.videoMessage?.contextInfo?.isForwarded ||
      msg.message?.documentMessage?.contextInfo?.isForwarded;

    let mediaSent: Message | undefined;

    if (!useLGPD) {
      if (hasMedia) {
        mediaSent = await verifyMediaMessage(
          msg,
          ticket,
          contact,
          ticketTraking,
          isMsgForwarded,
          false,
          wbot
        );
      } else {
        // console.log("antes do verifyMessage")
        await verifyMessage(
          msg,
          ticket,
          contact,
          ticketTraking,
          false,
          isMsgForwarded,
          false,
          wbot
        );
      }
    }

    try {
      if (!msg.key.fromMe) {
        if (ticketTraking !== null && verifyRating(ticketTraking)) {
          handleRating(parseFloat(bodyMessage), ticket, ticketTraking);
          return;
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    // Atualiza o ticket se a ultima mensagem foi enviada por mim, para que possa ser finalizado.
    // Só escreve no banco quando o valor realmente mudou (hot path)
    try {
      if (typeof msg.key.fromMe === "boolean" && ticket.fromMe !== msg.key.fromMe) {
        await ticket.update({
          fromMe: msg.key.fromMe
        });
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    let currentSchedule;

    if (settings.scheduleType === "company") {
      currentSchedule = await VerifyCurrentSchedule(companyId, 0, 0);
    } else if (settings.scheduleType === "connection") {
      currentSchedule = await VerifyCurrentSchedule(companyId, 0, whatsapp.id);
    }

    try {
      if (
        !msg.key.fromMe &&
        settings.scheduleType &&
        (!ticket.isGroup || whatsapp.groupAsTicket === "enabled") &&
        !["open", "group"].includes(ticket.status)
      ) {
        /**
         * Tratamento para envio de mensagem quando a empresa está fora do expediente
         */
        if (
          (settings.scheduleType === "company" ||
            settings.scheduleType === "connection") &&
          !isNil(currentSchedule) &&
          (!currentSchedule || currentSchedule.inActivity === false)
        ) {
          if (
            whatsapp.maxUseBotQueues &&
            whatsapp.maxUseBotQueues !== 0 &&
            ticket.amountUsedBotQueues >= whatsapp.maxUseBotQueues
          ) {
            // await UpdateTicketService({
            //   ticketData: { queueId: queues[0].id },
            //   ticketId: ticket.id
            // });

            return;
          }

          if (whatsapp.timeUseBotQueues !== "0") {
            if (
              ticket.isOutOfHour === false &&
              ticketTraking.chatbotAt !== null
            ) {
              await ticketTraking.update({
                chatbotAt: null
              });
              await ticket.update({
                amountUsedBotQueues: 0
              });
            }

            //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
            let dataLimite = new Date();
            let Agora = new Date();

            if (ticketTraking.chatbotAt !== null) {
              dataLimite.setMinutes(
                ticketTraking.chatbotAt.getMinutes() +
                Number(whatsapp.timeUseBotQueues)
              );
              if (
                ticketTraking.chatbotAt !== null &&
                Agora < dataLimite &&
                whatsapp.timeUseBotQueues !== "0" &&
                ticket.amountUsedBotQueues !== 0
              ) {
                return;
              }
            }

            await ticketTraking.update({
              chatbotAt: null
            });
          }

          //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
          await ticket.update({
            isOutOfHour: true,
            amountUsedBotQueues: ticket.amountUsedBotQueues + 1
          });

          return;
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }



    // Só consulta o flow quando o ticket está dentro de um fluxo
    // (flowStopped preenchido) — evita query desnecessária por mensagem
    let flow: FlowBuilderModel | null = null;
    if (ticket.flowStopped) {
      flow = await FlowBuilderModel.findOne({
        where: {
          id: ticket.flowStopped
        }
      });
    }

    let isMenu = false;
    let isOpenai = false;
    let isQuestion = false;
    let isWaitReply = false;

    if (flow) {
      isMenu =
        flow.flow["nodes"].find((node: any) => node.id === ticket.lastFlowId)
          ?.type === "menu";
      isOpenai =
        flow.flow["nodes"].find((node: any) => node.id === ticket.lastFlowId)
          ?.type === "openai";
      isQuestion =
        flow.flow["nodes"].find((node: any) => node.id === ticket.lastFlowId)
          ?.type === "question";
      isWaitReply =
        flow.flow["nodes"].find((node: any) => node.id === ticket.lastFlowId)
          ?.type === "waitReply";
    }

    // Nó "waitHuman" ativo: automação pausada até um atendente assumir.
    // Enquanto humanSpoke=false, a mensagem do cliente fica apenas
    // registrada (verifyMessage acima) e o bot não responde. Após o
    // atendente falar (CreateMessageService marca humanSpoke), a
    // próxima mensagem do cliente retoma o fluxo no nó seguinte.
    const waitHumanState = (ticket?.dataWebhook as any)?.waitHuman;
    if (waitHumanState && !msg.key.fromMe) {
      if (!waitHumanState.humanSpoke) {
        return;
      }

      const dwWh: any = { ...(ticket.dataWebhook || {}) };
      delete dwWh.waitHuman;
      await ticket.update({ dataWebhook: dwWh });

      if (waitHumanState.nextNodeId && flow) {
        const mountDataContact = {
          number: contact.number,
          name: contact.name,
          email: contact.email
        };

        await ActionsWebhookService(
          whatsapp.id,
          parseInt(ticket.flowStopped),
          ticket.companyId,
          flow.flow["nodes"],
          flow.flow["connections"],
          waitHumanState.nextNodeId,
          dwWh,
          "",
          "",
          "",
          ticket.id,
          mountDataContact,
          msg
        );
      }

      return;
    }

    if (!isNil(flow) && isQuestion && !msg.key.fromMe) {
      console.log(
        "|============= QUESTION =============|",
        JSON.stringify(flow, null, 4)
      );
      const body = getBodyMessage(msg);
      if (body) {
        const nodes: INodes[] = flow.flow["nodes"];
        const nodeSelected = flow.flow["nodes"].find(
          (node: any) => node.id === ticket.lastFlowId
        );

        const connections: IConnections[] = flow.flow["connections"];

        const { message, answerKey } = nodeSelected.data.typebotIntegration;
        const oldDataWebhook = ticket.dataWebhook;

        // Validação configurável da resposta do question (data.validation):
        // inválida → envia validationError e mantém o ticket aguardando no
        // mesmo nó (lastFlowId não avança).
        const validationQ =
          nodeSelected.data?.validation ||
          nodeSelected.data?.typebotIntegration?.validation;
        if (validationQ && !isFlowAnswerValid(validationQ, body)) {
          const errValidation =
            nodeSelected.data?.validationError ||
            nodeSelected.data?.typebotIntegration?.validationError ||
            "Resposta inválida, tente novamente.";
          try {
            await SendWhatsAppMessage({
              body: errValidation,
              ticket,
              quotedMsg: null
            });
          } catch (eVal) {
            logger.warn(
              `[FlowBuilder][question] Falha ao enviar validationError ticket=${ticket.id}: ${(eVal as any)?.message || eVal}`
            );
          }
          return;
        }

        const nodeIndex = nodes.findIndex(node => node.id === nodeSelected.id);

        const lastFlowId = nodes[nodeIndex + 1].id;
        await ticket.update({
          lastFlowId: lastFlowId,
          dataWebhook: {
            variables: {
              [answerKey]: body
            }
          }
        });

        await ticket.save();

        const mountDataContact = {
          number: contact.number,
          name: contact.name,
          email: contact.email
        };

        await ActionsWebhookService(
          whatsapp.id,
          parseInt(ticket.flowStopped),
          ticket.companyId,
          nodes,
          connections,
          lastFlowId,
          null,
          "",
          "",
          "",
          ticket.id,
          mountDataContact,
          msg
        );
      }

      return;
    }

    // Nó "waitReply": a resposta do usuário retoma o fluxo pela saída "a" e
    // limpa o resumeToken — isso invalida o job FlowResume do timeout
    // agendado para a saída "b" (idempotência pelo dataWebhook).
    if (!isNil(flow) && isWaitReply && !msg.key.fromMe) {
      const body = getBodyMessage(msg);
      const nodes: INodes[] = flow.flow["nodes"];
      const connections: IConnections[] = flow.flow["connections"];
      const nodeWaitReply = nodes.find(
        (node: any) => node.id === ticket.lastFlowId
      );

      if (nodeWaitReply) {
        const dataWr: any = nodeWaitReply.data || {};

        // Validação opcional — mesmo esquema do question
        const validationWr =
          dataWr.validation || dataWr?.typebotIntegration?.validation;
        if (validationWr && body && !isFlowAnswerValid(validationWr, body)) {
          const errValidation =
            dataWr.validationError ||
            dataWr?.typebotIntegration?.validationError ||
            "Resposta inválida, tente novamente.";
          try {
            await SendWhatsAppMessage({
              body: errValidation,
              ticket,
              quotedMsg: null
            });
          } catch (eVal) {
            logger.warn(
              `[FlowBuilder][waitReply] Falha ao enviar validationError ticket=${ticket.id}: ${(eVal as any)?.message || eVal}`
            );
          }
          return;
        }

        const edgeReply =
          connections.find(
            (c: any) =>
              c.source === nodeWaitReply.id && c.sourceHandle === "a"
          ) ||
          connections.find((c: any) => c.source === nodeWaitReply.id);
        const nodeIndex = nodes.findIndex(
          node => node.id === nodeWaitReply.id
        );
        const resumeTarget = edgeReply?.target || nodes[nodeIndex + 1]?.id;

        if (resumeTarget) {
          const dwResume: any = { ...(ticket.dataWebhook || {}) };
          dwResume.resumeToken = null;
          dwResume.resumeNodeId = null;
          dwResume.resumeTimeoutMessage = null;

          // Espelha o question: guarda a resposta em variável do fluxo
          const varKeyWr =
            dataWr.variable ||
            dataWr.answerKey ||
            dataWr?.typebotIntegration?.answerKey;
          if (varKeyWr && body) {
            dwResume.variables = {
              ...(dwResume.variables || {}),
              [varKeyWr]: body
            };
          }

          await ticket.update({
            lastFlowId: resumeTarget,
            dataWebhook: dwResume
          });

          const mountDataContact = {
            number: contact.number,
            name: contact.name,
            email: contact.email
          };

          await ActionsWebhookService(
            whatsapp.id,
            parseInt(ticket.flowStopped),
            ticket.companyId,
            nodes,
            connections,
            resumeTarget,
            dwResume,
            "",
            "",
            "",
            ticket.id,
            mountDataContact,
            msg
          );
        }
      }

      return;
    }


    if (isOpenai && !isNil(flow) && !ticket.queue) {
      const nodeSelected = flow.flow["nodes"].find(
        (node: any) => node.id === ticket.lastFlowId
      );

      if (!nodeSelected?.data?.typebotIntegration) {
        console.error("typebotIntegration not found in nodeSelected");
        return;
      }

      const {
        name,
        prompt,
        voice,
        voiceKey,
        voiceRegion,
        maxTokens,
        temperature,
        apiKey,
        queueId,
        maxMessages,
        model // <- Aqui está o campo ausente
      } = nodeSelected.data.typebotIntegration as IOpenAi;

      const openAiSettings = {
        name,
        prompt,
        voice,
        voiceKey,
        voiceRegion,
        maxTokens: Number(maxTokens) || 0,
        temperature: Number(temperature) || 0,
        apiKey,
        queueId: Number(queueId) || 0,
        maxMessages: Number(maxMessages) || 0,
        model
      };

      await handleOpenAi(
        openAiSettings,
        msg,
        wbot,
        ticket,
        contact,
        mediaSent,
        ticketTraking
      );

      return;
    }




    //integraçao na conexao
    if (
      !ticket.imported &&
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !ticket.queue &&
      !ticket.user &&
      ticket.isBot &&
      !isNil(whatsapp.integrationId) &&
      !ticket.useIntegration
    ) {
      const integrations = await ShowQueueIntegrationService(
        whatsapp.integrationId,
        companyId
      );

      await handleMessageIntegration(
        msg,
        wbot,
        companyId,
        integrations,
        ticket,
        isMenu,
        whatsapp,
        contact,
        isFirstMsg
      );
      return;
    }

    // integração flowbuilder
    if (
      !ticket.imported &&
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !ticket.queue &&
      !ticket.user &&
      !isNil(whatsapp.integrationId) &&
      !ticket.useIntegration
    ) {

      const integrations = await ShowQueueIntegrationService(
        whatsapp.integrationId,
        companyId
      );
      await handleMessageIntegration(
        msg,
        wbot,
        companyId,
        integrations,
        ticket,
        isMenu,
        whatsapp,
        contact,
        isFirstMsg
      );
    }

    if (
      !isNil(ticket.typebotSessionId) &&
      ticket.typebotStatus &&
      !msg.key.fromMe &&
      !isNil(ticket.typebotSessionTime) &&
      ticket.useIntegration
    ) {
      console.log("|================== CONTINUE TYPEBO ==============|");
      const flow = await FlowBuilderModel.findOne({
        where: {
          id: ticket.flowStopped
        }
      });
      const nodes: INodes[] = flow.flow["nodes"];
      const lastFlow = nodes.find(f => f.id === ticket.lastFlowId);
      const typebot = lastFlow.data.typebotIntegration;

      await typebotListener({
        wbot: wbot,
        msg,
        ticket,
        typebot: lastFlow.data.typebotIntegration
      });
      return;
    }

    if (
      !ticket.imported &&
      !msg.key.fromMe &&
      !ticket.isGroup &&
      !ticket.userId &&
      ticket.integrationId &&
      ticket.useIntegration
    ) {
      const integrations = await ShowQueueIntegrationService(
        ticket.integrationId,
        companyId
      );

      await handleMessageIntegration(
        msg,
        wbot,
        companyId,
        integrations,
        ticket,
        null,
        null,
        contact,
        null
      );

      if (msg.key.fromMe) {
        await ticket.update({
          typebotSessionTime: moment().toDate()
        });
      }
    }

    if (
      !ticket.imported &&
      !ticket.queue &&
      (!ticket.isGroup || whatsapp.groupAsTicket === "enabled") &&
      !msg.key.fromMe &&
      !ticket.userId &&
      whatsapp.queues.length >= 1 &&
      !ticket.useIntegration
    ) {
      // console.log("antes do verifyqueue")
      await verifyQueue(wbot, msg, ticket, contact, settings, ticketTraking);

      if (ticketTraking.chatbotAt === null) {
        await ticketTraking.update({
          chatbotAt: moment().toDate()
        });
      }
    }

    if (ticket.queueId > 0) {
      await ticketTraking.update({
        queueId: ticket.queueId
      });
    }

    // Verificação se aceita audio do contato
    if (
      getTypeMessage(msg) === "audioMessage" &&
      !msg.key.fromMe &&
      (!ticket.isGroup || whatsapp.groupAsTicket === "enabled") &&
      (!contact?.acceptAudioMessage ||
        settings?.acceptAudioMessageContact === "disabled")
    ) {
      const sentMessage = await wbot.sendMessage(
        `${contact.number}@c.us`,
        {
          text: `\u200e*Assistente Virtual*:\nInfelizmente não conseguimos escutar nem enviar áudios por este canal de atendimento, por favor, envie uma mensagem de *texto*.`
        },
        {
          quoted: {
            key: msg.key,
            message: {
              extendedTextMessage: msg.message.extendedTextMessage
            }
          }
        }
      );
      await verifyMessage(sentMessage, ticket, contact, ticketTraking, undefined, false, false, wbot);
    }

    try {
      if (
        !msg.key.fromMe &&
        settings?.scheduleType &&
        ticket.queueId !== null &&
        (!ticket.isGroup || whatsapp.groupAsTicket === "enabled") &&
        ticket.status !== "open"
      ) {
        /**
         * Tratamento para envio de mensagem quando a empresa/fila está fora do expediente
         */
        const queue = await Queue.findByPk(ticket.queueId);

        if (settings?.scheduleType === "queue") {
          currentSchedule = await VerifyCurrentSchedule(companyId, queue.id, 0);
        }

        if (
          settings?.scheduleType === "queue" &&
          !isNil(currentSchedule) &&
          ticket.amountUsedBotQueues < whatsapp.maxUseBotQueues &&
          (!currentSchedule || currentSchedule.inActivity === false) &&
          !ticket.imported
        ) {
          if (Number(whatsapp.timeUseBotQueues) > 0) {
            if (
              ticket.isOutOfHour === false &&
              ticketTraking.chatbotAt !== null
            ) {
              await ticketTraking.update({
                chatbotAt: null
              });
              await ticket.update({
                amountUsedBotQueues: 0
              });
            }

            //Regra para desabilitar o chatbot por x minutos/horas após o primeiro envio
            let dataLimite = new Date();
            let Agora = new Date();

            if (ticketTraking.chatbotAt !== null) {
              dataLimite.setMinutes(
                ticketTraking.chatbotAt.getMinutes() +
                Number(whatsapp.timeUseBotQueues)
              );

              if (
                ticketTraking.chatbotAt !== null &&
                Agora < dataLimite &&
                whatsapp.timeUseBotQueues !== "0" &&
                ticket.amountUsedBotQueues !== 0
              ) {
                return;
              }
            }

            await ticketTraking.update({
              chatbotAt: null
            });
          }

          const outOfHoursMessage = queue.outOfHoursMessage;

          if (outOfHoursMessage !== "") {
            // console.log("entrei2");
            const body = formatBody(`${outOfHoursMessage}`, ticket);

            const debouncedSentMessage = debounce(
              async () => {
                await wbot.sendMessage(
                  `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"
                  }`,
                  {
                    text: body
                  }
                );
              },
              1000,
              ticket.id
            );
            debouncedSentMessage();
          }
          //atualiza o contador de vezes que enviou o bot e que foi enviado fora de hora
          await ticket.update({
            isOutOfHour: true,
            amountUsedBotQueues: ticket.amountUsedBotQueues + 1
          });
          return;
        }
      }
    } catch (e) {
      Sentry.captureException(e);
      console.log(e);
    }

    // Fallback: se o ticket tem queueId mas não veio com a associação carregada,
    // recarrega para garantir queue.chatbots e queue.prompt e permitir disparo do bot/IA.
    if (ticket.queueId && !ticket.queue) {
      try {
        ticket = await ShowTicketService(ticket.id, companyId);
      } catch (e) {
        // silencioso: se falhar, mantém como está
      }
    }

    if (ticket.queue && ticket.queueId && !msg.key.fromMe) {
      // CRÍTICO: Respeitar desativação do bot por contato (toggle "Desabilitar chatbot")
      if ((contact as any)?.disableBot) {
        return;
      }

      // CRÍTICO: Bot/IA só pode responder quando o ticket estiver na aba BOT
      // (status=bot). Se saiu da aba BOT, para imediatamente.
      if (ticket.status !== "bot") {
        return;
      }

      // PROCESSAMENTO SIMPLIFICADO: Apenas AIAgent
      // Todos os agentes IA devem ter FunnelStages com systemPrompt configurado.
      // handleOpenAi resolve automaticamente o AIAgent a partir do ticket.queueId.
      if (ticket.isBot) {
        try {
          await handleOpenAi(
            undefined as any,
            msg,
            wbot,
            ticket,
            contact,
            mediaSent,
            ticketTraking
          );
        } catch (e) {
          Sentry.captureException(e);
          logger.error(`[wbotMessageListener] Erro ao processar IA por AIAgent. ticketId=${ticket.id}; queueId=${ticket.queueId}; err=${(e as any)?.message || e}`);
        }
      }

      //atualiza mensagem para indicar que houve atividade e aí contar o tempo novamente para enviar mensagem de inatividade
      await ticket.update({
        sendInactiveMessage: false
      });
    }

    await ticket.reload();
  } catch (err) {
    // SIGNAL RECOVERY: Detecção de erros Signal — acumula no tracker para auto-recovery
    if (wbot?.id && SignalErrorHandler.isSignalError(err)) {
      SignalErrorHandler.trackDecryptError(wbot.id, companyId);
      logger.warn(`[handleMessage] Erro Signal detectado para whatsappId=${wbot.id}`);
    }
    
    Sentry.captureException(err);
    console.log(err);
    logger.error(`Error handling whatsapp message: Err: ${err}`);
    throw err;
  }
};
const handleMsgAck = async (
  msg: WAMessage,
  chat: number | null | undefined,
  companyId: number
) => {
  const io = getIO();

  try {
    // Query enxuta: apenas os campos usados para atualizar o ack e rotear
    // o evento no frontend (os includes profundos eram desnecessários aqui)
    const messageToUpdate = await Message.findOne({
      where: {
        wid: msg.key.id,
        companyId
      },
      attributes: ["id", "wid", "ack", "ticketId", "companyId"]
    });
    if (!messageToUpdate || messageToUpdate.ack > chat) return;

    await messageToUpdate.update({ ack: chat });

    // Busca leve do uuid do ticket para o frontend rotear o evento pela sala
    const ticket = messageToUpdate.ticketId
      ? await Ticket.findByPk(messageToUpdate.ticketId, {
          attributes: ["id", "uuid", "companyId", "status", "userId", "queueId"]
        })
      : null;

    // O frontend faz merge parcial da mensagem (por wid/id), então basta
    // enviar os campos alterados + identificadores
    io.of(`/workspace-${companyId}`)
      .emit(`company-${companyId}-appMessage`, {
        action: "update",
        message: {
          id: messageToUpdate.id,
          wid: messageToUpdate.wid,
          ack: chat,
          ticketId: messageToUpdate.ticketId
        },
        ticket: ticket
          ? { id: ticket.id, uuid: ticket.uuid }
          : { id: messageToUpdate.ticketId }
      });
  } catch (err) {
    Sentry.captureException(err);
    logger.error(`Error handling message ack. Err: ${err}`);
  }
};

const verifyRecentCampaign = async (
  message: proto.IWebMessageInfo,
  companyId: number
) => {
  if (!isValidMsg(message)) {
    return;
  }
  if (!message.key.fromMe) {
    const number = message.key.remoteJid.replace(/\D/g, "");
    // Cache curto (10s) das campanhas ativas: evita query por mensagem recebida
    const campaigns = await withCache(
      `activeConfirmationCampaigns:${companyId}`,
      async () =>
        Campaign.findAll({
          where: { companyId, status: "EM_ANDAMENTO", confirmation: true },
          attributes: ["id"]
        }),
      10 * 1000
    );
    if (campaigns && campaigns.length > 0) {
      const ids = campaigns.map(c => c.id);
      const campaignShipping = await CampaignShipping.findOne({
        where: {
          campaignId: { [Op.in]: ids },
          number,
          confirmation: null,
          deliveredAt: { [Op.ne]: null }
        }
      });

      if (campaignShipping) {
        await campaignShipping.update({
          confirmedAt: moment(),
          confirmation: true
        });
        await campaignQueue.add(
          "DispatchCampaign",
          {
            campaignShippingId: campaignShipping.id,
            campaignId: campaignShipping.campaignId
          },
          {
            delay: parseToMilliseconds(randomValue(0, 10))
          }
        );
      }
    }
  }
};

const verifyCampaignMessageAndCloseTicket = async (
  message: proto.IWebMessageInfo,
  companyId: number,
  wbot: Session
) => {
  if (!isValidMsg(message)) {
    return;
  }

  const io = getIO();
  const body = await getBodyMessage(message);
  const isCampaign = /\u200c/.test(body);

  if (message.key.fromMe && isCampaign) {
    const campaignResolution = await resolveMessageContact(message, wbot, companyId);
    
    // Se contact é null, é mensagem do próprio bot - ignorar
    if (!campaignResolution?.contact) {
      logger.info("[handleMessageAck] Mensagem de campanha do próprio bot ignorada");
      return;
    }
    
    const contact = campaignResolution.contact;

    const messageRecord = await Message.findOne({
      where: {
        [Op.or]: [{ wid: message.key.id! }, { contactId: contact.id }],
        companyId
      }
    });

    if (
      !isNull(messageRecord) ||
      !isNil(messageRecord) ||
      messageRecord !== null
    ) {
      const ticket = await Ticket.findByPk(messageRecord.ticketId);
      if (ticket) {
        const oldStatus = ticket.status;
        await ticket.update({ status: "closed", amountUsedBotQueues: 0 });

        // CQRS: Emitir via TicketEventBus para broadcast
        ticketEventBus.publishTicketDeleted(companyId, ticket.id, ticket.uuid, oldStatus);
        ticketEventBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);
      }
    }
  }
};

const filterMessages = (msg: any): boolean => {
  msgDB.save(msg);

  if (msg.message?.protocolMessage?.editedMessage) return true;
  
  if (msg.message?.protocolMessage) {
    logger.debug(`[filterMessages] Rejeitando protocolMessage: wid=${msg.key?.id}, type=${msg.message?.protocolMessage?.type}`);
    return false;
  }

  // senderKeyDistributionMessage: mensagem de infraestrutura de criptografia para grupos
  // Não é conteúdo de usuário - é distribuição de chaves Signal para descriptografia
  // Ignorar silenciosamente para evitar logs de "type undefined"
  if (msg.message?.senderKeyDistributionMessage) {
    logger.debug(`[filterMessages] Rejeitando senderKeyDistributionMessage: wid=${msg.key?.id}, groupId=${msg.message?.senderKeyDistributionMessage?.groupId}`);
    return false;
  }

  if (
    [
      WAMessageStubType.REVOKE,
      WAMessageStubType.E2E_DEVICE_CHANGED,
      WAMessageStubType.E2E_IDENTITY_CHANGED,
      WAMessageStubType.CIPHERTEXT
    ].includes(msg.messageStubType)
  ) {
    logger.debug(`[filterMessages] Rejeitando messageStubType: wid=${msg.key?.id}, stubType=${msg.messageStubType}`);
    return false;
  }

  // Rejeitar mensagens sem conteúdo e sem stub tratado (notificações de sistema)
  if (!msg.message) {
    logger.info(`[filterMessages] Rejeitando mensagem sem conteúdo: wid=${msg.key?.id}, remoteJid=${msg.key?.remoteJid}, stubType=${msg.messageStubType}, stubParams=${JSON.stringify(msg.messageStubParameters)}`);
    return false;
  }

  logger.debug(`[filterMessages] APROVADO: wid=${msg.key?.id}, hasMessage=${!!msg.message}, fromMe=${msg.key?.fromMe}, remoteJid=${msg.key?.remoteJid}`);
  return true;
};

const wbotMessageListener = (wbot: Session, companyId: number): void => {
  const wbotUserJid = wbot?.user?.id;
  
  // Extrair número do WhatsApp do user JID (formato: 5511999991111@s.whatsapp.net)
  const phoneNumber = wbotUserJid?.split("@")[0] || "";
  
  logger.info(`[wbotMessageListener] Iniciado para whatsappId=${wbot.id}, companyId=${companyId}, userJid=${wbotUserJid}, phoneNumber=${phoneNumber}`);
  
  const onMessagesUpsert = async (messageUpsert: ImessageUpsert) => {
    logger.debug(`[messages.upsert] Evento recebido: ${messageUpsert.messages?.length || 0} mensagens, type=${messageUpsert.type}, whatsappId=${wbot.id}`);
    
    // Filtrar mensagens primeiro (necessário para verificação de líder)
    const messages = messageUpsert.messages
      .filter(filterMessages)
      .map(msg => msg);

    logger.debug(`[messages.upsert] Após filtro: ${messages?.length || 0} mensagens válidas`);

    if (!messages || messages.length === 0) return;

    // Processamento local no dono do socket: evita que uma fila Bull compartilhada
    // entregue o job a outra réplica sem o respectivo WASocket. O mutex mantém a
    // ordem por conversa, mas permite paralelismo entre conversas diferentes.
    messages.forEach((message: proto.IWebMessageInfo) => {
      const inboundKey = `inbound-${wbot.id}-${message.key.remoteJid || "unknown"}`;
      void (async () => {
      // dedup antes do journal: redelivery em massa pós-reconnect não deve
      // gerar write+unlink de arquivo por mensagem já persistida no banco
      if (message.key?.id) {
        const alreadyStored = await Message.count({
          where: { wid: message.key.id, companyId }
        });
        if (alreadyStored) {
          if (message.key.remoteJid?.endsWith("@g.us")) {
            await handleMsgAck(message as any, 2, companyId);
          }
          return;
        }
      }
      const journalFile = await persistBaileysInbound(companyId, wbot.id, message);
      await withJidLock(inboundKey, async () => {
      if (
        message?.messageStubParameters?.length &&
        message.messageStubParameters[0].includes("absent")
      ) {
        const msg = {
          companyId: companyId,
          whatsappId: wbot.id,
          message: message
        };
        logger.warn("MENSAGEM PERDIDA", JSON.stringify(msg));
      }
      const messageExists = await Message.count({
        where: { wid: message.key.id!, companyId }
      });

      // DEBUG: Log se mensagem já existe
      if (messageExists) {
        logger.debug(`[messages.upsert] Mensagem já existe no banco: wid=${message.key.id}, remoteJid=${message.key.remoteJid}`);
      }

      if (!messageExists) {
        let isCampaign = false;
        let body = await getBodyMessage(message);
        const fromMe = message?.key?.fromMe;
        
        logger.debug(`[messages.upsert] Processando mensagem: wid=${message.key.id}, fromMe=${fromMe}, remoteJid=${message.key.remoteJid}`);
        
        if (fromMe) {
          isCampaign = /\u200c/.test(body);
        } else {
          if (/\u200c/.test(body)) body = body.replace(/\u200c/, "");
          logger.debug(
            "Validação de mensagem de campanha enviada por terceiros: " + body
          );
        }
        
        // DEBUG: Log se for campanha
        if (isCampaign) {
          logger.info(`[messages.upsert] Mensagem IGNORADA (campanha): wid=${message.key.id}, remoteJid=${message.key.remoteJid}`);
        }

        if (!isCampaign) {
          const processingStartedAt = Date.now();
          await handleMessage(message, wbot, companyId);
          const processingMs = Date.now() - processingStartedAt;
          const latencyLog = `[messages.upsert] Processada em ${processingMs}ms: wid=${message.key.id}, remoteJid=${message.key.remoteJid}`;
          if (processingMs >= 2000) {
            logger.warn(latencyLog);
          } else {
            logger.debug(latencyLog);
          }
        }

        await verifyRecentCampaign(message, companyId);
        await verifyCampaignMessageAndCloseTicket(message, companyId, wbot);
      }

      if (message.key.remoteJid?.endsWith("@g.us")) {
        await handleMsgAck(message as any, 2, companyId);
      }
      });
      await removeBaileysInbound(journalFile);
      })().catch((error: any) => {
        Sentry.captureException(error);
        logger.error({
          error: error?.message || error,
          stack: error?.stack,
          companyId,
          whatsappId: wbot.id,
          wid: message.key.id,
          remoteJid: message.key.remoteJid
        }, "[messages.upsert] Falha ao processar mensagem recebida");
      });
    });

    // messages.forEach(async (message: proto.IWebMessageInfo) => {
    //   const messageExists = await Message.count({
    //     where: { id: message.key.id!, companyId }
    //   });

    //   if (!messageExists) {
    //     await handleMessage(message, wbot, companyId);
    //     await verifyRecentCampaign(message, companyId);
    //     await verifyCampaignMessageAndCloseTicket(message, companyId);
    //   }
    // });
  };
  wbot.ev.on("messages.upsert", onMessagesUpsert);
  void listBaileysInbound(companyId, wbot.id)
    .then(entries => {
      if (entries.length) logger.warn(`[messages.upsert] Reprocessando ${entries.length} mensagens pendentes para whatsappId=${wbot.id}`);
      for (const entry of entries) {
        void onMessagesUpsert({ messages: [entry.message], type: "notify" } as ImessageUpsert);
      }
    })
    .catch((error: any) => {
      Sentry.captureException(error);
      logger.error(`[messages.upsert] Falha ao recuperar mensagens pendentes: ${error?.message || error}`);
    });

  wbot.ev.on("messages.update", (messageUpdate: WAMessageUpdate[]) => {
    if (messageUpdate.length === 0) return;
    messageUpdate.forEach(async (message: WAMessageUpdate) => {
      // DESABILITADO: Envio automático de ACKs (read receipts)
      // O WhatsApp pode banir contas que enviam ACKs automaticamente em massa
      // Referência: Baileys v7.x removeu isso por esse motivo
      // (wbot as WASocket)!.readMessages([message.key]);

      const msgUp = { ...messageUpdate };

      // Processar edições, deleções e reações via UpdateMessageService
      try {
        const result = await UpdateMessageService({
          messageUpdate: message,
          companyId
        });
        
        if (result.updated) {
          logger.info(`[messages.update] Mensagem atualizada via UpdateMessageService: wid=${message.key.id}`);
          // Se foi processado pelo UpdateMessageService, não precisa processar ACK
          if (result.message?.isDeleted || result.message?.isEdited || result.message?.reactions) {
            return; // Já processado
          }
        }
      } catch (err: any) {
        logger.error(`[messages.update] Erro no UpdateMessageService: ${err.message}`);
      }

      if (
        msgUp["0"]?.update.messageStubType === 1 &&
        msgUp["0"]?.key.remoteJid !== "status@broadcast"
      ) {
        MarkDeleteWhatsAppMessage(
          msgUp["0"]?.key.remoteJid,
          null,
          msgUp["0"]?.key.id,
          companyId
        );
      }

      let ack;
      if (message.update.status === 3 && message?.key?.fromMe) {
        ack = 2;
      } else {
        ack = message.update.status;
      }

      const ackKey = `ack-${companyId}-${message.key.id || message.key.remoteJid || "unknown"}`;
      await withJidLock(ackKey, () => handleMsgAck(message as any, ack, companyId));
    });
  });

  // Phase 3: Habilitar message-receipt.update para atualização de read receipts
  wbot.ev.on('message-receipt.update', (events: any) => {
    events.forEach(async (msg: any) => {
      try {
        // receiptTimestamp = entregue, readTimestamp = lido
        const ack = msg?.receipt?.readTimestamp ? 4 : msg?.receipt?.receiptTimestamp ? 3 : 0;
        if (!ack) return;
        logger.debug(`[message-receipt.update] ACK=${ack} para msgId=${msg?.key?.id}`);
        const ackKey = `ack-${companyId}-${msg?.key?.id || msg?.key?.remoteJid || "unknown"}`;
        await withJidLock(ackKey, () => handleMsgAck(msg, ack, companyId));
      } catch (err) {
        logger.error(`[message-receipt.update] Erro: ${err}`);
      }
    });
  });

  // Indicador "digitando..." / "gravando áudio" para o frontend
  wbot.ev.on("presence.update", (presenceData: any) => {
    try {
      const io = getIO();
      const jid = presenceData?.id;
      if (!jid) return;

      // presenceData.presences é um mapa { jid: { lastKnownPresence, lastSeen } }
      const presences = presenceData?.presences;
      if (!presences) return;

      for (const [participantJid, info] of Object.entries(presences)) {
        const presence = (info as any)?.lastKnownPresence;
        if (!presence) continue;

        // Throttle: descarta repetições do mesmo presence para o mesmo
        // chat/participante em menos de 500ms
        const nowPresence = Date.now();
        const throttleKey = `${jid}:${participantJid}:${presence}`;
        const lastEmit = presenceLastEmit.get(throttleKey) || 0;
        if (nowPresence - lastEmit < PRESENCE_THROTTLE_MS) continue;
        presenceLastEmit.set(throttleKey, nowPresence);

        // Limpeza oportunista: quando o mapa cresce, remove entradas antigas
        if (presenceLastEmit.size > PRESENCE_MAP_MAX_SIZE) {
          for (const [key, ts] of presenceLastEmit) {
            if (nowPresence - ts > PRESENCE_ENTRY_MAX_AGE_MS) {
              presenceLastEmit.delete(key);
            }
          }
        }

        // Emitir para o frontend: composing, recording, paused, available, unavailable
        io.of(`/workspace-${companyId}`).emit(`company-${companyId}-presence`, {
          chatJid: jid,
          participantJid,
          presence, // "composing" | "recording" | "paused" | "available" | "unavailable"
        });
      }
    } catch (err: any) {
      // Não falhar por erro no presence
      logger.debug(`[wbot] presence.update erro: ${err?.message}`);
    }
  });

  wbot.ev.on("contacts.update", (contacts: any) => {
    contacts.forEach(async (contact: any) => {
      // Log limitado para evitar OOM - NÃO logar objeto completo
      logger.debug(`[contacts.update] contato: ${contact.id} | notify: ${contact.notify || 'N/A'}`);
      if (!contact?.id) return;

      // Tratamento especial para LIDs: atualizar contatos existentes e capturar mapeamentos PN
      if (contact.id.includes("@lid")) {
        const contactName = contact.notify || contact.verifiedName || "";

        try {
          // Se Baileys enviou phoneNumber junto com o LID, salvar mapeamento
          const pnFromEvent = contact.phoneNumber || contact.pn || contact.number;
          
          // LOG DETALHADO: Verificar se phoneNumber está disponível
          logger.info(`[contacts.update] LID ${contact.id} - Verificando phoneNumber:`, {
            phoneNumber: contact.phoneNumber,
            pn: contact.pn,
            number: contact.number,
            notify: contact.notify,
            verifiedName: contact.verifiedName,
            allKeys: Object.keys(contact)
          });
          
          // VERIFICAR STORE DO BAILEYS para esse LID
          const store = (wbot as any).store;
          if (store?.contacts?.[contact.id]) {
            const storeContact = store.contacts[contact.id];
            logger.info(`[contacts.update] LID ${contact.id} - Dados no STORE:`, {
              id: storeContact.id,
              name: storeContact.name,
              notify: storeContact.notify,
              verifiedName: storeContact.verifiedName,
              phoneNumber: storeContact.phoneNumber,
              allKeys: Object.keys(storeContact)
            });
          } else {
            logger.info(`[contacts.update] LID ${contact.id} - NÃO encontrado no store`);
          }
          
          // VERIFICAR signalRepository.lidMapping
          try {
            const signalRepo = (wbot as any).signalRepository;
            if (signalRepo?.lidMapping?.get) {
              const lidMapping = signalRepo.lidMapping.get(contact.id);
              if (lidMapping) {
                logger.info(`[contacts.update] LID ${contact.id} - Encontrado no signalRepository.lidMapping:`, lidMapping);
              } else {
                logger.info(`[contacts.update] LID ${contact.id} - NÃO encontrado no signalRepository.lidMapping`);
              }
            }
          } catch (signalErr) {
            logger.debug(`[contacts.update] Erro ao acessar signalRepository: ${signalErr}`);
          }
          
          if (pnFromEvent) {
            const pnDigits = String(pnFromEvent).replace(/\D/g, "");
            if (isRealPhoneNumber(pnDigits)) {
              try {
                const LidMapping = (await import("../../models/LidMapping")).default;
                await LidMapping.upsert({
                  lid: contact.id,
                  phoneNumber: pnDigits,
                  companyId,
                  whatsappId: wbot.id,
                  source: "contacts-update",
                  verified: true
                });
                logger.info(`[contacts.update] LID ${contact.id} → PN ${pnDigits} salvo via contacts.update`);

                // NOVO: Associar automaticamente LID a contato existente por número
                const existingContact = await Contact.findOne({
                  where: {
                    companyId,
                    isGroup: false,
                    [Op.or]: [
                      { number: pnDigits },
                      { canonicalNumber: pnDigits }
                    ]
                  }
                });
                
                if (existingContact && !existingContact.lidJid) {
                  await existingContact.update({ lidJid: contact.id });
                  logger.info(`[contacts.update] LID ${contact.id} associado ao contato ${existingContact.name} (${pnDigits})`);
                  
                  // Atualizar senderName das mensagens
                  await Message.update(
                    { senderName: existingContact.name },
                    { where: { participant: contact.id, senderName: null } }
                  );
                }

                // Atualizar contato LID existente com o número real
                const lidContact = await Contact.findOne({
                  where: {
                    companyId,
                    [Op.or]: [
                      { remoteJid: contact.id },
                      { lidJid: contact.id }
                    ]
                  }
                });
                if (lidContact) {
                  const currentDigits = (lidContact.number || "").replace(/\D/g, "");
                  const hasValidNumber = currentDigits.length >= 10 && currentDigits.length <= 15;
                  if (!hasValidNumber) {
                    await lidContact.update({
                      number: pnDigits,
                      remoteJid: `${pnDigits}@s.whatsapp.net`,
                      lidJid: contact.id,
                      canonicalNumber: pnDigits
                    });
                    logger.info(`[contacts.update] Contato ${lidContact.id} atualizado de LID para PN real: ${pnDigits}`);
                  }
                }
              } catch (mapErr: any) {
                logger.warn({ err: mapErr?.message }, `[contacts.update] Erro ao salvar mapeamento LID→PN`);
              }
            }
          }

          // Atualizar nome de contatos LID existentes
          let existingLidContact = await Contact.findOne({
            where: {
              companyId,
              [Op.or]: [
                { remoteJid: contact.id },
                { lidJid: contact.id }
              ]
            }
          });

          // Se não encontrou por remoteJid/lidJid, tentar via LidMapping
          // Cenário: contato real existe mas ainda não tem lidJid preenchido
          if (!existingLidContact) {
            try {
              const LidMappingModel = (await import("../../models/LidMapping")).default;
              const mapping = await LidMappingModel.findOne({
                where: { lid: contact.id, companyId }
              });
              if (mapping?.phoneNumber) {
                existingLidContact = await Contact.findOne({
                  where: {
                    companyId,
                    isGroup: false,
                    [Op.or]: [
                      { canonicalNumber: mapping.phoneNumber },
                      { number: mapping.phoneNumber }
                    ]
                  }
                });
                if (existingLidContact) {
                  // Preencher lidJid para futuras buscas diretas
                  if (!existingLidContact.lidJid) {
                    await existingLidContact.update({ lidJid: contact.id });
                    logger.info(`[contacts.update] lidJid preenchido via LidMapping: contato ${existingLidContact.id} → LID ${contact.id}`);
                  }
                }
              }
            } catch (e) {
              // Ignorar — fallback não essencial
            }
          }

          if (existingLidContact) {
            if (contactName) {
              const currentName = (existingLidContact.name || "").trim();
              const isPendingName = currentName === "" || currentName.startsWith("Contato ") || currentName === existingLidContact.number;
              if (isPendingName) {
                await existingLidContact.update({ name: contactName });
                logger.info(`[contacts.update] LID ${contact.id} → nome atualizado para "${contactName}" (contactId=${existingLidContact.id})`);
              }
            }
          }

          // NOVO: Atualizar senderName das mensagens existentes para esse LID
          if (contactName) {
            try {
              const Message = (await import("../../models/Message")).default;
              const result = await Message.update(
                { senderName: contactName },
                {
                  where: {
                    participant: contact.id,
                    senderName: null
                  }
                }
              );
              if (result[0] > 0) {
                logger.info(`[contacts.update] LID ${contact.id} → senderName atualizado em ${result[0]} mensagens`);
              }
            } catch (msgErr: any) {
              logger.debug(`[contacts.update] Erro ao atualizar senderName das mensagens: ${msgErr?.message}`);
            }
          }
        } catch (err: any) {
          logger.warn({ err: err?.message }, `[contacts.update] Erro ao processar contato LID ${contact.id}`);
        }

        // Não processar LIDs como contatos normais (número extraído seria inválido)
        return;
      }

      // Processar contatos normais (não-LID) - independente de ter avatar ou não
      // Removido o fetch bloqueante de fallback
      // O AvatarQueue vai resolver se precisar  (b) o contato não tem avatar local no banco
      let newUrl: string | null = null;
      try {
        if (contact.imgUrl) {
          // Caminho feliz: Baileys já forneceu a URL no evento — usar diretamente
          newUrl = contact.imgUrl;
          logger.debug(`[contacts.upsert] Usando imgUrl do evento para ${contact.id}: ${newUrl.substring(0, 60)}...`);
        }
      } catch {
        // silencioso
      }
      const numero = contact.id.replace(/\D/g, "");

      // PRIORIDADE 1: Nome da agenda do WhatsApp (notify)
      let finalName = contact.notify;

      // Se notify estiver vazio (comum em contatos LID), busca outras fontes
      if (!finalName || finalName.trim() === "") {
        logger.debug(`[contacts.update] notify vazio para ${contact.id}, buscando outras fontes`);

        // PRIORIDADE 2: Nome já cadastrado no CRM (se não for apenas o número)
        const existingContact = await Contact.findOne({ where: { remoteJid: contact.id, companyId } });
        if (existingContact?.name && existingContact.name.replace(/\D/g, "") !== numero) {
          finalName = existingContact.name;
          logger.debug(`[contacts.update] Usando nome do CRM: ${finalName}`);
        } else {
          // PRIORIDADE 3: Nome do perfil do usuário (businessProfile)
          try {
            logger.debug(`[contacts.update] Tentando buscar perfil do usuário: ${contact.id}`);
            const businessProfile = await wbot.getBusinessProfile(contact.id).catch(() => null);

            if (businessProfile?.email) {
              finalName = businessProfile.email;
              logger.debug(`[contacts.update] Email do perfil encontrado: ${finalName}`);
            } else if (businessProfile?.description) {
              // LIMITAR description para evitar mensagens de marketing completas
              const desc = businessProfile.description.trim();
              if (desc.length <= 100 && !desc.includes('\n')) {
                finalName = desc;
                logger.debug(`[contacts.update] Description do perfil encontrada (curta): ${finalName}`);
              } else {
                // Description muito longa = mensagem de marketing, ignorar
                finalName = numero;
                logger.debug(`[contacts.update] Description muito longa (${desc.length} chars), usando número: ${numero}`);
              }
            } else {
              finalName = numero;
              logger.debug(`[contacts.update] Nenhum nome encontrado, usando número: ${numero}`);
            }
          } catch (err) {
            finalName = numero;
            logger.debug(`[contacts.update] Erro ao buscar perfil, usando número`);
          }

        }
      } else {
        logger.debug(`[contacts.update] Usando notify da agenda: ${finalName}`);
      }

      // VALIDAÇÃO ROBUSTA: Determinar se é grupo ou indivíduo
      // Grupos terminam com @g.us
      // Indivíduos terminam com @s.whatsapp.net ou @lid
      const contactId = contact.id || "";
      const isGroupId = contactId.endsWith("@g.us");
      const isIndividualId = contactId.endsWith("@s.whatsapp.net") || contactId.endsWith("@lid");
      
      // Se não é grupo nem indivíduo claro, verificar padrão
      // Números individuais longos com hífen são IDs de grupo (ex: 5519996068787-1521901710@g.us)
      const isGroupByPattern = contactId.includes("-") && contactId.endsWith("@g.us");
      
      const isGroup = isGroupId || isGroupByPattern;
      
      // Removido o bloqueio para profilePicUrl de grupos (feito em background depois se necessário)
      // Se não é grupo nem indivíduo claro, verificar padrão
      // Grupos são tratados em groups.update
      if (isGroup) {
        console.log(`[contacts.update] Ignorando grupo ${contactId} - tratado em groups.update`);
        return;
      }

      const contactData = {
        name: finalName,
        number: numero,
        isGroup: false, // Indivíduo
        companyId: companyId,
        remoteJid: contact.id,
        profilePicUrl: newUrl,
        whatsappId: wbot.id,
        wbot: wbot
      };

      await CreateOrUpdateContactService(contactData);
    });
  });
  wbot.ev.on("groups.update", (groupUpdate: GroupMetadata[]) => {
    if (!groupUpdate[0]?.id) return;
    if (groupUpdate.length === 0) return;
    groupUpdate.forEach(async (group: GroupMetadata) => {
      // IMPORTANTE: Manter o @g.us no número para identificar como grupo real
      // Formato: 120363267090360023@g.us (não remover o sufixo)
      const number = group.id; // Manter ID completo com @g.us
      const nameGroup = group.subject && group.subject.trim() !== "" ? group.subject : "Grupo desconhecido";

      let profilePicUrl: string = "";
      try {
        // PROTEÇÃO: Timeout para prevenir travamento do websocket
        profilePicUrl = await Promise.race([
          wbot.profilePictureUrl(group.id, "preview"),
          new Promise<string>((_, reject) => 
            setTimeout(() => reject(new Error('Timeout')), 10000)
          )
        ]);
      } catch (e) {
        // Não salvar placeholder — deixa vazio para RefreshContactAvatarService buscar depois
        Sentry.captureException(e);
      }
      const contactData = {
        name: nameGroup,
        number: number,
        isGroup: true,
        companyId: companyId,
        remoteJid: group.id,
        profilePicUrl: profilePicUrl || undefined, // Nunca salvar placeholder
        whatsappId: wbot.id,
        wbot: wbot
      };

      const contact = await CreateOrUpdateContactService(contactData);
    });
  });
};

export default wbotMessageListener;
export {
  handleMessage,
  isValidMsg,
  getTypeMessage,
  handleMsgAck
};
