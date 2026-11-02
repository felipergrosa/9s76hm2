import Ticket from "../../models/Ticket";
import Message from "../../models/Message";
import Whatsapp from "../../models/Whatsapp";
import Contact from "../../models/Contact";
import { dataMessages, getWbotOrRecover, getWbotIsReconnecting, pushDataMessages } from "../../libs/wbot";
import { getIO } from "../../libs/socket";
import logger from "../../utils/logger";
import { getBodyMessage } from "../WbotServices/wbotMessageListener";
import { proto, jidNormalizedUser, WASocket } from "@whiskeysockets/baileys";
import { Op } from "sequelize";
import CreateMessageService from "./CreateMessageService";
import {
  registerHistoryHandler,
  unregisterHistoryHandler,
  registerFetchRequest,
  startFetchRequest,
  cancelFetchRequest
} from "../../libs/messageHistoryHandler";
import { acquireFetchLock } from "../../libs/fetchHistoryMutex";
import { discoverChatJid } from "../../helpers/DiscoverChatJid";
import { getCachedJid, setCachedJid } from "../../cache/ChatJidCache";
import { downloadMediaFromMessage, hasMedia } from "../../helpers/DownloadMediaMessage";
import { getBaileysTimestamp } from "../../helpers/BaileysTimestampHelper";

// Cap de mensagens proto mantidas em memória por conexão (anti-leak)
const DATA_MESSAGES_CAP = 1500;

const extractFetchedMessages = (payload: any): any[] => {
    if (!payload) {
        logger.debug(`[extractFetchedMessages] payload é null/undefined`);
        return [];
    }
    
    if (Array.isArray(payload)) {
        const valid = payload.filter(m => m && m.key && m.message);
        logger.debug(`[extractFetchedMessages] Array direto: ${payload.length} total, ${valid.length} válidas`);
        return valid;
    }
    
    if (Array.isArray(payload?.messages)) {
        const valid = payload.messages.filter((m: any) => m && m.key && m.message);
        logger.debug(`[extractFetchedMessages] payload.messages: ${payload.messages.length} total, ${valid.length} válidas`);
        return valid;
    }
    
    // Baileys pode retornar objeto com chaves numéricas: { 0: msg, 1: msg, ... }
    if (typeof payload === "object" && !Array.isArray(payload)) {
        const keys = Object.keys(payload);
        const numericKeys = keys.filter(k => !isNaN(Number(k)));
        
        if (numericKeys.length > 0) {
            logger.debug(`[extractFetchedMessages] Objeto com chaves numéricas: ${numericKeys.length} keys`);
            
            const extracted = numericKeys.map(k => payload[k]);
            const valid = extracted.filter(m => {
                if (!m) return false;
                if (!m.key || !m.key.id) return false;
                if (!m.message) return false;
                // Filtrar placeholders (mensagens sem conteúdo real)
                const msgTypes = Object.keys(m.message);
                const hasContent = msgTypes.some(t => 
                    t !== "messageContextInfo" && 
                    t !== "senderKeyDistributionMessage" &&
                    t !== "protocolMessage"
                );
                return hasContent;
            });
            
            logger.info(`[extractFetchedMessages] Objeto: ${extracted.length} extraídas, ${valid.length} válidas`);
            
            // Log amostra das inválidas para debug
            const invalid = extracted.filter(m => !valid.includes(m));
            if (invalid.length > 0 && invalid.length <= 3) {
                invalid.forEach((m, i) => {
                    const msgTypes = m?.message ? Object.keys(m.message) : [];
                    logger.debug(`[extractFetchedMessages] Inválida[${i}]: key.id=${m?.key?.id} hasKey=${!!m?.key} hasMessage=${!!m?.message} msgTypes=[${msgTypes.join(',')}]`);
                });
            }
            
            return valid;
        }
    }
    
    if (Array.isArray(payload?.syncData?.messages)) {
        const valid = payload.syncData.messages.filter((m: any) => m && m.key && m.message);
        logger.debug(`[extractFetchedMessages] payload.syncData.messages: ${valid.length} válidas`);
        return valid;
    }
    
    if (Array.isArray(payload?.historyMessages)) {
        const valid = payload.historyMessages.filter((m: any) => m && m.key && m.message);
        logger.debug(`[extractFetchedMessages] payload.historyMessages: ${valid.length} válidas`);
        return valid;
    }
    
    logger.warn(`[extractFetchedMessages] Nenhum formato reconhecido. Keys do payload: ${Object.keys(payload).join(',')}`);
    return [];
};

