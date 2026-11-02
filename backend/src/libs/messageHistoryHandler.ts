import logger from "../utils/logger";
import { proto } from "@whiskeysockets/baileys";

// Mapa de handlers registrados por "<whatsappId>:<jid>" — isolado por sessão
// para evitar contaminação entre conexões/empresas (multi-tenant).
const historyHandlers = new Map<string, Set<Function>>();

// Mapa para rastrear requisições ativas de fetchMessageHistory
// Cada requisição carrega whatsappId + jid explícitos (sem parsing do fetchId)
const activeFetches = new Map<string, {
  whatsappId: number;
  jid: string;
  resolve: Function;
  reject: Function;
  timeoutId: NodeJS.Timeout;
  debounceId: NodeJS.Timeout | null;
  messages: any[];
  startTime: number;
}>();

// Janela de quietude para respostas ON_DEMAND: o WhatsApp pode fragmentar o
// histórico em vários messaging-history.set; resolver só quando parar de chegar
// chunks, evitando histórico truncado.
const ON_DEMAND_QUIET_MS = 2000;

const handlerKey = (whatsappId: number, jid: string): string => `${whatsappId}:${jid}`;

/**
 * Registra um handler para receber mensagens de um JID específico
 */
export const registerHistoryHandler = (whatsappId: number, jid: string, handler: Function): void => {
  const key = handlerKey(whatsappId, jid);
  if (!historyHandlers.has(key)) {
    historyHandlers.set(key, new Set());
  }
  historyHandlers.get(key)!.add(handler);
  logger.debug(`[HistoryHandler] Handler registrado para JID: ${jid} (whatsappId=${whatsappId})`);
};

/**
 * Remove um handler de um JID
 */
export const unregisterHistoryHandler = (whatsappId: number, jid: string, handler: Function): void => {
  const key = handlerKey(whatsappId, jid);
  const handlers = historyHandlers.get(key);
  if (handlers) {
    handlers.delete(handler);
    if (handlers.size === 0) {
      historyHandlers.delete(key);
    }
  }
};

/**
 * Registra uma requisição de fetchMessageHistory ativa
 * Retorna um ID único para a requisição
 */