const getSessionJidVariants = (wbot: any): string[] => {
    const variants = new Set<string>();
    const sessionJid = wbot?.user?.id;

    if (!sessionJid || typeof sessionJid !== "string") {
        return [];
    }

    variants.add(sessionJid);

    try {
        variants.add(jidNormalizedUser(sessionJid));
    } catch { }

    const [userPart] = sessionJid.split("@");
    const phonePart = userPart?.split(":")[0];

    if (phonePart) {
        variants.add(`${phonePart}@s.whatsapp.net`);
        try {
            variants.add(jidNormalizedUser(`${phonePart}@s.whatsapp.net`));
        } catch { }
    }

    return Array.from(variants).filter(Boolean);
};

const isSelfChatTicket = (ticket: any, wbot: any): boolean => {
    const contactNumber = String(ticket?.contact?.number || "").replace(/\D/g, "");
    const sessionJids = getSessionJidVariants(wbot);

    return sessionJids.some(jid => {
        const [userPart] = jid.split("@");
        const sessionNumber = String(userPart || "").split(":")[0]?.replace(/\D/g, "");
        return Boolean(sessionNumber) && sessionNumber === contactNumber;
    });
};

const chooseMainHistoryJid = (possibleJids: Set<string>, ticket: any, wbot: any): string => {
    const allJids = Array.from(possibleJids).filter(Boolean);
    const sessionJids = getSessionJidVariants(wbot);

    if (isSelfChatTicket(ticket, wbot)) {
        const preferredSessionJid = sessionJids.find(jid => allJids.includes(jid));
        if (preferredSessionJid) {
            return preferredSessionJid;
        }
        if (sessionJids[0]) {
            return sessionJids[0];
        }
    }

    if (ticket?.contact?.remoteJid && allJids.includes(ticket.contact.remoteJid)) {
        return ticket.contact.remoteJid;
    }

    const contactNumber = String(ticket?.contact?.number || "").replace(/\D/g, "");
    if (contactNumber) {
        const preferredContactJid = allJids.find(jid => String(jid).includes(`${contactNumber}@`));
        if (preferredContactJid) {
            return preferredContactJid;
        }
    }

    return allJids[0];
};

/**
 * Verifica se o socket Baileys está realmente conectado e funcional
 * Usado antes de operações críticas como fetchMessageHistory
 */
const isSocketAlive = (wbot: WASocket, whatsappId?: number): boolean => {
  try {
    // @ts-ignore - ws é uma propriedade interna do Baileys, readyState é number
    const ws = wbot?.ws as { readyState?: number } | undefined;

    // Verificar se tem usuário autenticado
    if (!wbot.user?.id) {
      logger.debug(`[ImportHistory] Socket sem usuário autenticado`);
      return false;
    }

    if (typeof whatsappId === "number" && getWbotIsReconnecting(whatsappId)) {
      logger.debug(`[ImportHistory] Sessão em reconexão para whatsappId=${whatsappId}`);
      return false;
    }

    if (!ws || typeof ws.readyState !== "number") {
      logger.debug(`[ImportHistory] Socket sem ws.readyState; aceitando sessão autenticada para whatsappId=${whatsappId}`);
      return true;
    }

    // readyState: 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
    if (ws.readyState === 1) {
      return true;
    }

    // Blindagem: se a sessão está autenticada e não está reconectando,
    // tolerar CONNECTING momentâneo para evitar falso negativo durante eventos ativos.
    if (ws.readyState === 0) {
      logger.debug(`[ImportHistory] Socket CONNECTING mas autenticado; aceitando para whatsappId=${whatsappId}`);
      return true;
    }

    logger.debug(`[ImportHistory] WebSocket não está utilizável (readyState=${ws.readyState}) para whatsappId=${whatsappId}`);
    return false;
    
  } catch (error) {
    logger.error(`[ImportHistory] Erro ao verificar socket: ${error.message}`);
    return false;
  }
};

// ============================================================
//  Funções Auxiliares
// ============================================================

/**
 * Extrai o tipo da mensagem
 */
const getMessageType = (msg: proto.IWebMessageInfo): string => {
    const types = Object.keys(msg.message || {});
    const filtered = types.filter(t =>
        t !== "messageContextInfo" &&
        t !== "senderKeyDistributionMessage"
    );
    return filtered[0] || "";
};

/**
 * Verifica se a mensagem é válida para importação
 */
const isImportableMessage = (msg: proto.IWebMessageInfo): boolean => {
    if (!msg?.message) return false;
    if (msg.key?.remoteJid === "status@broadcast") return false;
    const msgType = getMessageType(msg);
    if (!msgType) return false;
    const validTypes = [
        "conversation", "extendedTextMessage",
        "imageMessage", "videoMessage", "audioMessage", "voiceMessage",
        "documentMessage", "stickerMessage", "ptvMessage",
        "contactMessage", "contactsArrayMessage", "locationMessage",
        "liveLocationMessage",
        "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension",
        "documentWithCaptionMessage",
        "ephemeralMessage",
        "reactionMessage",
        "pollCreationMessage", "pollCreationMessageV2", "pollCreationMessageV3", "pollUpdateMessage",
        "buttonsMessage", "buttonsResponseMessage",
        "listMessage", "listResponseMessage",
        "templateMessage", "templateButtonReplyMessage",
        "editedMessage",
        "orderMessage", "paymentInviteMessage",
        "productMessage",
        "imageWithCaptionMessage",
        "newsletterAdminInviteMessage",
    ];
    return validTypes.includes(msgType);
};

/**
 * Remove duplicatas pelo key.id e ordena por timestamp ASC
 */
function deduplicateAndSort(array: any[]): any[] {
    const seen = new Map<string, any>();
    for (const msg of array) {
        const id = msg?.key?.id;
        if (id && !seen.has(id)) {
            seen.set(id, msg);
        }
    }
    return Array.from(seen.values()).sort((a, b) =>
        getBaileysTimestamp(a.messageTimestamp) - getBaileysTimestamp(b.messageTimestamp)
    );
}

/**
 * Mapeia o tipo proto do Baileys para o mediaType interno usado pelo frontend.
 * Mensagens de mídia SEM download ainda precisam do tipo correto para a UI
 * renderizar o placeholder certo (e não uma "imagem" quebrada).
 */
const mapProtoTypeToMediaType = (protoType: string, msg?: proto.IWebMessageInfo): string => {
    switch (protoType) {
        case "imageMessage": return "image";
        case "videoMessage":
        case "ptvMessage": return "video";
        case "audioMessage": {
            const audio = (msg?.message as any)?.audioMessage;
            return audio?.ptt ? "ptt" : "audio";
        }
        case "documentMessage":
        case "documentWithCaptionMessage": return "application";
        case "stickerMessage": return "sticker";
        case "locationMessage":
        case "liveLocationMessage": return "locationMessage";
        case "contactMessage":
        case "contactsArrayMessage": return "contactMessage";
        default: return protoType || "chat";
    }
};

// ============================================================
//  Interfaces
// ============================================================

interface ImportContactHistoryParams {
    ticketId: string | number;
    companyId: number;
    periodMonths: number; // 0 = completo, 1, 3, 6
    downloadMedia?: boolean; // true = faz download de mídias durante importação
}

interface ImportResult {
    synced: number;
    skipped: boolean;
    reason?: string;
}

// ============================================================
//  Serviço Principal (Reescrito — Estratégia dataMessages)
// ============================================================

/**
 * Importa histórico de mensagens de um contato do WhatsApp.
 *
 * Estratégia segura (sem fechar websocket):
 * 1. Busca mensagens do cache `dataMessages[whatsappId]` filtradas pelo JID do contato
 * 2. Deduplicação em batch contra o banco
 * 3. Salva mensagens novas com download de mídia opcional
 *
 * Emite progresso via Socket.IO no canal importHistory-{ticketId}.
 */