export const registerFetchRequest = (whatsappId: number, jid: string): string => {
  const fetchId = `${whatsappId}:${jid}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  logger.debug(`[HistoryHandler] Requisição fetch registrada: ${fetchId}`);
  return fetchId;
};

/**
 * Inicia uma requisição de fetch com Promise e timeout
 */
export const startFetchRequest = (
  fetchId: string,
  whatsappId: number,
  jid: string,
  timeoutMs: number = parseInt(process.env.FETCH_HISTORY_TIMEOUT_MS || "30000", 10)
): Promise<{ messages: any[]; isLatest: boolean; progress: number; syncType?: string }> => {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      logger.warn(`[HistoryHandler] Timeout na requisição ${fetchId} (${timeoutMs}ms)`);
      const fetch = activeFetches.get(fetchId);
      if (fetch?.debounceId) clearTimeout(fetch.debounceId);
      activeFetches.delete(fetchId);
      reject(new Error("Timeout ao buscar histórico"));
    }, timeoutMs);

    activeFetches.set(fetchId, {
      whatsappId,
      jid,
      resolve,
      reject,
      timeoutId,
      debounceId: null,
      messages: [],
      startTime: Date.now()
    });

    logger.debug(`[HistoryHandler] Requisição ${fetchId} iniciada com timeout ${timeoutMs}ms`);
  });
};

/**
 * Finaliza uma requisição de fetch com sucesso
 */
const settleFetchRequest = (
  fetchId: string,
  result: { isLatest: boolean; progress: number; syncType?: string }
): void => {
  const fetch = activeFetches.get(fetchId);
  if (!fetch) return;

  clearTimeout(fetch.timeoutId);
  if (fetch.debounceId) clearTimeout(fetch.debounceId);
  activeFetches.delete(fetchId);

  const elapsed = Date.now() - fetch.startTime;
  logger.info(`[HistoryHandler] Requisição ${fetchId} concluída em ${elapsed}ms (${fetch.messages.length} mensagens)`);

  fetch.resolve({
    messages: fetch.messages,
    isLatest: result.isLatest,
    progress: result.progress,
    syncType: result.syncType
  });
};

/**
 * Agenda resolução de um fetch ON_DEMAND por debounce:
 * novos chunks dentro da janela de quietude estendem a espera.
 */
const scheduleOnDemandSettle = (fetchId: string, progress?: number, syncType?: string): void => {
  const fetch = activeFetches.get(fetchId);
  if (!fetch) return;

  if (fetch.debounceId) clearTimeout(fetch.debounceId);

  fetch.debounceId = setTimeout(() => {
    logger.info(`[HistoryHandler] Requisição ${fetchId} resolvida por quietude ON_DEMAND (${fetch.messages.length} msgs acumuladas)`);
    settleFetchRequest(fetchId, { isLatest: true, progress: progress || 100, syncType });
  }, ON_DEMAND_QUIET_MS);
};

/**
 * Cancela uma requisição de fetch — resolve a promise pendente com o que já
 * foi acumulado (em vez de rejeitar: os call sites cancelam em caminhos onde
 * a promise não é mais awaitada, e reject geraria unhandled rejection).
 */
export const cancelFetchRequest = (fetchId: string): void => {
  const fetch = activeFetches.get(fetchId);
  if (fetch) {
    clearTimeout(fetch.timeoutId);
    if (fetch.debounceId) clearTimeout(fetch.debounceId);
    activeFetches.delete(fetchId);
    fetch.resolve({
      messages: fetch.messages,
      isLatest: false,
      progress: 0
    });
    logger.debug(`[HistoryHandler] Requisição ${fetchId} cancelada`);
  }
};

/**
 * Limpa todo o estado de history de uma sessão (chamado no removeWbot):
 * rejeita fetches pendentes e remove handlers registrados pela sessão.
 */
export const cleanupWhatsappHistoryState = (whatsappId: number): void => {
  for (const [fetchId, fetch] of activeFetches) {
    if (fetch.whatsappId === whatsappId) {
      clearTimeout(fetch.timeoutId);
      if (fetch.debounceId) clearTimeout(fetch.debounceId);
      activeFetches.delete(fetchId);
      // Resolve com o parcial acumulado — destrava quem aguarda sem gerar
      // unhandled rejection nos caminhos onde a promise não é awaitada.
      fetch.resolve({ messages: fetch.messages, isLatest: false, progress: 0 });
    }
  }
  for (const key of historyHandlers.keys()) {
    if (key.startsWith(`${whatsappId}:`)) {
      historyHandlers.delete(key);
    }
  }
  logger.debug(`[HistoryHandler] Estado limpo para whatsappId=${whatsappId}`);
};

/**
 * Handler principal para o evento messaging-history.set
 * Este deve ser registrado no wbot.ev.on("messaging-history.set", handleMessagingHistorySet)
 */
export const handleMessagingHistorySet = async (event: any, whatsappId?: number, companyId?: number): Promise<void> => {
  try {
    const { messages = [], chats = [], contacts = [], lidPnMappings = [], isLatest, progress, syncType, peerDataRequestSessionId } = event || {};

    // ON_DEMAND sync: syncType=6 (ON_DEMAND) OU peerDataRequestSessionId presente
    // O Baileys pode retornar isLatest=false ou undefined para ON_DEMAND — nunca true
    const isOnDemand = syncType === 6 || !!peerDataRequestSessionId;
    logger.info(`[HistoryHandler] messaging-history.set recebido: msgs=${messages.length} chats=${chats.length} contacts=${contacts.length} lids=${lidPnMappings.length} isLatest=${isLatest} progress=${progress} syncType=${syncType} peerSessionId=${peerDataRequestSessionId || 'N/A'} isOnDemand=${isOnDemand} whatsappId=${whatsappId}`);

    // Persistir mapeamentos LID→PN vindos junto com o history sync (novo no rc10)
    if (lidPnMappings.length > 0 && whatsappId && companyId) {
      try {
        const LidMapping = require("../models/LidMapping").default;
        await Promise.all(
          lidPnMappings.map(async (mapping: any) => {
            const lid = mapping?.lid || mapping?.id;
            const pn = mapping?.phoneNumber || mapping?.pn;
            if (!lid || !pn) return;
            const phoneNumber = String(pn).replace(/\D/g, "");
            if (phoneNumber.length < 8) return;
            await LidMapping.upsert({
              lid: lid.includes("@") ? lid : `${lid}@lid`,
              phoneNumber,
              whatsappId,
              companyId,
              source: "history_sync",
              confidence: 0.9
            }).catch((err: any) => {
              logger.debug(`[HistoryHandler] Upsert LID mapping falhou (${lid}): ${err?.message}`);
            });
          })
        );
        logger.info(`[HistoryHandler] ${lidPnMappings.length} mapeamentos LID→PN persistidos do history sync`);
      } catch (err: any) {
        logger.warn(`[HistoryHandler] Erro ao persistir lidPnMappings: ${err?.message}`);
      }
    }

    // Log diagnóstico: estrutura das primeiras 3 mensagens
    if (messages.length > 0) {
      for (let i = 0; i < Math.min(3, messages.length); i++) {
        const m = messages[i];
        const hasMessage = !!m?.message;
        const msgKeys = hasMessage ? Object.keys(m.message) : [];
        logger.info(`[HistoryHandler] msg[${i}]: key.id=${m?.key?.id} remoteJid=${m?.key?.remoteJid} fromMe=${m?.key?.fromMe} hasMessage=${hasMessage} msgTypes=[${msgKeys.join(',')}] ts=${m?.messageTimestamp}`);
      }
    }

    // Isolamento por sessão: este handler só pode tocar fetches/handlers
    // registrados pelo MESMO whatsappId que emitiu o evento.
    const sessionFetches = whatsappId !== undefined
      ? Array.from(activeFetches.entries()).filter(([, f]) => f.whatsappId === whatsappId)
      : [];

    if (messages.length === 0) {
      // Resolver fetches pendentes se isLatest=true OU se é resposta ON_DEMAND vazia
      if (isLatest === true || isOnDemand) {
        for (const [fetchId] of sessionFetches) {
          settleFetchRequest(fetchId, { isLatest: true, progress: progress || 100, syncType });
        }
      }
      return;
    }

    // Agrupar mensagens por JID
    const byJid = new Map<string, any[]>();
    messages.forEach((msg: any) => {
      const jid = msg?.key?.remoteJid;
      if (jid) {
        if (!byJid.has(jid)) {
          byJid.set(jid, []);
        }
        byJid.get(jid)!.push(msg);
      }
    });

    // Notificar handlers registrados por JID (somente desta sessão)
    if (whatsappId !== undefined) {
      for (const [jid, msgs] of byJid) {
        const handlers = historyHandlers.get(handlerKey(whatsappId, jid));
        if (handlers && handlers.size > 0) {
          logger.debug(`[HistoryHandler] Notificando ${handlers.size} handlers para JID ${jid} (${msgs.length} mensagens)`);

          for (const handler of handlers) {
            try {
              await handler(msgs, { isLatest, progress, syncType });
            } catch (err: any) {
              logger.error(`[HistoryHandler] Erro no handler para JID ${jid}: ${err?.message}`);
            }
          }
        }
      }
    }

    // Verificar requisições fetchMessageHistory ativas desta sessão
    for (const [fetchId, fetch] of sessionFetches) {
      const fetchJid = fetch.jid;

      // Verificar se há mensagens para este JID
      const relevantMessages = messages.filter((m: any) => m?.key?.remoteJid === fetchJid);

      logger.info(`[HistoryHandler] Verificando fetch ${fetchId}: fetchJid=${fetchJid}, msgs encontradas=${relevantMessages.length}, total msgs no evento=${messages.length}`);

      // Se não encontrou por JID exato, tentar match parcial (LID vs s.whatsapp.net)
      let finalMessages = relevantMessages;
      if (finalMessages.length === 0 && messages.length > 0) {
        // Listar JIDs únicos das mensagens recebidas para debug
        const uniqueJids = [...new Set(messages.map((m: any) => m?.key?.remoteJid).filter(Boolean))];
        logger.info(`[HistoryHandler] JIDs nas mensagens recebidas: [${uniqueJids.join(', ')}]`);

        // Fallback: apenas se este evento é resposta ON_DEMAND (solicitada por
        // este fetch) — nunca atribuir mensagens de eventos espontâneos.
        if (isOnDemand && sessionFetches.length === 1 && uniqueJids.length === 1) {
          logger.info(`[HistoryHandler] Resposta ON_DEMAND com JID alternativo (${uniqueJids[0]}), atribuindo ${messages.length} mensagens ao fetch ${fetchId}`);
          finalMessages = messages;
        }
      }

      if (finalMessages.length > 0) {
        // Filtrar apenas mensagens com conteúdo real (não placeholders)
        const validMessages = finalMessages.filter((m: any) => {
          if (!m?.message) {
            logger.debug(`[HistoryHandler] Mensagem sem conteúdo: key.id=${m?.key?.id} remoteJid=${m?.key?.remoteJid}`);
            return false;
          }
          return true;
        });

        logger.info(`[HistoryHandler] Requisição ${fetchId}: ${finalMessages.length} msgs totais, ${validMessages.length} com conteúdo`);

        fetch.messages.push(...validMessages);

        // Resolver: se isLatest=true resolve já. Para ON_DEMAND, aguardar a
        // janela de quietude — o WhatsApp pode fragmentar em vários chunks.
        if (isLatest === true) {
          settleFetchRequest(fetchId, { isLatest: true, progress: progress || 100, syncType });
        } else if (isOnDemand) {
          scheduleOnDemandSettle(fetchId, progress, syncType);
        } else {
          logger.info(`[HistoryHandler] Requisição ${fetchId}: aguardando mais mensagens (isLatest=${isLatest})`);
        }
      } else if (isOnDemand) {
        // Resposta ON_DEMAND sem mensagens para este JID (ex.: chunk final de
        // outra conversa no mesmo evento) — também alimenta o debounce se já
        // havia mensagens acumuladas.
        if (fetch.messages.length > 0) {
          scheduleOnDemandSettle(fetchId, progress, syncType);
        }
      }
    }

  } catch (err: any) {
    logger.error(`[HistoryHandler] Erro ao processar messaging-history.set: ${err?.message}`);
  }
};

/**
 * Obtém estatísticas dos handlers
 */
export const getHandlerStats = () => {
  return {
    registeredJids: Array.from(historyHandlers.keys()),
    activeFetches: Array.from(activeFetches.keys()),
    handlerCount: Array.from(historyHandlers.values()).reduce((sum, set) => sum + set.size, 0)
  };
};