const ImportContactHistoryService = async ({
    ticketId,
    companyId,
    periodMonths,
    downloadMedia = false
}: ImportContactHistoryParams): Promise<ImportResult> => {
    const io = getIO();
    const eventName = `importHistory-${ticketId}`;
    const namespace = `/workspace-${companyId}`;

    logger.info(`[ImportHistory] Iniciando importação - ticketId: ${ticketId}, companyId: ${companyId}, periodMonths: ${periodMonths}`);

    const emitProgress = (current: number, total: number, state: string, date?: string) => {
        io.of(namespace).emit(eventName, {
            action: "update",
            status: { this: current, all: total, state, date }
        });
    };

    // Emite estado ERROR para que a UI (modal/barra) não fique presa em FETCHING
    // quando o import é pulado por validação — a barra do ticket é limpa pelo
    // refresh enviado alguns segundos depois.
    const emitSkipped = (reason: string) => {
        emitProgress(0, 1, "ERROR", reason);
        setTimeout(() => {
            io.of(namespace).emit(eventName, { action: "refresh" });
        }, 6000);
    };

    try {
        // 1. Buscar ticket com informações necessárias (validação de tenant)
        const ticket = await Ticket.findOne({
            where: { id: ticketId, companyId },
            include: [
                { model: Contact, as: "contact" },
                { model: Whatsapp, as: "whatsapp" }
            ]
        });

        if (!ticket) {
            logger.error(`[ImportHistory] Ticket não encontrado: ${ticketId}`);
            emitSkipped("Ticket não encontrado");
            return { synced: 0, skipped: true, reason: "Ticket não encontrado" };
        }

        if (!ticket.whatsapp) {
            logger.error(`[ImportHistory] Conexão WhatsApp não encontrada para ticket: ${ticketId}`);
            emitSkipped("Conexão WhatsApp não encontrada");
            return { synced: 0, skipped: true, reason: "Conexão WhatsApp não encontrada" };
        }

        if ((ticket.whatsapp as any)?.channelType === "official") {
            logger.info(`[ImportHistory] Pulando ticket ${ticketId}: conexão API Oficial não possui histórico via Baileys/Wbot.`);
            emitSkipped("Histórico não suportado para API Oficial");
            return { synced: 0, skipped: true, reason: "Histórico não suportado para API Oficial" };
        }

        if (ticket.channel !== "whatsapp") {
            emitSkipped("Canal não suportado para importação");
            return { synced: 0, skipped: true, reason: "Canal não suportado para importação" };
        }

        const whatsappId = ticket.whatsappId;

        // Multi-instância: se o lock da sessão pertence a outro processo,
        // adiar para o reaper/fila rotearem o job ao dono real.
        if (typeof whatsappId === "number") {
            const { getWbotLockOwner, getCurrentInstanceId } = require("../../libs/wbotMutex");
            const ownerId = await getWbotLockOwner(whatsappId).catch(() => null);
            if (ownerId && ownerId !== getCurrentInstanceId()) {
                logger.info(`[ImportHistory] Sessão de whatsappId=${whatsappId} pertence a outra instância (${ownerId}). Adiando ticket ${ticketId}.`);
                return { synced: 0, skipped: true, reason: "SESSION_NOT_OWNED" };
            }
        }

        if (typeof whatsappId === "number" && getWbotIsReconnecting(whatsappId)) {
            logger.warn(`[ImportHistory] Sessão em reconexão para whatsappId=${whatsappId}. Adiando importação do ticket ${ticketId}.`);
            emitSkipped("Sessão em reconexão — tente novamente em instantes");
            return { synced: 0, skipped: true, reason: "SESSION_RECONNECTING" };
        }

        // 2. Obter sessão Baileys
        let wbot: WASocket;
        try {
            // CORREÇÃO: Usar getWbotOrRecover para aguardar sessão durante reconexão
            wbot = await getWbotOrRecover(whatsappId, 30000) as WASocket;
            if (!wbot) {
                logger.warn(`[ImportHistory] Sessão não recuperada após 30s para whatsappId=${whatsappId}`);
                emitSkipped("Sessão WhatsApp indisponível");
                return { synced: 0, skipped: true, reason: "SESSION_NOT_READY" };
            }
        } catch (err: any) {
            logger.error(`[ImportHistory] Wbot não disponível: ${err.message}`);
            emitSkipped("Conexão WhatsApp não inicializada");
            if (String(err?.message || "").includes("ERR_WAPP_NOT_INITIALIZED")) {
                return { synced: 0, skipped: true, reason: "SESSION_NOT_READY" };
            }
            return { synced: 0, skipped: true, reason: "Conexão WhatsApp não inicializada" };
        }

        if (!isSocketAlive(wbot, whatsappId)) {
            logger.warn(`[ImportHistory] Socket instável para whatsappId=${whatsappId}. Adiando importação do ticket ${ticketId}.`);
            emitSkipped("Sessão instável — tente novamente em instantes");
            return { synced: 0, skipped: true, reason: "SESSION_UNSTABLE" };
        }

        // 3. Descobrir JID correto do chat (via store.chats + cache)
        let targetJid = getCachedJid(Number(ticketId));
        let discoverySource: string = "cache";
        
        if (!targetJid) {
            // Descobrir dinamicamente via store do Baileys
            const discovery = await discoverChatJid({
                wbot: wbot as any,
                ticket,
                contact: ticket.contact
            });
            
            targetJid = discovery.jid;
            discoverySource = discovery.source;
            
            // Cachear para próximas vezes
            setCachedJid(
                Number(ticketId),
                ticket.contactId,
                targetJid,
                discovery.source,
                discovery.confidence
            );
        }
        
        // Construir set de JIDs possíveis (incluindo variações)
        const possibleJids = new Set<string>();
        possibleJids.add(targetJid);
        
        // Incluir versão normalizada
        try {
            possibleJids.add(jidNormalizedUser(targetJid));
        } catch { }
        
        // Se é selfchat, incluir JIDs da sessão
        const isSelfChat = isSelfChatTicket(ticket, wbot);
        if (isSelfChat) {
            const sessionJids = getSessionJidVariants(wbot);
            for (const sessionJid of sessionJids) {
                possibleJids.add(sessionJid);
            }
        }
        
        logger.info(
            `[ImportHistory] JID alvo: ${targetJid} (source: ${discoverySource}) | ` +
            `possibleJids: ${Array.from(possibleJids).join(", ")} | selfChat=${isSelfChat}`
        );

        // 4. Calcular data de corte
        let cutoffTimestamp: number | null = null;
        if (periodMonths > 0) {
            const cutoffDate = new Date();
            cutoffDate.setMonth(cutoffDate.getMonth() - periodMonths);
            cutoffTimestamp = Math.floor(cutoffDate.getTime() / 1000);
        }

        // 5. Emitir estado "FETCHING"
        emitProgress(0, -1, "FETCHING", "Buscando mensagens do cache...");

        // ============================================================
        //  BUSCA DE MENSAGENS (do dataMessages — sem fechar websocket)
        // ============================================================
        const rawMessages = dataMessages[whatsappId] || [];

        // Filtrar mensagens do contato alvo
        const contactMessages = rawMessages.filter((msg: any) => {
            if (!msg?.key?.remoteJid) return false;

            // Verificar se é do JID alvo
            if (!possibleJids.has(msg.key.remoteJid)) return false;

            // Filtrar por período
            if (cutoffTimestamp) {
                const msgTs = Number(
                    typeof msg.messageTimestamp === "object" && msg.messageTimestamp?.low
                        ? msg.messageTimestamp.low
                        : msg.messageTimestamp || 0
                );
                if (msgTs < cutoffTimestamp) return false;
            }

            return true;
        });

        // Deduplicar e ordenar
        let allMessages = deduplicateAndSort(contactMessages);

        logger.info(`[ImportHistory] ${allMessages.length} mensagens encontradas para o contato (de ${rawMessages.length} total em cache)`);


        // ============================================================
        //  FASE 2 — ESTRATÉGIA HÍBRIDA (On-Demand Fetch)
        //  Se não encontrou no cache, solicitar ao WhatsApp (sem derrubar conexão)
        // ============================================================

        if (allMessages.length === 0) {
            logger.info("[ImportHistory] Cache local vazio. Tentando buscar histórico via API (fetchMessageHistory)...");

            const wbotAny = wbot as any;
            if (typeof wbotAny.fetchMessageHistory === "function") {
                // 1. Definir mensagem âncora (a partir da qual buscaremos para trás)
                // Se tiver mensagem no banco, usa a mais antiga VÁLIDA (com key
                // no dataJson). Notas privadas/deletadas não servem de âncora.
                const mainHistoryJid = chooseMainHistoryJid(possibleJids, ticket, wbot);
                let oldestKey: any = {
                    remoteJid: mainHistoryJid,
                    fromMe: true
                };
                let oldestTimestamp = Math.floor(Date.now() / 1000);

                const oldestInDb = await Message.findOne({
                    where: { ticketId, companyId, isPrivate: false, isDeleted: false, dataJson: { [Op.ne]: null } },
                    order: [["createdAt", "ASC"]]
                });

                if (oldestInDb?.createdAt) {
                    oldestTimestamp = Math.floor(new Date(oldestInDb.createdAt).getTime() / 1000) || oldestTimestamp;
                }

                if (oldestInDb && oldestInDb.dataJson) {
                    try {
                        const parsed = JSON.parse(oldestInDb.dataJson);
                        if (parsed.key?.id) {
                            oldestKey = parsed.key;
                            if (!possibleJids.has(oldestKey.remoteJid) && mainHistoryJid) {
                                oldestKey.remoteJid = mainHistoryJid;
                            }
                            oldestTimestamp = getBaileysTimestamp(parsed.messageTimestamp) || oldestTimestamp;
                            logger.info(`[ImportHistory] Usando mensagem DB como âncora: ${oldestKey.id} (${oldestTimestamp})`);
                        }
                    } catch { }
                }

                // 2. Setup de captura (Promessa)
                const mainJid = chooseMainHistoryJid(possibleJids, ticket, wbot) || oldestKey.remoteJid;
                oldestKey.remoteJid = mainJid;

                let fetchSessionError: string | null = null;

                try {
                    emitProgress(0, -1, "FETCHING", "Solicitando histórico ao WhatsApp...");
                    
                    const tempHandler = (msgs: any[]) => {
                        allMessages.push(...msgs);
                    };
                    
                    registerHistoryHandler(whatsappId, mainJid, tempHandler);

                    // =====================================================================
                    // PROTEÇÃO: Mutex por whatsappId + Rate Limiting
                    // =====================================================================
                    let releaseLock: (() => void) | null = null;
                    let activeFetchId: string | null = null;

                    try {
                        // Adquirir lock ANTES de chamar fetchMessageHistory
                        releaseLock = await acquireFetchLock(whatsappId, `ImportHistory-${ticketId}`);
                        
                        // CRÍTICO: Verificar se socket está vivo antes de chamar fetchMessageHistory
                        if (!isSocketAlive(wbot, whatsappId)) {
                            logger.warn(`[ImportHistory] Socket não está vivo para whatsappId=${whatsappId}, abortando fetch`);
                            fetchSessionError = "SESSION_UNSTABLE";
                            throw new Error("Socket not alive");
                        }

                        activeFetchId = registerFetchRequest(whatsappId, mainJid);
                        const fetchPromise = startFetchRequest(activeFetchId, whatsappId, mainJid, 30000); // 30s timeout real após lock
                        
                        // Disparar o fetch - buscar 200 mensagens em vez de 50
                        const fetchResponse = await wbotAny.fetchMessageHistory(200, oldestKey, oldestTimestamp)
                            .catch((err: any) => {
                                logger.warn(`[ImportHistory] Falha ao chamar API fetchMessageHistory: ${err}`);
                                throw err;
                            });

                        if (Array.isArray(fetchResponse)) {
                            // Turbo/orchestrator pode retornar as mensagens
                            // diretamente — consumir sem depender do evento.
                            cancelFetchRequest(activeFetchId);
                            activeFetchId = null;
                            allMessages.push(...extractFetchedMessages(fetchResponse));
                            logger.info(`[ImportHistory] fetchMessageHistory retornou array direto: ${fetchResponse.length} mensagens`);
                        } else {
                            if (fetchResponse !== undefined && fetchResponse !== null) {
                                const responseInfo = typeof fetchResponse === "string"
                                    ? `requestId=${fetchResponse}`
                                    : `type=${typeof fetchResponse} keys=[${Object.keys(fetchResponse).join(",")}]`;
                                logger.info(`[ImportHistory] fetchMessageHistory ack recebido: ${responseInfo}`);
                            }

                            const result = await fetchPromise;
                            allMessages.push(...result.messages);
                        }
                        
                        // Repassar dedup
                        const uniqueFetched = deduplicateAndSort(allMessages);
                        allMessages.length = 0; // limpar original
                        allMessages.push(...uniqueFetched);

                        logger.info(`[ImportHistory] Recuperado via API: ${allMessages.length} mensagens.`);

                        // Popular o cache dataMessages com dedup + cap
                        pushDataMessages(whatsappId, allMessages, DATA_MESSAGES_CAP);

                    } catch (fetchErr: any) {
                        logger.warn(`[ImportHistory] Erro na Fase 2: ${fetchErr}`);

                        if (fetchSessionError) {
                            throw fetchErr;
                        }
                        
                        // Retry uma vez após 3s (sem adquirir novo lock, já temos)
                        try {
                            logger.info("[ImportHistory] Tentando retry após 3s...");
                            await new Promise(r => setTimeout(r, 3000));
                            
                            // Verificar se socket ainda está vivo antes do retry
                            if (!isSocketAlive(wbot, whatsappId)) {
                                logger.warn(`[ImportHistory] Socket morreu durante espera de retry, abortando`);
                                fetchSessionError = "SESSION_UNSTABLE";
                                throw new Error("Socket not alive during retry");
                            }

                            if (activeFetchId) {
                                cancelFetchRequest(activeFetchId);
                                activeFetchId = null;
                            }
                            
                            activeFetchId = registerFetchRequest(whatsappId, mainJid);
                            const retryPromise = startFetchRequest(activeFetchId, whatsappId, mainJid, 30000);
                            const retryResponse = await wbotAny.fetchMessageHistory(200, oldestKey, oldestTimestamp);

                            if (Array.isArray(retryResponse)) {
                                cancelFetchRequest(activeFetchId);
                                activeFetchId = null;
                                allMessages.push(...extractFetchedMessages(retryResponse));
                                logger.info(`[ImportHistory] Retry retornou array direto: ${retryResponse.length} mensagens`);
                            } else {
                                if (retryResponse !== undefined && retryResponse !== null) {
                                    const retryInfo = typeof retryResponse === "string"
                                        ? `requestId=${retryResponse}`
                                        : `type=${typeof retryResponse} keys=[${Object.keys(retryResponse).join(",")}]`;
                                    logger.info(`[ImportHistory] Retry fetchMessageHistory ack recebido: ${retryInfo}`);
                                }

                                const retryResult = await retryPromise;
                                allMessages.push(...retryResult.messages);
                            }
                            
                            const uniqueFetched = deduplicateAndSort(allMessages);
                            allMessages.length = 0;
                            allMessages.push(...uniqueFetched);
                            
                            logger.info(`[ImportHistory] Retry bem-sucedido: ${allMessages.length} mensagens`);
                            
                            pushDataMessages(whatsappId, allMessages, DATA_MESSAGES_CAP);
                            
                        } catch (retryErr: any) {
                            logger.warn(`[ImportHistory] Retry falhou: ${retryErr}`);
                            if (fetchSessionError) {
                                throw retryErr;
                            }
                        }
                    } finally {
                        // Liberar lock SEMPRE
                        if (releaseLock) {
                            releaseLock();
                        }
                        
                        unregisterHistoryHandler(whatsappId, mainJid, tempHandler);
                        if (activeFetchId) {
                            cancelFetchRequest(activeFetchId);
                        }
                    }

                } catch (err: any) {
                    logger.warn(`[ImportHistory] Erro geral na Fase 2: ${err}`);

                    // Sessão caiu no meio do fetch → sinalizar para a fila adiar
                    // em vez de reportar "nenhuma mensagem" enganosamente.
                    if (fetchSessionError) {
                        emitSkipped("Sessão instável — tente novamente em instantes");
                        return { synced: 0, skipped: true, reason: fetchSessionError };
                    }
                }
            } else {
                logger.warn("[ImportHistory] fetchMessageHistory não disponível nesta versão do Baileys.");
            }
        }

        // ============================================================
        //  PÓS-FILTRO: garantir que só mensagens do JID alvo e dentro do
        //  período sigam para importação (protege contra chunks errantes
        //  do WhatsApp e honra o filtro de período também na Fase 2)
        // ============================================================
        if (allMessages.length > 0) {
            const beforeFilter = allMessages.length;
            allMessages = allMessages.filter((msg: any) => {
                if (!possibleJids.has(msg?.key?.remoteJid)) return false;
                if (cutoffTimestamp && getBaileysTimestamp(msg.messageTimestamp) < cutoffTimestamp) return false;
                return true;
            });
            if (beforeFilter !== allMessages.length) {
                logger.info(`[ImportHistory] Pós-filtro JID+período removeu ${beforeFilter - allMessages.length} mensagens estranhas`);
            }
        }

        if (allMessages.length === 0) {
            emitProgress(0, 0, "COMPLETED", "Nenhuma mensagem encontrada (Cache e API vazios)");
            // Auto-fechar progresso
            setTimeout(() => {
                io.of(namespace).emit(eventName, { action: "refresh" });
            }, 3000);
            return { synced: 0, skipped: false, reason: "Nenhuma mensagem encontrada no cache ou servidor." };
        }


        // ============================================================
        //  DEDUPLICAÇÃO EM BATCH (contra o banco)
        // ============================================================
        emitProgress(0, allMessages.length, "PREPARING", "Verificando duplicatas...");

        const allWids = allMessages.map((m: any) => m.key.id).filter(Boolean);
        const existingWids = new Set<string>();
        const chunkSize = 1000;

        for (let i = 0; i < allWids.length; i += chunkSize) {
            const chunk = allWids.slice(i, i + chunkSize);
            const existing = await Message.findAll({
                where: {
                    wid: { [Op.in]: chunk },
                    companyId
                },
                attributes: ["wid"]
            });
            existing.forEach((m: any) => existingWids.add(m.wid));
        }

        const messagesToImport = allMessages.filter((m: any) => !existingWids.has(m.key.id));
        const totalImport = messagesToImport.length;

        logger.info(`[ImportHistory] Novas: ${totalImport}, Existentes ignoradas: ${existingWids.size}`);

        if (totalImport === 0) {
            emitProgress(0, 0, "COMPLETED", "Todas as mensagens já estão importadas");
            setTimeout(() => {
                io.of(namespace).emit(eventName, { action: "refresh" });
            }, 3000);
            return { synced: 0, skipped: false, reason: "Todas as mensagens já existem no banco" };
        }

        // ============================================================
        //  IMPORTAÇÃO
        // ============================================================
        emitProgress(0, totalImport, "IMPORTING");

        let syncedCount = 0;
        let processedCount = 0;

        for (const msg of messagesToImport) {
            processedCount++;

            try {
                if (!msg?.key?.id) continue;

                // Validar mensagem
                if (!isImportableMessage(msg)) continue;

                // Extrair dados
                const messageType = getMessageType(msg);
                const messageBody = getBodyMessage(msg) || "";

                // Timestamp (Long do protobuf tratado pelo helper)
                const timestamp = getBaileysTimestamp(msg.messageTimestamp);

                const originalDate = new Date(timestamp * 1000);

                // Verificar se mensagem tem mídia
                const messageHasMedia = hasMedia(msg);
                let mediaUrl: string | null = null;
                let finalMediaType = messageType;

                // Download de mídia (usando helper + flag downloadMedia)
                if (messageHasMedia && downloadMedia) {
                    try {
                        const downloadResult = await downloadMediaFromMessage({
                            message: msg,
                            companyId,
                            contactId: ticket.contactId,
                            ticketId: Number(ticketId),
                            wbot
                        });
                        
                        if (downloadResult.success && downloadResult.mediaUrl) {
                            mediaUrl = downloadResult.mediaUrl;
                            if (downloadResult.mediaType) {
                                finalMediaType = downloadResult.mediaType;
                            }
                            logger.debug(`[ImportHistory] Mídia baixada: ${mediaUrl} (${downloadResult.mediaType})`);
                        } else {
                            logger.debug(`[ImportHistory] Mídia não disponível para msg ${msg.key.id}: ${downloadResult.error}`);
                        }
                    } catch (mediaErr: any) {
                        logger.debug(`[ImportHistory] Erro ao baixar mídia: ${mediaErr?.message}`);
                    }
                }

                // Salvar mensagem via CreateMessageService (invalida cache e emite Socket)
                // NOTA: ticketImported=true indica que é mensagem importada (não tempo real)
                const messageData = {
                    wid: msg.key.id,
                    ticketId: ticket.id,
                    contactId: ticket.contactId, // SEMPRE usar ticket.contactId (nunca undefined)
                    body: messageBody || (mediaUrl ? "Mídia" : ""),
                    fromMe: msg.key.fromMe || false,
                    // mediaType segue a convenção interna do frontend — mídia sem
                    // download mantém o tipo certo para renderizar placeholder
                    mediaType: mediaUrl ? finalMediaType : mapProtoTypeToMediaType(messageType, msg),
                    mediaUrl,
                    read: true,
                    ack: msg.status || 0,
                    remoteJid: msg.key.remoteJid || ticket.contact?.remoteJid,
                    participant: msg.key.participant || null,
                    senderName: (msg as any).pushName || null,
                    dataJson: JSON.stringify(msg),
                    ticketImported: true,
                    createdAt: originalDate,
                    updatedAt: originalDate,
                    companyId
                };

                await CreateMessageService({ messageData, companyId });
                syncedCount++;

            } catch (msgErr: any) {
                logger.warn(`[ImportHistory] Erro msg ${processedCount}: ${msgErr?.message}`);
            }

            // Emitir progresso a cada 10 mensagens ou na última
            if (processedCount % 10 === 0 || processedCount === totalImport) {
                const msgTs = getBaileysTimestamp(msg.messageTimestamp) * 1000;

                emitProgress(
                    processedCount,
                    totalImport,
                    "IMPORTING",
                    new Date(msgTs).toLocaleDateString("pt-BR")
                );
            }

            // Throttle mínimo
            if (processedCount % 20 === 0) {
                await new Promise(r => setTimeout(r, 50));
            }
        }

        // ============================================================
        //  FINALIZAÇÃO
        // ============================================================
        emitProgress(totalImport, totalImport, "COMPLETED");

        // Refresh do ticket na UI
        if (syncedCount > 0) {
            io.of(namespace).emit(`company-${companyId}-ticket`, {
                action: "update",
                ticket
            });
        }

        logger.info(`[ImportHistory] Concluído: ${syncedCount} mensagens importadas para ticketId=${ticketId}`);

        // Auto-fechar progresso após 3s
        setTimeout(() => {
            io.of(namespace).emit(eventName, { action: "refresh" });
        }, 3000);

        return { synced: syncedCount, skipped: false };

    } catch (err: any) {
        logger.error(`[ImportHistory] Erro geral: ${err?.message}`);
        emitProgress(0, 0, "COMPLETED", "Erro na importação");
        return { synced: 0, skipped: true, reason: `Erro: ${err?.message}` };
    }
};

export default ImportContactHistoryService;
